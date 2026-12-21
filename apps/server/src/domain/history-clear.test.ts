import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyEvent,
  emptyWorld,
  type Actor,
  type Event,
  type EventEnvelope,
  type Id,
} from '@galactic/protocol';
import { events as fixtures } from '@galactic/protocol/fixtures';
import { FakeAdapter } from '../adapters/fake/fake-adapter.js';
import { BackupService, listBackups } from '../db/backup.js';
import { openDatabase } from '../db/database.js';
import { composeRuntime, type ComposedRuntime } from '../runtime/compose.js';
import { logDrift } from '../test/drills/drill-checks.js';
import {
  AGENT_SUBJECT_TYPES,
  belongsToRemoved,
  clearHistory,
  HistoryClearError,
  HistoryClearService,
  previewHistoryClear,
  ROW_NEUTRAL_TYPES,
  selectHistory,
  type HistorySelection,
} from './history-clear.js';

/**
 * P8-34 — "Clear history": a database with a running project, an archived project (with a
 * sub-project), a completed one, a completed and an in-progress standalone task. After the clear
 * only the running work, the in-progress task and the Harmonizer remain, with their events; the
 * remaining log rebuilds the remaining tables; a backup exists; the log has a new identity. A live
 * process blocks the clear, and a clear that would break the log is rolled back.
 */

const USER: Actor = { type: 'user' };

const dirs: string[] = [];
const lives: ComposedRuntime[] = [];
afterEach(async () => {
  for (const c of lives.splice(0)) await c.dispose().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

function tickingClock(): () => string {
  let t = Date.parse('2026-12-01T09:00:00.000Z');
  return () => new Date((t += 1000)).toISOString();
}

/** The map: what the clear keeps and what it removes, by name. */
async function buildMap() {
  const dir = mkdtempSync(join(tmpdir(), 'galactic-p8-34-'));
  dirs.push(dir);
  const db = openDatabase(join(dir, 'galactic.sqlite'));
  const composed = composeRuntime(db, {
    adapters: [new FakeAdapter({ speed: 5 })],
    log: { now: tickingClock() },
    flushMs: 10,
    caps: { maxConcurrentAgents: 12 },
  });
  lives.push(composed);
  const { log, commands, statuses } = composed;
  const finished = (id: Id) => statuses.get(id)?.state === 'finished';

  const harmonizer = (
    await commands.spawnAgent({ role: 'harmonizer', runtime: 'fake', cwd: '/w/hq', prompt: 'x' })
  ).value;
  composed.runtime.send(harmonizer.id, 'hello', { sender: USER });

  // The running project: kept whole, its finished task and Steward included.
  const live = (
    await commands.createProject({ name: 'Live', workspace: '/w/live', bodyId: 'b-mars' })
  ).value;
  await commands.setProjectState(live.id, 'in_progress');
  const liveWaykeeper = (
    await commands.spawnAgent({
      role: 'waykeeper',
      runtime: 'fake',
      projectId: live.id,
      supervisorId: harmonizer.id,
      prompt: 'scenario:long',
    })
  ).value;
  const liveDone = (await commands.createTask({ description: 'Done already', projectId: live.id }))
    .value;
  await commands.setTaskState(liveDone.id, 'approved');
  const liveSteward = (
    await commands.spawnAgent({
      role: 'steward',
      runtime: 'fake',
      taskId: liveDone.id,
      supervisorId: liveWaykeeper.id,
      prompt: 'scenario:happy',
    })
  ).value;
  await until(() => finished(liveSteward.id));
  await commands.closeTask(liveDone.id, { type: 'agent', id: liveWaykeeper.id });

  // The archived project with a sub-project: removed, its planet and moon free again.
  const old = (
    await commands.createProject({ name: 'Old', workspace: '/w/old', bodyId: 'b-jupiter' })
  ).value;
  const oldSub = (
    await commands.createProject({
      name: 'Old part',
      workspace: '/w/old/part',
      bodyId: 'b-io',
      parentProjectId: old.id,
    })
  ).value;
  await commands.setProjectState(old.id, 'in_progress');
  const oldWaykeeper = (
    await commands.spawnAgent({
      role: 'waykeeper',
      runtime: 'fake',
      projectId: old.id,
      supervisorId: harmonizer.id,
      prompt: 'scenario:happy',
    })
  ).value;
  const oldTask = (await commands.createTask({ description: 'Old work', projectId: old.id })).value;
  await commands.setTaskState(oldTask.id, 'approved');
  const oldSteward = (
    await commands.spawnAgent({
      role: 'steward',
      runtime: 'fake',
      taskId: oldTask.id,
      supervisorId: oldWaykeeper.id,
      prompt: 'scenario:happy',
    })
  ).value;
  await until(() => finished(oldSteward.id) && finished(oldWaykeeper.id));
  const oldQuestion = (
    await commands.openQuestion({
      kind: 'clarification',
      originAgentId: oldSteward.id,
      context: { text: 'Tabs or spaces?' },
    })
  ).value;
  await commands.answerQuestion({
    questionId: oldQuestion.id,
    answer: 'spaces',
    by: USER,
    version: 0,
  });
  const oldDeliverable = (
    await commands.addDeliverable(
      {
        taskId: oldTask.id,
        kind: 'file',
        title: 'Notes',
        source: 'user',
        location: { storage: 'in_place', path: '/w/old/notes.md' },
      },
      USER,
      { origin: 'local' },
    )
  ).value;
  await commands.closeTask(oldTask.id, { type: 'agent', id: oldWaykeeper.id });
  await commands.closeProject(oldSub.id, USER);
  await commands.archiveProject(oldSub.id, USER);
  await commands.closeProject(old.id, USER);
  await commands.archiveProject(old.id, USER);

  // A completed project, still on its planet: removed, the planet freed.
  const done = (
    await commands.createProject({ name: 'Done', workspace: '/w/done', bodyId: 'b-venus' })
  ).value;
  await commands.closeProject(done.id, USER);

  // A completed standalone task (its asteroid freed) and an in-progress one (kept).
  const chore = (await commands.createTask({ description: 'A finished chore' })).value;
  await commands.setTaskState(chore.id, 'approved');
  const choreSteward = (
    await commands.spawnAgent({
      role: 'steward',
      runtime: 'fake',
      taskId: chore.id,
      supervisorId: harmonizer.id,
      cwd: '/w/chore',
      prompt: 'scenario:happy',
    })
  ).value;
  await until(() => finished(choreSteward.id));
  await commands.closeTask(chore.id, USER);
  const ongoing = (await commands.createTask({ description: 'Still going' })).value;
  await commands.setTaskState(ongoing.id, 'approved');
  const ongoingSteward = (
    await commands.spawnAgent({
      role: 'steward',
      runtime: 'fake',
      taskId: ongoing.id,
      supervisorId: harmonizer.id,
      cwd: '/w/ongoing',
      prompt: 'scenario:long',
    })
  ).value;

  // Cards: a rejected one that belongs to nothing (removed), a pending one (kept).
  const rejected = (
    await commands.createProposal({
      requestText: 'Something we will not do',
      kind: 'asteroid',
      proposedBody: { kind: 'asteroid', name: 'Asteroid' },
      workspace: '/w/no',
      rationale: 'a small task',
    })
  ).value;
  await commands.decideProposal(rejected.id, { decision: 'reject' }, USER);
  const pending = (
    await commands.createProposal({
      requestText: 'Something for later',
      kind: 'asteroid',
      proposedBody: { kind: 'asteroid', name: 'Asteroid' },
      workspace: '/w/later',
      rationale: 'a small task',
    })
  ).value;
  composed.transcripts.flush();

  return {
    dir,
    db,
    composed,
    log,
    ids: {
      harmonizer: harmonizer.id,
      live: live.id,
      liveWaykeeper: liveWaykeeper.id,
      liveDone: liveDone.id,
      liveSteward: liveSteward.id,
      old: old.id,
      oldSub: oldSub.id,
      oldWaykeeper: oldWaykeeper.id,
      oldTask: oldTask.id,
      oldSteward: oldSteward.id,
      oldQuestion: oldQuestion.id,
      oldDeliverable: oldDeliverable.id,
      done: done.id,
      chore: chore.id,
      choreSteward: choreSteward.id,
      ongoing: ongoing.id,
      ongoingSteward: ongoingSteward.id,
      rejected: rejected.id,
      pending: pending.id,
    },
  };
}

type Map = Awaited<ReturnType<typeof buildMap>>;

function service(map: Map) {
  const backups = new BackupService({
    db: map.db,
    dir: join(map.dir, 'backups'),
    freeBytes: () => 100 * 2 ** 30,
  });
  const { composed } = map;
  return new HistoryClearService({
    log: map.log,
    backup: () => backups.backupNow('pre-clear'),
    isLive: (id) =>
      composed.runtime.liveAgents().some((a) => a.id === id) || composed.runnerOf(id) !== undefined,
    onCleared: (outcome) => composed.statuses.forget(outcome.agents),
  });
}

/** The ids an event names in its payload: what a removed entity must not leave behind. */
const mentions = (envelope: EventEnvelope, id: Id) => JSON.stringify(envelope.event).includes(id);

describe('clear history (P8-34)', () => {
  it('keeps the running work, the in-progress task and the Harmonizer, and removes the rest', async () => {
    const map = await buildMap();
    const { log, ids, composed } = map;
    const t = log.tables;
    const logIdBefore = log.logId;
    const kept = (id: Id) =>
      log.eventsSince(0, Number.MAX_SAFE_INTEGER).filter((e) => {
        const event = e.event as Event & { agentId?: Id };
        return event.agentId === id;
      }).length;
    const keptBefore = {
      harmonizer: kept(ids.harmonizer),
      liveWaykeeper: kept(ids.liveWaykeeper),
      liveSteward: kept(ids.liveSteward),
      ongoingSteward: kept(ids.ongoingSteward),
    };
    expect(keptBefore.liveSteward).toBeGreaterThan(0);

    const preview = await previewHistoryClear(log);
    expect(preview.counts).toMatchObject({
      projects: 3, // Old, its part, Done
      tasks: 2, // Old work, the finished chore
      agents: 3, // Old's Waykeeper and Steward, the chore's Steward
      questions: 1,
      proposals: 1, // the rejected card
      deliverables: 1,
      bodiesFreed: 2, // Venus (Done is completed), the chore's asteroid
    });
    expect(preview.counts.events).toBeGreaterThan(10);
    expect(preview.running).toEqual([]);

    // Work that finishes after the dry run (while the dialog is open) is not in what the user
    // confirmed: it is kept for the next clear.
    const late = (
      await composed.commands.createProject({
        name: 'Late',
        workspace: '/w/late',
        bodyId: 'b-mercury',
      })
    ).value;
    await composed.commands.closeProject(late.id, USER);
    const lateTask = (await composed.commands.createTask({ description: 'A late chore' })).value;
    await composed.commands.setTaskState(lateTask.id, 'approved');
    await composed.commands.setTaskState(lateTask.id, 'completed');
    expect(selectHistory(t).projects.has(late.id)).toBe(true);

    const result = await service(map).clear(preview.selection);
    expect(result.counts).toEqual(preview.counts);
    expect(t.projects.get(late.id)).toBeDefined();
    expect(t.tasks.get(lateTask.id)).toBeDefined();
    expect(t.bodies.get('b-mercury')?.host).toEqual({ kind: 'project', id: late.id });

    // What stays.
    expect(
      t.projects
        .all()
        .map((p) => p.id)
        .sort(),
    ).toEqual([ids.live, late.id].sort());
    expect(
      t.tasks
        .all()
        .map((x) => x.id)
        .sort(),
    ).toEqual([ids.liveDone, ids.ongoing, lateTask.id].sort());
    expect(
      t.agents
        .all()
        .map((a) => a.id)
        .sort(),
    ).toEqual([ids.harmonizer, ids.liveWaykeeper, ids.liveSteward, ids.ongoingSteward].sort());
    expect(t.questions.get(ids.oldQuestion)).toBeUndefined();
    expect(t.deliverables.get(ids.oldDeliverable)).toBeUndefined();
    expect(t.proposals.get(ids.rejected)).toBeUndefined();
    expect(t.proposals.get(ids.pending)).toBeDefined();
    expect(kept(ids.harmonizer)).toBe(keptBefore.harmonizer);
    expect(kept(ids.liveWaykeeper)).toBeGreaterThanOrEqual(keptBefore.liveWaykeeper);
    expect(kept(ids.liveSteward)).toBe(keptBefore.liveSteward);
    expect(kept(ids.ongoingSteward)).toBeGreaterThanOrEqual(keptBefore.ongoingSteward);

    // Bodies: the running project still on Mars; Jupiter, Io, Venus and the asteroid free.
    expect(t.bodies.get('b-mars')?.host).toEqual({ kind: 'project', id: ids.live });
    for (const body of ['b-jupiter', 'b-io', 'b-venus'])
      expect(t.bodies.get(body)?.host).toBeUndefined();
    expect(t.bodies.all().filter((b) => b.host?.id === ids.chore)).toEqual([]);

    // The events of removed work are gone; the remaining log rebuilds the remaining tables.
    const remaining = log.eventsSince(0, Number.MAX_SAFE_INTEGER);
    for (const id of [ids.old, ids.oldSub, ids.oldTask, ids.oldSteward, ids.chore, ids.done]) {
      expect(
        remaining.filter((e) => mentions(e, id) && e.event.type !== 'history.cleared'),
      ).toEqual([]);
    }
    expect(logDrift(log)).toEqual([]);
    expect(map.db.pragma('foreign_key_check')).toEqual([]);
    for (const table of ['transcript_chunks', 'agent_spend', 'agent_processes']) {
      const left = map.db
        .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE agent_id IN (?, ?, ?)`)
        .get(ids.oldSteward, ids.oldWaykeeper, ids.choreSteward) as { n: number };
      expect(left.n, table).toBe(0);
    }

    // The clear is logged, under a new identity; the backup holds the old map.
    expect(result.logId).not.toBe(logIdBefore);
    expect(log.logId).toBe(result.logId);
    expect(remaining.at(-1)?.event).toMatchObject({
      type: 'history.cleared',
      removed: result.counts,
      backup: result.backup,
    });
    expect(result.seq).toBe(remaining.at(-1)?.seq);
    expect(result.backup).toMatch(/-pre-clear\.sqlite$/);
    const backups = listBackups(join(map.dir, 'backups'));
    expect(backups.map((b) => [b.name, b.kind])).toEqual([[result.backup, 'pre-clear']]);
    const copy = new BetterSqlite3(join(map.dir, 'backups', result.backup!), { readonly: true });
    try {
      // Old, its part, Done, Live and Late (finished during the dialog, so in the copy too).
      expect((copy.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n).toBe(5);
    } finally {
      copy.close();
    }
    expect(result.bytesAfter).toBeLessThanOrEqual(result.bytesBefore);
    expect(composed.statuses.get(ids.oldSteward)).toBeUndefined();
    expect(composed.statuses.get(ids.liveSteward)).toBeDefined();

    // The next dry run shows the late work, and its clear takes it.
    const next = await previewHistoryClear(log);
    expect(next.selection).toEqual({ projects: [late.id], tasks: [lateTask.id], proposals: [] });
    const second = await service(map).clear(next.selection);
    expect(second.counts).toMatchObject({ projects: 1, tasks: 1 });
    expect(t.projects.get(late.id)).toBeUndefined();
    expect(logDrift(log)).toEqual([]);

    // Then there is nothing left: no backup, the identity kept.
    const again = await service(map).clear((await previewHistoryClear(log)).selection);
    expect(Object.values(again.counts).every((n) => n === 0)).toBe(true);
    expect(again.backup).toBeUndefined();
    expect(again.logId).toBe(second.logId);
    expect(listBackups(join(map.dir, 'backups'))).toHaveLength(2);
  }, 20_000);

  it('refuses while an agent it would remove still runs, and changes nothing', async () => {
    const map = await buildMap();
    const { log, ids, db } = map;
    const seq = log.currentSeq();
    const logId = log.logId;
    expect(() => clearHistory(log, { isLive: (id) => id === ids.choreSteward })).toThrow(
      expect.objectContaining({ code: 'busy' }),
    );
    // The supervisor's process table counts too.
    db.prepare(
      `INSERT INTO agent_processes (agent_id, pid, started_at, status)
         VALUES (?, 4242, '2026-12-01T09:00:00.000Z', 'running')
         ON CONFLICT(agent_id) DO UPDATE SET status = 'running'`,
    ).run(ids.oldSteward);
    const preview = await previewHistoryClear(log);
    expect(preview.running.map((b) => b.id)).toEqual([ids.oldSteward]);
    expect(preview.running[0]?.label).toBe('Steward of "Old work"');
    await expect(service(map).clear(preview.selection)).rejects.toMatchObject({ code: 'busy' });
    expect(log.currentSeq()).toBe(seq);
    expect(log.logId).toBe(logId);
    expect(log.tables.projects.get(ids.old)).toBeDefined();
    expect(existsSync(join(map.dir, 'backups'))).toBe(false); // refused before any backup
  }, 20_000);

  it('rolls back and refuses when the remaining log would not rebuild the remaining rows', async () => {
    const map = await buildMap();
    const { log, ids, db } = map;
    // A kept agent whose row (changed without an event, as an older build might have) names a
    // removed supervisor: deleting the supervisor would leave the row pointing at nothing.
    db.prepare('UPDATE agents SET supervisor_id = ? WHERE id = ?').run(
      ids.oldWaykeeper,
      ids.liveSteward,
    );
    const before = {
      seq: log.currentSeq(),
      logId: log.logId,
      events: (db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n,
    };
    let error: unknown;
    try {
      clearHistory(log);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(HistoryClearError);
    expect((error as HistoryClearError).code).toBe('drift');
    expect((error as HistoryClearError).details.differences?.join('\n')).toMatch(/agents row/);
    expect((db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n).toBe(
      before.events,
    );
    expect(log.logId).toBe(before.logId);
    expect(log.tables.projects.get(ids.old)).toBeDefined();
    expect(log.tables.agents.get(ids.oldWaykeeper)).toBeDefined();
  }, 20_000);

  it('tolerates an orphan row that was there before, and reports it', async () => {
    const map = await buildMap();
    const { log, ids, db } = map;
    // A kept agent's row names a supervisor that never existed (an older build's orphan).
    db.pragma('foreign_keys = OFF');
    db.prepare('UPDATE agents SET supervisor_id = ? WHERE id = ?').run('a-gone', ids.liveSteward);
    db.pragma('foreign_keys = ON');
    const preview = await previewHistoryClear(log);
    const result = await service(map).clear(preview.selection);
    expect(result.counts.projects).toBe(3);
    expect(result.priorDifferences.join('\n')).toMatch(new RegExp(`agents ${ids.liveSteward}`));
    expect(log.tables.projects.get(ids.old)).toBeUndefined();
  }, 20_000);

  it('refuses when the log cannot be replayed at all, even if it could not before either', async () => {
    const map = await buildMap();
    const { log, ids, db } = map;
    // An event the fold cannot read (written outside the schema): the replay throws on it.
    db.prepare('INSERT INTO events (at, type, payload) VALUES (?, ?, ?)').run(
      '2026-12-01T10:00:00.000Z',
      'permission.rule_added',
      '{"type":"permission.rule_added"}',
    );
    const seq = log.currentSeq();
    expect(() => clearHistory(log)).toThrow(
      expect.objectContaining({
        code: 'drift',
        details: { differences: [expect.stringMatching(/^the rebuild failed/)] },
      }),
    );
    expect(log.currentSeq()).toBe(seq);
    expect(log.tables.projects.get(ids.old)).toBeDefined();
  }, 20_000);

  it('keeps a whole project tree while any project in it runs', async () => {
    const map = await buildMap();
    const { log, composed } = map;
    const parent = (
      await composed.commands.createProject({
        name: 'Parent',
        workspace: '/w/p',
        bodyId: 'b-saturn',
      })
    ).value;
    const child = (
      await composed.commands.createProject({
        name: 'Child',
        workspace: '/w/p/c',
        bodyId: 'b-titan',
        parentProjectId: parent.id,
      })
    ).value;
    await composed.commands.closeProject(child.id, USER);
    const s = selectHistory(log.tables);
    expect(s.projects.has(child.id)).toBe(false); // its parent runs
    await composed.commands.setProjectState(parent.id, 'in_progress');
    await composed.commands.closeProject(parent.id, USER);
    expect(selectHistory(log.tables).projects.has(parent.id)).toBe(true);
    expect(selectHistory(log.tables).projects.has(child.id)).toBe(true);
  }, 20_000);
});

describe('event attribution (P8-34)', () => {
  const selection = (ids: Partial<Record<keyof HistorySelection, Id[]>>): HistorySelection => {
    const s = {} as HistorySelection;
    for (const k of [
      'projects',
      'tasks',
      'agents',
      'questions',
      'proposals',
      'deliverables',
      'areas',
      'jobs',
      'panels',
      'bodies',
    ] as const) {
      s[k] = new Set(ids[k] ?? []);
    }
    return s;
  };

  it('reads the agent of every agent-subject type from `agentId`, as the SQL shortcut does', () => {
    for (const type of AGENT_SUBJECT_TYPES) {
      const event = fixtures[type] as Event & { agentId: Id };
      expect(belongsToRemoved(event, selection({ agents: [event.agentId] })), type).toBe(true);
      expect(belongsToRemoved(event, selection({ agents: ['someone-else'] })), type).toBe(false);
    }
  });

  it('the row-neutral types change no row of the fold', () => {
    const world = { ...emptyWorld(), agents: { a: fixtures['agent.created'].agent } };
    for (const type of ROW_NEUTRAL_TYPES) {
      const after = applyEvent(world, {
        seq: 9,
        at: '2026-12-01T09:00:00.000Z',
        event: fixtures[type],
      });
      expect({ ...after, seq: 0 }, type).toEqual({ ...world, seq: 0 });
      // Only the type is read for them: a bare one folds the same way.
      const bare = applyEvent(world, {
        seq: 9,
        at: '2026-12-01T09:00:00.000Z',
        event: { type } as Event,
      });
      expect(bare, type).toEqual(after);
    }
  });

  it('a body placement goes with its host; the body’s own events stay', () => {
    const s = selection({ tasks: ['t-gone'], projects: ['p-gone'] });
    const assigned = (kind: 'task' | 'project' | 'areas', id: Id): Event => ({
      type: 'body.assigned',
      bodyId: 'b-asteroid-1',
      host: { kind, id },
    });
    expect(belongsToRemoved(assigned('task', 't-gone'), s)).toBe(true);
    expect(belongsToRemoved(assigned('areas', 'p-gone'), s)).toBe(true);
    expect(belongsToRemoved(assigned('task', 't-kept'), s)).toBe(false);
    expect(belongsToRemoved({ type: 'body.freed', bodyId: 'b-asteroid-1' }, s)).toBe(false);
    // A standalone approval stays; a project's goes with it.
    const recorded = fixtures['approval.recorded'];
    expect(belongsToRemoved({ ...recorded, projectId: undefined } as Event, s)).toBe(false);
    expect(belongsToRemoved({ ...recorded, projectId: 'p-gone' } as Event, s)).toBe(true);
  });
});
