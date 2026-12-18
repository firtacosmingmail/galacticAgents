import { describe, expect, it } from 'vitest';
import type { Event, EventEnvelope } from './events.js';
import { applyEvent, applySnapshot, emptyWorld, foldEvent, panelsOf } from './world.js';
import { SnapshotMessage } from './ws.js';
import * as d from './fixtures/domain.js';
import { events } from './fixtures/events.js';

const at = (n: number) => `2026-10-24T09:00:${String(n).padStart(2, '0')}.000Z`;
const env = (seq: number, event: Event): EventEnvelope => ({ seq, at: at(seq), event });

describe('the world fold of area.*, job.* and job_run.* (P10-01)', () => {
  it('folds areas and jobs, stamping updatedAt on changes', () => {
    let w = applyEvent(emptyWorld(), env(1, events['area.created']));
    w = applyEvent(w, env(2, events['job.created']));
    expect(w.areas[d.area.id]).toEqual(d.area);
    expect(w.jobs[d.job.id]).toEqual(d.job);

    w = applyEvent(
      w,
      env(3, { type: 'job.updated', jobId: d.job.id, changes: { state: 'paused' } }),
    );
    expect(w.jobs[d.job.id]).toEqual({ ...d.job, state: 'paused', updatedAt: at(3) });

    w = applyEvent(
      w,
      env(4, { type: 'area.updated', areaId: d.area.id, changes: { name: 'Sales' } }),
    );
    expect(w.areas[d.area.id]).toEqual({ ...d.area, name: 'Sales', updatedAt: at(4) });
  });

  it('clears a job field with null', () => {
    let w = applyEvent(emptyWorld(), env(1, events['job.created']));
    w = applyEvent(
      w,
      env(2, { type: 'job.updated', jobId: d.job.id, changes: { nextRunAt: null } }),
    );
    expect(w.jobs[d.job.id]).not.toHaveProperty('nextRunAt');
  });

  it('job_run.* leave the world as it was (run history is REST)', () => {
    const before = applyEvent(emptyWorld(), env(1, events['job.created']));
    const started = applyEvent(before, env(2, events['job_run.started']));
    expect(started).toEqual({ ...before, seq: 2 });
    const ended = applyEvent(started, env(3, events['job_run.ended']));
    expect(ended).toEqual({ ...before, seq: 3 });
  });

  it('an update to an unknown job or area changes nothing', () => {
    const w = applyEvent(emptyWorld(), env(1, events['job.updated']));
    expect(w.jobs).toEqual({});
  });

  it('a world built before P10-01 folds the new events', () => {
    const { areas: _a, jobs: _j, ...old } = emptyWorld();
    const w = applyEvent(old as ReturnType<typeof emptyWorld>, env(1, events['job.created']));
    expect(w.jobs[d.job.id]).toEqual(d.job);
  });
});

describe('snapshots with and without areas and jobs', () => {
  const base = {
    type: 'snapshot',
    logId: 'log-1',
    seq: 5,
    agents: [],
    bodies: [],
    projects: [],
    tasks: [],
    questions: [],
    proposals: [],
    statuses: [],
  };

  it('applies a snapshot that carries them', () => {
    const w = applySnapshot(SnapshotMessage.parse({ ...base, areas: [d.area], jobs: [d.job] }));
    expect(w.areas).toEqual({ [d.area.id]: d.area });
    expect(w.jobs).toEqual({ [d.job.id]: d.job });
  });

  it('an older server’s snapshot gives empty records', () => {
    const w = applySnapshot(SnapshotMessage.parse(base));
    expect(w.areas).toEqual({});
    expect(w.jobs).toEqual({});
  });
});

describe('the world fold of panel.* and panels.arranged (P15-01)', () => {
  const second = {
    ...d.panel,
    id: 'pn-2',
    title: 'Second',
    layout: { order: 1, w: 2, h: 1 },
  } as const;

  it('folds created, updated, arranged and removed; panelsOf sorts by order', () => {
    let w = applyEvent(emptyWorld(), env(1, events['panel.created']));
    w = applyEvent(w, env(2, { type: 'panel.created', panel: second }));
    expect(panelsOf(w, d.panel.projectId).map((p) => p.id)).toEqual(['pn-1', 'pn-2']);

    w = applyEvent(
      w,
      env(3, {
        type: 'panel.updated',
        panelId: 'pn-1',
        changes: { layout: { order: 5, w: 1, h: 1 } },
        by: { type: 'user' },
      }),
    );
    expect(w.panels['pn-1']?.layout.order).toBe(5);
    expect(w.panels['pn-1']?.updatedAt).toBe(at(3));
    expect(panelsOf(w, d.panel.projectId).map((p) => p.id)).toEqual(['pn-2', 'pn-1']);

    w = applyEvent(
      w,
      env(4, {
        type: 'panels.arranged',
        projectId: d.panel.projectId,
        layouts: [
          { panelId: 'pn-1', layout: { order: 0, w: 1, h: 1 } },
          { panelId: 'pn-2', layout: { order: 1, w: 4, h: 2, hidden: true } },
          { panelId: 'pn-unknown', layout: { order: 2, w: 1, h: 1 } },
        ],
        by: { type: 'user' },
      }),
    );
    expect(panelsOf(w, d.panel.projectId).map((p) => p.id)).toEqual(['pn-1', 'pn-2']);
    expect(w.panels['pn-2']?.layout).toEqual({ order: 1, w: 4, h: 2, hidden: true });
    expect(w.panels['pn-unknown']).toBeUndefined();

    w = applyEvent(w, env(5, events['panel.removed']));
    expect(Object.keys(w.panels)).toEqual(['pn-2']);
  });

  it('job.values_cleared folds to nothing, and panelsOf is per project', () => {
    const w = applyEvent(emptyWorld(), env(1, events['panel.created']));
    const after = applyEvent(w, env(2, events['job.values_cleared']));
    expect(after.panels).toEqual(w.panels);
    expect(panelsOf(after, 'other-project')).toEqual([]);
  });

  it('a snapshot carries the panels; an older one gives none', () => {
    const base = {
      type: 'snapshot',
      logId: 'log-1',
      seq: 5,
      agents: [],
      bodies: [],
      projects: [],
      tasks: [],
      questions: [],
      proposals: [],
      statuses: [],
    };
    expect(applySnapshot(SnapshotMessage.parse({ ...base, panels: [d.panel] })).panels).toEqual({
      [d.panel.id]: d.panel,
    });
    expect(applySnapshot(SnapshotMessage.parse(base)).panels).toEqual({});
  });
});

const user = { type: 'user' } as const;

describe('the world fold of Auto and approval marks (P13-13)', () => {
  const mark = (events['approval_mark.added'] as Extract<Event, { type: 'approval_mark.added' }>)
    .mark;

  it('folds auto on the switch event and drops it when switched without auto', () => {
    let w = applyEvent(emptyWorld(), env(1, { type: 'project.created', project: d.project }));
    w = applyEvent(
      w,
      env(2, { type: 'waykeeper_approvals.set', projectId: 'p-1', on: true, auto: true, by: user }),
    );
    expect(w.projects['p-1']).toMatchObject({ waykeeperApprovals: true, waykeeperAuto: true });
    w = applyEvent(
      w,
      env(3, { type: 'waykeeper_approvals.set', projectId: 'p-1', on: true, by: user }),
    );
    expect(w.projects['p-1']!.waykeeperApprovals).toBe(true);
    expect('waykeeperAuto' in w.projects['p-1']!).toBe(false);
  });

  it('appends added marks and drops removed ones, and closing forgets Auto', () => {
    let w = applyEvent(emptyWorld(), env(1, { type: 'project.created', project: d.project }));
    w = applyEvent(
      w,
      env(2, { type: 'waykeeper_approvals.set', projectId: 'p-1', on: true, auto: true, by: user }),
    );
    w = applyEvent(w, env(3, { type: 'approval_mark.added', mark }));
    expect(w.projects['p-1']!.approvalMarks).toEqual([mark]);
    w = applyEvent(
      w,
      env(4, {
        type: 'approval_mark.removed',
        projectId: 'p-1',
        markId: mark.id,
        by: user,
        reason: 'removed by the user',
      }),
    );
    expect('approvalMarks' in w.projects['p-1']!).toBe(false);
    w = applyEvent(
      w,
      env(5, {
        type: 'project.state_changed',
        projectId: 'p-1',
        from: 'in_progress',
        to: 'completed',
        by: user,
      }),
    );
    expect('waykeeperAuto' in w.projects['p-1']!).toBe(false);
  });
});

describe('the world fold of send grants and standalone marks (P13-23)', () => {
  const grant = (events['send_grant.added'] as Extract<Event, { type: 'send_grant.added' }>).grant;
  const standaloneGrant = (() => {
    const { projectId: _p, ...rest } = grant;
    return { ...rest, id: 'sg-2' };
  })();
  const mark = (events['approval_mark.added'] as Extract<Event, { type: 'approval_mark.added' }>)
    .mark;

  it('appends a project grant to the project and drops it when removed', () => {
    let w = applyEvent(emptyWorld(), env(1, { type: 'project.created', project: d.project }));
    w = applyEvent(w, env(2, { type: 'send_grant.added', grant }));
    expect(w.projects['p-1']!.sendGrants).toEqual([grant]);
    expect(w.standalone.sendGrants).toEqual([]);
    w = applyEvent(
      w,
      env(3, {
        type: 'send_grant.removed',
        grantId: grant.id,
        projectId: 'p-1',
        by: user,
        reason: 'removed by the user',
      }),
    );
    expect('sendGrants' in w.projects['p-1']!).toBe(false);
  });

  it('keeps a grant without projectId under standalone', () => {
    let w = applyEvent(emptyWorld(), env(1, { type: 'send_grant.added', grant: standaloneGrant }));
    expect(w.standalone.sendGrants).toEqual([standaloneGrant]);
    w = applyEvent(
      w,
      env(2, {
        type: 'send_grant.removed',
        grantId: 'sg-2',
        by: user,
        reason: 'removed by the user',
      }),
    );
    expect(w.standalone.sendGrants).toEqual([]);
  });

  it('pauses and unpauses a project grant and a standalone one (P13-34)', () => {
    let w = applyEvent(emptyWorld(), env(1, { type: 'project.created', project: d.project }));
    w = applyEvent(w, env(2, { type: 'send_grant.added', grant }));
    w = applyEvent(w, env(3, { type: 'send_grant.added', grant: standaloneGrant }));
    w = applyEvent(
      w,
      env(4, { type: 'send_grant.paused', grantId: grant.id, projectId: 'p-1', questionId: 'q-9' }),
    );
    w = applyEvent(w, env(5, { type: 'send_grant.paused', grantId: 'sg-2', questionId: 'q-9' }));
    expect(w.projects['p-1']!.sendGrants).toEqual([{ ...grant, pausedBy: 'q-9' }]);
    expect(w.standalone.sendGrants).toEqual([{ ...standaloneGrant, pausedBy: 'q-9' }]);
    w = applyEvent(
      w,
      env(6, {
        type: 'send_grant.unpaused',
        grantId: grant.id,
        projectId: 'p-1',
        questionId: 'q-9',
        reason: 'kept',
      }),
    );
    w = applyEvent(
      w,
      env(7, { type: 'send_grant.unpaused', grantId: 'sg-2', questionId: 'q-9', reason: 'kept' }),
    );
    expect(w.projects['p-1']!.sendGrants).toEqual([grant]);
    expect(w.standalone.sendGrants).toEqual([standaloneGrant]);
  });

  it('keeps a mark without projectId under standalone', () => {
    const { projectId: _p, ...standaloneMark } = mark;
    let w = applyEvent(emptyWorld(), env(1, { type: 'approval_mark.added', mark: standaloneMark }));
    expect(w.standalone.approvalMarks).toEqual([standaloneMark]);
    w = applyEvent(
      w,
      env(2, { type: 'approval_mark.removed', markId: mark.id, by: user, reason: 'removed' }),
    );
    expect(w.standalone.approvalMarks).toEqual([]);
  });

  it('keeps a recorded approval without projectId under standalone (P13-27)', () => {
    const approval = {
      kind: 'read-only gh query',
      summary: 'Bash: gh pr view 12',
      agentId: 'a-1',
      questionId: 'q-1',
      at: '2026-11-18T10:00:00.000Z',
    };
    const w = applyEvent(emptyWorld(), env(1, { type: 'approval.recorded', approval }));
    expect(w.standalone.recordedApprovals).toEqual([approval]);
  });
});

describe('foldEvent: events that change no row keep the world (P8-31)', () => {
  const world = applySnapshot({
    logId: 'log-a',
    seq: 4,
    agents: [d.agent],
    bodies: [d.body],
    projects: [d.project],
    tasks: [d.task],
    questions: [d.question],
    proposals: [d.proposal],
    statuses: [],
  });

  it.each(['agent.tool_call', 'agent.idle', 'message.sent', 'message.delivered'] as const)(
    'keeps the world and its records for %s',
    (type) => {
      const after = foldEvent(world, env(5, events[type]));
      expect(after).toBe(world);
      expect(after.agents).toBe(world.agents);
      expect(after.tasks).toBe(world.tasks);
      expect(after.questions).toBe(world.questions);
      // applyEvent's contract is unchanged: a new world at the event's seq, the same records.
      const applied = applyEvent(world, env(5, events[type]));
      expect(applied.seq).toBe(5);
      expect(applied.agents).toBe(world.agents);
    },
  );

  it('keeps the world for a change to an unknown row', () => {
    const unknown: Event = {
      type: 'task.state_changed',
      taskId: 'nope',
      from: 'approved',
      to: 'in_progress',
    };
    expect(foldEvent(world, env(5, unknown))).toBe(world);
  });

  it('returns a new world at the seq for a real change, the untouched records kept', () => {
    const after = foldEvent(world, env(5, events['agent.finished'])); // a cost report
    expect(after).not.toBe(world);
    expect(after.seq).toBe(5);
    expect(after.spend[d.agent.id]).toBeDefined();
    expect(after.agents).toBe(world.agents);
    expect(after.tasks).toBe(world.tasks);
  });
});
