import type { Database } from 'better-sqlite3';
import {
  PromotionOutcome,
  proposalJobOf,
  proposalPanelOf,
  proposalPlan,
  proposalPromotion,
  taskTitle,
  type Actor,
  type BackupOutcome,
  type Body,
  type Event,
  type ExportedEvent,
  type HistoryClearBlocker,
  type HistoryClearCounts,
  type HistoryClearPreview,
  type HistoryClearResponse,
  type HistoryClearSelection,
  type Host,
  type Id,
  type WorkState,
} from '@galactic/protocol';
import { databaseBytes } from '../db/backup.js';
import { openDatabase } from '../db/database.js';
import { diffRows, foldLog } from '../db/map-import.js';
import { tables as openTables, type Tables } from '../db/tables.js';
import { nextTick, vacuumIncrementally } from '../db/vacuum.js';
import type { EventLog } from './event-log.js';
import { standaloneOf } from './waykeeper-approvals.js';

/**
 * "Clear history" (P8-34; SPEC decision 168): deletes, for good, every finished project and every
 * finished standalone task with everything under them, and their events — the database shrinks.
 *
 * **What goes.** A project tree (a project and its sub-projects, by `parentProjectId`) goes when
 * every project in it is `completed` or `archived`; a tree with one running project stays whole (a
 * running project keeps its whole history, its finished sub-projects included). With a tree go its
 * tasks, areas, jobs (and their run history), dashboard panels and deliverables (and their runs and
 * output). A standalone task goes when it is `completed`, `archived` or `failed`. With the work go
 * the agents placed on it (never the Harmonizer), the questions they asked, their transcripts,
 * spend, process and launch rows; and the proposals that belong to nothing kept: a card whose
 * project or task (its plan, job or panel project, its promotion's work, the work it created —
 * `meta.proposalId`) is all removed, or a decided card (approved, rejected) that belongs to
 * nothing at all. Bodies are never deleted: one that hosted removed work, or shows a "moved to …"
 * marker for it, is freed. Nothing outside the database is touched (workspaces, worktrees,
 * deliverable files), nor settings, policy and standalone approvals.
 *
 * **Which events go** (`belongsToRemoved`): an event goes with the one entity it is about — the
 * agent of an `agent.*`, `message.*` or `permission.decided` (`agentId`: the agent whose chat or
 * activity it is, so a removed Waykeeper's report to the Harmonizer stays in the Harmonizer's chat),
 * the question, proposal, project, task, deliverable, area, job or panel its id names, a control
 * or budget event's target, and a body placement's (`body.assigned`, `body.moved`) host. A
 * project-scoped approval, mark, grant or rule goes with its project; a standalone one (no
 * `projectId`) stays. `body.created`, `body.freed` and `body.retired` stay: bodies stay.
 *
 * **The replay check.** The tables are projections of the log (TECHNOLOGY §6.1), so after the
 * deletes the remaining log must rebuild exactly the remaining rows. Inside the one transaction
 * the clear folds the remaining log with the map import's fold (`foldLog`, from the seeded body
 * catalogue) and compares (`diffRows`, the standalone row too); any difference the log and the
 * rows did not already have before the clear (folded the same way first), any foreign key the
 * deletes broke, and a fold that fails at all (before or after), rolls everything back and
 * refuses with the differences. Differences and orphan rows that were there before (rows changed
 * without an event by an older build) are left as they were and reported.
 *
 * **Only what was confirmed.** The dry run returns its selection (projects, tasks, cards); the
 * user confirms it, and the clear removes the part of it that is still finished when it commits,
 * never work that finished after the dry run (or during the backup) — that waits for the next
 * clear, so nothing goes that the user was not shown.
 *
 * The clear is one command: the deletes, the bodies freed, the check, a new log identity
 * (`EventLog.renewLogId`: a client resuming from a `seq` of the old story takes a snapshot) and
 * `history.cleared` commit together or not at all. It refuses while an agent it would remove still
 * runs (a live session or process), a managed run of a removed deliverable is not ended, or a
 * removed job's run is under way. The service around it (`HistoryClearService`) takes the
 * `pre-clear` backup first and gives the freed pages back afterwards.
 */

/** A project counts as finished, and its tree may go, in these states (decision 168). */
const FINISHED_PROJECT: ReadonlySet<WorkState> = new Set<WorkState>(['completed', 'archived']);
/** A standalone task goes in these states (`failed` is also a cancelled one). */
const FINISHED_STANDALONE: ReadonlySet<WorkState> = new Set<WorkState>([
  'completed',
  'archived',
  'failed',
]);

/** Everything the clear removes, by id. */
export interface HistorySelection {
  projects: Set<Id>;
  tasks: Set<Id>;
  agents: Set<Id>;
  questions: Set<Id>;
  proposals: Set<Id>;
  deliverables: Set<Id>;
  areas: Set<Id>;
  jobs: Set<Id>;
  panels: Set<Id>;
  /** Bodies that host removed work or show a marker for it: freed, never deleted. */
  bodies: Set<Id>;
}

export type HistoryClearErrorCode = 'busy' | 'drift' | 'backup';

export class HistoryClearError extends Error {
  override readonly name = 'HistoryClearError';

  constructor(
    readonly code: HistoryClearErrorCode,
    message: string,
    /** `busy`: the agents still running; `drift`: the replay check's differences. */
    readonly details: { running?: HistoryClearBlocker[]; differences?: string[] } = {},
  ) {
    super(message);
  }
}

/**
 * What would go (or goes): the selection from the tables as they are now. With `confirmed` (what
 * the user saw in the dry run and confirmed), only the part of it that was confirmed: a project
 * tree goes only if every project and task in it was confirmed, a standalone task or a card only
 * if it was — work that finished after the dry run stays for the next clear.
 */
export function selectHistory(t: Tables, confirmed?: HistoryClearSelection): HistorySelection {
  const ok = (list: readonly Id[] | undefined) => {
    const set = list ? new Set(list) : undefined;
    return (id: Id) => set === undefined || set.has(id);
  };
  const okProject = ok(confirmed?.projects);
  const okTask = ok(confirmed?.tasks);
  const okProposal = ok(confirmed?.proposals);
  const allTasks = t.tasks.all();
  const tasksOf = new Map<Id, Id[]>();
  for (const task of allTasks) {
    if (task.projectId !== undefined) {
      tasksOf.set(task.projectId, [...(tasksOf.get(task.projectId) ?? []), task.id]);
    }
  }
  const projects = t.projects.all();
  const children = new Map<Id, Id[]>();
  const known = new Set(projects.map((p) => p.id));
  for (const p of projects) {
    if (p.parentProjectId && known.has(p.parentProjectId)) {
      children.set(p.parentProjectId, [...(children.get(p.parentProjectId) ?? []), p.id]);
    }
  }
  const state = new Map(projects.map((p) => [p.id, p.state]));
  const removedProjects = new Set<Id>();
  for (const root of projects) {
    if (root.parentProjectId && known.has(root.parentProjectId)) continue;
    const tree: Id[] = [];
    const walk = (id: Id) => {
      tree.push(id);
      for (const child of children.get(id) ?? []) walk(child);
    };
    walk(root.id);
    if (
      tree.every(
        (id) =>
          FINISHED_PROJECT.has(state.get(id)!) &&
          okProject(id) &&
          (tasksOf.get(id) ?? []).every(okTask),
      )
    ) {
      for (const id of tree) removedProjects.add(id);
    }
  }

  const tasks = new Set<Id>();
  for (const task of allTasks) {
    if (task.projectId !== undefined) {
      if (removedProjects.has(task.projectId)) tasks.add(task.id);
    } else if (FINISHED_STANDALONE.has(task.state) && okTask(task.id)) tasks.add(task.id);
  }

  const agents = new Set<Id>();
  for (const a of t.agents.all()) {
    if (a.role === 'harmonizer') continue;
    if (
      (a.projectId !== undefined && removedProjects.has(a.projectId)) ||
      (a.taskId !== undefined && tasks.has(a.taskId))
    ) {
      agents.add(a.id);
    }
  }

  const questions = new Set<Id>();
  for (const q of t.questions.all()) if (agents.has(q.originAgentId)) questions.add(q.id);

  const deliverables = new Set<Id>();
  for (const d of t.deliverables.all()) {
    if (
      (d.projectId !== undefined && removedProjects.has(d.projectId)) ||
      (d.taskId !== undefined && tasks.has(d.taskId))
    ) {
      deliverables.add(d.id);
    }
  }
  const ofProjects = (rows: { id: Id; projectId: Id }[]) =>
    new Set(rows.filter((r) => removedProjects.has(r.projectId)).map((r) => r.id));
  const areas = ofProjects(t.areas.all());
  const jobs = ofProjects(t.jobs.all());
  const panels = ofProjects(t.panels.all());

  const removedHost = (host: Host | undefined): boolean =>
    host !== undefined &&
    (host.kind === 'task' ? tasks.has(host.id) : removedProjects.has(host.id));

  // A card's owners: the project or work it is about, and the work it created.
  const owners = new Map<Id, Host[]>();
  const own = (proposalId: unknown, host: Host) => {
    if (typeof proposalId !== 'string') return;
    owners.set(proposalId, [...(owners.get(proposalId) ?? []), host]);
  };
  for (const p of projects) own(p.meta?.['proposalId'], { kind: 'project', id: p.id });
  for (const task of allTasks) own(task.meta?.['proposalId'], { kind: 'task', id: task.id });
  const proposals = new Set<Id>();
  for (const card of t.proposals.all()) {
    const project = (id: Id | undefined) =>
      id !== undefined && own(card.id, { kind: 'project', id });
    project(proposalPlan(card)?.projectId);
    project(proposalJobOf(card)?.projectId);
    project(proposalPanelOf(card)?.projectId);
    const promotion = proposalPromotion(card);
    if (promotion) {
      own(card.id, promotion.target);
      project(promotion.toProjectId);
    }
    const carried = PromotionOutcome.safeParse(card.meta?.['carriedOut']);
    if (carried.success) {
      own(card.id, carried.data.target);
      project(carried.data.projectId);
    }
    const mine = owners.get(card.id) ?? [];
    const decided = card.state === 'approved' || card.state === 'rejected';
    if ((mine.length > 0 ? mine.every(removedHost) : decided) && okProposal(card.id)) {
      proposals.add(card.id);
    }
  }

  const bodies = new Set<Id>();
  for (const b of t.bodies.all()) {
    if (removedHost(b.host) || removedHost(b.movedTo?.host)) bodies.add(b.id);
  }

  return {
    projects: removedProjects,
    tasks,
    agents,
    questions,
    proposals,
    deliverables,
    areas,
    jobs,
    panels,
    bodies,
  };
}

/**
 * Whether the event goes with the removed entities: it is about one of them (see the module
 * comment). An exhaustive switch, so a new event type has to say where it belongs.
 */
export function belongsToRemoved(event: Event, s: HistorySelection): boolean {
  const host = (h: Host) => (h.kind === 'task' ? s.tasks.has(h.id) : s.projects.has(h.id));
  const project = (id: Id | undefined) => id !== undefined && s.projects.has(id);
  switch (event.type) {
    case 'agent.created':
      return s.agents.has(event.agent.id);
    case 'agent.updated':
    case 'agent.spawned':
    case 'agent.output':
    case 'agent.tool_call':
    case 'agent.needs_input':
    case 'agent.progress':
    case 'agent.idle':
    case 'agent.stalled':
    case 'agent.paused':
    case 'agent.resumed':
    case 'agent.finished':
    case 'agent.failed':
    case 'agent.stopped':
    case 'agent.interrupted':
    case 'recovery.needs_attention':
    case 'agent.processes_stopped':
    case 'message.sent':
    case 'message.delivered':
    case 'permission.decided':
      return s.agents.has(event.agentId);
    case 'question.opened':
      return s.questions.has(event.question.id);
    case 'question.escalated':
    case 'question.answered':
    case 'question.drafted':
    case 'question.launch_used':
    case 'question.reassigned':
    case 'question.cancelled':
      return s.questions.has(event.questionId);
    case 'permission.rule_added':
      return project(event.rule.projectId);
    case 'permission.rule_removed':
    case 'waykeeper_approvals.set':
    case 'standing_approval.removed':
    case 'approval_mark.removed':
    case 'send_grant.removed':
    case 'send_grant.paused':
    case 'send_grant.unpaused':
    case 'approval.recorded':
    case 'panels.arranged':
      return project(event.projectId);
    case 'standing_approval.added':
      return project(event.approval.projectId);
    case 'approval_mark.added':
      return project(event.mark.projectId);
    case 'send_grant.added':
      return project(event.grant.projectId);
    case 'proposal.created':
      return s.proposals.has(event.proposal.id);
    case 'proposal.approved':
    case 'proposal.edited':
    case 'proposal.rejected':
    case 'proposal.parked':
    case 'proposal.unparked':
    case 'promotion.carried_out':
      return s.proposals.has(event.proposalId);
    case 'body.assigned':
    case 'body.moved':
      return host(event.host);
    case 'body.created':
    case 'body.freed':
    case 'body.retired':
      return false; // bodies stay
    case 'project.created':
      return s.projects.has(event.project.id);
    case 'project.updated':
    case 'project.state_changed':
      return s.projects.has(event.projectId);
    case 'task.created':
      return s.tasks.has(event.task.id);
    case 'task.updated':
    case 'task.state_changed':
      return s.tasks.has(event.taskId);
    case 'control.stop':
    case 'control.cancel':
    case 'control.pause':
    case 'control.resume':
    case 'control.edit':
    case 'control.close':
    case 'control.archive':
    case 'control.pin':
    case 'control.reopen':
      return event.target.kind === 'agent'
        ? s.agents.has(event.target.id)
        : host({ kind: event.target.kind, id: event.target.id });
    case 'budget.set':
    case 'budget.warning':
    case 'budget.exceeded':
    case 'budget.spawn_refused':
      return host(event.target);
    case 'deliverable.added':
      return s.deliverables.has(event.deliverable.id);
    case 'deliverable.updated':
    case 'deliverable.removed':
    case 'deliverable.restored':
    case 'deliverable.opened':
    case 'run.ports':
    case 'run.ended':
      return s.deliverables.has(event.deliverableId);
    case 'run.started':
      return s.deliverables.has(event.run.deliverableId);
    case 'area.created':
      return s.areas.has(event.area.id);
    case 'area.updated':
      return s.areas.has(event.areaId);
    case 'job.created':
      return s.jobs.has(event.job.id);
    case 'job.updated':
    case 'job.values_cleared':
    case 'job_run.ended':
      return s.jobs.has(event.jobId);
    case 'job_run.started':
      return s.jobs.has(event.run.jobId);
    case 'panel.created':
      return s.panels.has(event.panel.id);
    case 'panel.updated':
    case 'panel.removed':
      return s.panels.has(event.panelId);
    case 'history.cleared':
      return false;
  }
}

/** Runs `fn` over `ids` in slices small enough for one statement's parameters. */
function inSlices<T extends Id | number>(
  ids: Iterable<T>,
  fn: (slice: T[], marks: string) => void,
): void {
  const all = [...ids];
  for (let i = 0; i < all.length; i += 500) {
    const slice = all.slice(i, i + 500);
    fn(slice, slice.map(() => '?').join(', '));
  }
}

/** `DELETE FROM <table> WHERE <where> IN (ids)`, a slice at a time; the rows deleted. */
function deleteIn(db: Database, table: string, where: string, ids: Iterable<Id | number>): number {
  let n = 0;
  inSlices(ids, (slice, marks) => {
    n += db.prepare(`DELETE FROM ${table} WHERE ${where} IN (${marks})`).run(...slice).changes;
  });
  return n;
}

function countIn(db: Database, table: string, column: string, ids: Iterable<Id>): number {
  let n = 0;
  inSlices(ids, (slice, marks) => {
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (${marks})`)
      .get(...slice) as { n: number };
    n += row.n;
  });
  return n;
}

/** The log, oldest first, read a row at a time (a large log is never held in memory whole). */
function* readLog(db: Database): Generator<ExportedEvent & { event: Event }> {
  // The bulk of a log (tool calls, chat) folds to no row: only its type is read (P8-34 measured
  // the full parse at about half of the check's time on a 58 000-event log).
  const neutral = ROW_NEUTRAL_TYPES.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT id, at, CASE WHEN type IN (${neutral}) THEN json_object('type', type)
                           ELSE payload END AS payload
         FROM events ORDER BY id`,
    )
    .iterate(...ROW_NEUTRAL_TYPES) as Iterable<{ id: number; at: string; payload: string }>;
  for (const r of rows) yield { seq: r.id, at: r.at, event: JSON.parse(r.payload) as Event };
}

/**
 * Event types the world fold (`applyEvent`) turns into no row change at all — it returns the
 * world with only its `seq` moved: the replay check reads only their type. Held to the fold by
 * `history-clear.test.ts`.
 */
export const ROW_NEUTRAL_TYPES = [
  'agent.tool_call',
  'agent.progress',
  'agent.needs_input',
  'message.sent',
  'message.delivered',
] as const satisfies readonly Event['type'][];

/**
 * Event types about one agent, named by the payload's `agentId` (`belongsToRemoved`'s first
 * group but `agent.created`): the scan reads that field in SQL instead of parsing the payload.
 */
export const AGENT_SUBJECT_TYPES = [
  'agent.updated',
  'agent.spawned',
  'agent.output',
  'agent.tool_call',
  'agent.needs_input',
  'agent.progress',
  'agent.idle',
  'agent.stalled',
  'agent.paused',
  'agent.resumed',
  'agent.finished',
  'agent.failed',
  'agent.stopped',
  'agent.interrupted',
  'recovery.needs_attention',
  'agent.processes_stopped',
  'message.sent',
  'message.delivered',
  'permission.decided',
] as const satisfies readonly Event['type'][];

/** An event row as the scan reads it: an agent event's `agentId` only, any other its payload. */
type ScanRow = { id: number; agentId: Id | null; payload: string | null };

const AGENT_TYPES = AGENT_SUBJECT_TYPES.map(() => '?').join(', ');
const SCAN_COLUMNS = `id,
  CASE WHEN type IN (${AGENT_TYPES}) THEN json_extract(payload, '$.agentId') END AS agentId,
  CASE WHEN type IN (${AGENT_TYPES}) THEN NULL ELSE payload END AS payload`;

const goes = (r: ScanRow, s: HistorySelection): boolean =>
  r.payload === null
    ? r.agentId !== null && s.agents.has(r.agentId)
    : belongsToRemoved(JSON.parse(r.payload) as Event, s);

/** The `seq`s of the events that go with the selection, in one pass (inside the clear). */
function eventsToRemove(db: Database, s: HistorySelection): number[] {
  const rows = db
    .prepare(`SELECT ${SCAN_COLUMNS} FROM events ORDER BY id`)
    .iterate(...AGENT_SUBJECT_TYPES, ...AGENT_SUBJECT_TYPES) as Iterable<ScanRow>;
  const seqs: number[] = [];
  for (const r of rows) if (goes(r, s)) seqs.push(r.id);
  return seqs;
}

/**
 * How many events would go (the dry run), a page at a time with the event loop served between
 * pages: the settings page asks on every visit, and a whole-log scan held it for about a second.
 */
async function countEventsToRemove(
  db: Database,
  s: HistorySelection,
  pause: () => Promise<void>,
): Promise<number> {
  const page = db.prepare(`SELECT ${SCAN_COLUMNS} FROM events WHERE id > ? ORDER BY id LIMIT 2000`);
  let after = 0;
  let n = 0;
  for (;;) {
    const rows = page.all(...AGENT_SUBJECT_TYPES, ...AGENT_SUBJECT_TYPES, after) as ScanRow[];
    if (rows.length === 0) return n;
    for (const r of rows) if (goes(r, s)) n++;
    after = rows.at(-1)!.id;
    await pause();
  }
}

/** The body catalogue the migrations seed: where the replay starts, as the map import's does. */
function seededBodies(): Body[] {
  const fresh = openDatabase(':memory:');
  try {
    return openTables(fresh).bodies.all();
  } finally {
    fresh.close();
  }
}

/**
 * Every difference between what the log folds to and what the tables hold (the rows the map
 * import checks, and the standalone row), as readable lines; empty when they agree. A fold that
 * fails refuses the clear (`drift`) whether before or after the deletes: a check that cannot run
 * must never pass.
 */
function differences(db: Database, t: Tables, seed: readonly Body[]): string[] {
  let folded: ReturnType<typeof foldLog>;
  try {
    folded = foldLog(seed, readLog(db));
  } catch (error) {
    const why = `the rebuild failed: ${error instanceof Error ? error.message : String(error)}`;
    throw new HistoryClearError(
      'drift',
      `The log could not be replayed (${why}); nothing was cleared.`,
      { differences: [why] },
    );
  }
  const lines = diffRows(folded.rows, {
    bodies: t.bodies.all(),
    projects: t.projects.all(),
    tasks: t.tasks.all(),
    agents: t.agents.all(),
    questions: t.questions.all(),
    proposals: t.proposals.all(),
    deliverables: t.deliverables.all(),
    areas: t.areas.all(),
    jobs: t.jobs.all(),
    panels: t.panels.all(),
  });
  const stored = standaloneOf(t);
  for (const key of ['approvalMarks', 'sendGrants', 'recordedApprovals'] as const) {
    if (JSON.stringify(folded.standalone[key]) !== JSON.stringify(stored[key])) {
      // The values are in the line: an older difference tolerates only this exact one.
      lines.push(
        `standalone ${key}: ${JSON.stringify(folded.standalone[key])} ≠ ${JSON.stringify(stored[key])}`,
      );
    }
  }
  return lines;
}

/** "Steward of <task>" / "Waykeeper of <project>": a blocker in words. */
function labelOf(t: Tables, agentId: Id): string {
  const agent = t.agents.get(agentId);
  if (!agent) return agentId;
  const role = agent.role === 'steward' ? 'Steward' : 'Waykeeper';
  const task = agent.taskId ? t.tasks.get(agent.taskId) : undefined;
  if (task) return `${role} of "${(taskTitle(task) ?? task.description).slice(0, 80)}"`;
  const project = agent.projectId ? t.projects.get(agent.projectId) : undefined;
  return project ? `${role} of "${project.name}"` : `${role} ${agentId}`;
}

/**
 * What still runs among the work to remove: agents with a live session or process (the runtime's
 * view, and the supervisor's `agent_processes` rows), managed runs of removed deliverables that
 * have not ended, and removed jobs' runs under way. Non-empty: the clear waits.
 */
function blockersOf(
  log: EventLog,
  s: HistorySelection,
  isLive: (id: Id) => boolean,
): HistoryClearBlocker[] {
  const { db, tables: t } = log;
  const processes = db
    .prepare("SELECT agent_id AS id FROM agent_processes WHERE status = 'running'")
    .all() as { id: Id }[];
  const running = new Set(processes.map((r) => r.id));
  const out: HistoryClearBlocker[] = [...s.agents]
    .filter((id) => isLive(id) || running.has(id))
    .map((id) => ({ id, label: labelOf(t, id) }));
  inSlices(s.deliverables, (slice, marks) => {
    const runs = db
      .prepare(
        `SELECT id, deliverable_id AS deliverableId FROM deliverable_runs
          WHERE state <> 'ended' AND deliverable_id IN (${marks})`,
      )
      .all(...slice) as { id: Id; deliverableId: Id }[];
    for (const r of runs) {
      const title = t.deliverables.get(r.deliverableId)?.title ?? r.deliverableId;
      out.push({ id: r.id, label: `a run of "${title}"` });
    }
  });
  inSlices(s.jobs, (slice, marks) => {
    const runs = db
      .prepare(
        `SELECT id, job_id AS jobId FROM job_runs
          WHERE outcome = 'running' AND job_id IN (${marks})`,
      )
      .all(...slice) as { id: Id; jobId: Id }[];
    for (const r of runs) {
      out.push({ id: r.id, label: `a run of the job "${t.jobs.get(r.jobId)?.name ?? r.jobId}"` });
    }
  });
  return out;
}

const busy = (running: HistoryClearBlocker[]) =>
  new HistoryClearError(
    'busy',
    `${running.length} of the things to clear still ${running.length === 1 ? 'runs' : 'run'} ` +
      `(${running
        .slice(0, 3)
        .map((b) => b.label)
        .join(', ')}${running.length > 3 ? ', …' : ''}): stop them or wait for them to end.`,
    { running },
  );

const isEmpty = (s: HistorySelection): boolean =>
  [s.projects, s.tasks, s.agents, s.questions, s.proposals, s.deliverables, s.areas, s.jobs]
    .concat([s.panels, s.bodies])
    .every((set) => set.size === 0);

function countsOf(
  db: Database,
  s: HistorySelection,
  events: number,
  transcriptChunks = countIn(db, 'transcript_chunks', 'agent_id', s.agents),
): HistoryClearCounts {
  return {
    projects: s.projects.size,
    tasks: s.tasks.size,
    agents: s.agents.size,
    questions: s.questions.size,
    proposals: s.proposals.size,
    deliverables: s.deliverables.size,
    areas: s.areas.size,
    jobs: s.jobs.size,
    panels: s.panels.size,
    events,
    transcriptChunks,
    bodiesFreed: s.bodies.size,
  };
}

/** The rows `foreign_key_check` reports, as lines (the same row gives the same line). */
function foreignKeyProblems(db: Database): string[] {
  return (
    db.pragma('foreign_key_check') as {
      table: string;
      rowid: number;
      parent: string;
      fkid: number;
    }[]
  ).map((r) => `${r.table} row ${r.rowid} points at a missing ${r.parent} row (key ${r.fkid})`);
}

export interface ClearOptions {
  /** Whether an agent has a live session or process (the runtime's view); default: none has. */
  isLive?: (agentId: Id) => boolean;
  by?: Actor;
  /** The `pre-clear` backup's file name, recorded on `history.cleared`. */
  backup?: string;
  /** What the user confirmed (the dry run's selection): nothing else is removed. */
  confirmed?: HistoryClearSelection;
}

/** The part of a selection the user confirms (what is under it follows from it). */
function confirmable(s: HistorySelection): HistoryClearSelection {
  return { projects: [...s.projects], tasks: [...s.tasks], proposals: [...s.proposals] };
}

/** The dry run: what the clear would remove now, and what still runs. Changes nothing. */
export async function previewHistoryClear(
  log: EventLog,
  opts: Pick<ClearOptions, 'isLive'> & { pause?: () => Promise<void> } = {},
): Promise<HistoryClearPreview> {
  const s = selectHistory(log.tables);
  const running = blockersOf(log, s, opts.isLive ?? (() => false));
  const bytes = databaseBytes(log.db);
  const events = isEmpty(s) ? 0 : await countEventsToRemove(log.db, s, opts.pause ?? nextTick);
  return { counts: countsOf(log.db, s, events), selection: confirmable(s), running, bytes };
}

export interface ClearOutcome {
  counts: HistoryClearCounts;
  /** The agents removed (the status store forgets them). */
  agents: Id[];
  logId: string;
  seq: number;
  /** Differences the log and the kept rows already had, left as they were. */
  priorDifferences: string[];
}

/**
 * The clear itself, as one command (see the module comment): selects what goes from the tables as
 * they are now, refuses (`busy`) while any of it runs, deletes the rows and their events, frees the
 * bodies, runs the replay check (`drift` rolls everything back), renews the log's identity and
 * logs `history.cleared`. With nothing to remove it changes nothing (no event, same identity).
 */
export function clearHistory(log: EventLog, opts: ClearOptions = {}): ClearOutcome {
  const seed = seededBodies();
  const { value, events } = log.runCommand((ctx): ClearOutcome => {
    const { db } = log;
    const t = ctx.tables;
    const s = selectHistory(t, opts.confirmed);
    if (isEmpty(s)) {
      return {
        counts: countsOf(db, s, 0, 0),
        agents: [],
        logId: log.logId,
        seq: log.currentSeq(),
        priorDifferences: [],
      };
    }
    const running = blockersOf(log, s, opts.isLive ?? (() => false));
    if (running.length > 0) throw busy(running);
    // What the log and the rows disagreed on before: left as it is, never blamed on the clear.
    const before = differences(db, t, seed);
    // Rows already pointing at nothing (an older build's orphan) are not the clear's doing either.
    const orphansBefore = new Set(foreignKeyProblems(db));
    const seqs = eventsToRemove(db, s);

    // Rows reference each other (questions their agent, a sub-project its parent): checked once
    // everything is gone, by `foreign_key_check` below and at the commit.
    db.pragma('defer_foreign_keys = ON');
    deleteIn(db, 'events', 'id', seqs);
    deleteIn(db, 'questions', 'id', s.questions);
    inSlices(s.deliverables, (slice, marks) => {
      db.prepare(
        `DELETE FROM run_output
          WHERE run_id IN (SELECT id FROM deliverable_runs WHERE deliverable_id IN (${marks}))`,
      ).run(...slice);
    });
    deleteIn(db, 'deliverable_runs', 'deliverable_id', s.deliverables);
    deleteIn(db, 'deliverables', 'id', s.deliverables);
    deleteIn(db, 'job_runs', 'job_id', s.jobs);
    deleteIn(db, 'dashboard_panels', 'id', s.panels);
    deleteIn(db, 'jobs', 'id', s.jobs);
    deleteIn(db, 'areas', 'id', s.areas);
    deleteIn(db, 'proposals', 'id', s.proposals);
    const transcriptChunks = deleteIn(db, 'transcript_chunks', 'agent_id', s.agents);
    for (const table of [
      'transcript_compactions',
      'agent_spend',
      'agent_processes',
      'agent_launches',
    ]) {
      deleteIn(db, table, 'agent_id', s.agents);
    }
    for (const [kind, ids] of [
      ['project', s.projects],
      ['task', s.tasks],
    ] as const) {
      inSlices(ids, (slice, marks) => {
        db.prepare(
          `DELETE FROM budget_notices WHERE target_kind = ? AND target_id IN (${marks})`,
        ).run(kind, ...slice);
      });
    }
    deleteIn(db, 'agents', 'id', s.agents);
    deleteIn(db, 'tasks', 'id', s.tasks);
    deleteIn(db, 'projects', 'id', s.projects);
    // Bodies stay, freed of the removed work (and of its "moved to …" markers): what the log
    // without that work's placements folds them to.
    const gone = (h: Host | undefined) =>
      h !== undefined && (h.kind === 'task' ? s.tasks.has(h.id) : s.projects.has(h.id));
    for (const id of s.bodies) {
      const body = t.bodies.get(id);
      if (!body) continue;
      const { host, movedTo, ...rest } = body;
      t.bodies.upsert({
        ...rest,
        ...(host && !gone(host) ? { host } : {}),
        ...(movedTo && !gone(movedTo.host) ? { movedTo } : {}),
      });
    }

    const prior = new Set(before);
    const after = differences(db, t, seed);
    const broken = foreignKeyProblems(db).filter((line) => !orphansBefore.has(line));
    const fresh = [...after.filter((line) => !prior.has(line)), ...broken];
    if (fresh.length > 0) {
      throw new HistoryClearError(
        'drift',
        `Clearing would leave the log and the tables disagreeing (${fresh.length} ` +
          'difference(s)); nothing was cleared.',
        { differences: fresh },
      );
    }

    const counts = countsOf(db, s, seqs.length, transcriptChunks);
    log.renewLogId();
    ctx.emit({
      type: 'history.cleared',
      by: opts.by ?? { type: 'user' },
      removed: counts,
      ...(opts.backup ? { backup: opts.backup } : {}),
    });
    return {
      counts,
      agents: [...s.agents],
      logId: '', // known once committed (below)
      seq: 0,
      priorDifferences: after.filter((line) => prior.has(line)),
    };
  });
  if (events.length === 0) return value; // nothing to clear: nothing written
  // The new identity is taken on at the commit; `history.cleared` is the command's one event.
  return { ...value, logId: log.logId, seq: events.at(-1)!.seq };
}

export interface HistoryClearServiceOptions {
  log: EventLog;
  /** Takes the `pre-clear` backup (`BackupService.backupNow('pre-clear')`); none: refused. */
  backup?: () => Promise<BackupOutcome>;
  isLive?: (agentId: Id) => boolean;
  /** After a clear committed: the runtime forgets the removed agents (status store, derivations). */
  onCleared?: (outcome: ClearOutcome) => void;
  /** Between the dry run's pages and the vacuum's steps (default: the next turn of the event loop). */
  pause?: () => Promise<void>;
}

/**
 * The clear as the settings page runs it: a first look (nothing to clear: nothing done; something
 * still running: refused — either way no backup), then the `pre-clear` backup — refused without
 * one — then the clear (`clearHistory`,
 * which selects again, so work reopened while the backup was taken is kept), then the runtime's
 * clean-up and the freed pages handed back (incremental vacuum, yielding between steps, as P8-02).
 * One clear at a time.
 */
export class HistoryClearService {
  private running = false;

  constructor(private readonly opts: HistoryClearServiceOptions) {}

  preview(): Promise<HistoryClearPreview> {
    return previewHistoryClear(this.opts.log, {
      ...this.liveOption(),
      ...(this.opts.pause ? { pause: this.opts.pause } : {}),
    });
  }

  async clear(
    confirmed: HistoryClearSelection,
    by: Actor = { type: 'user' },
  ): Promise<HistoryClearResponse> {
    if (this.running) {
      throw new HistoryClearError('busy', 'A clear is already under way.', { running: [] });
    }
    this.running = true;
    try {
      const { log } = this.opts;
      const bytesBefore = databaseBytes(log.db);
      // Before the backup: nothing to clear, or something still running, takes no copy.
      const s = selectHistory(log.tables, confirmed);
      if (isEmpty(s)) {
        return {
          counts: countsOf(log.db, s, 0, 0),
          logId: log.logId,
          seq: log.currentSeq(),
          bytesBefore,
          bytesAfter: bytesBefore,
          priorDifferences: [],
        };
      }
      const running = blockersOf(log, s, this.opts.isLive ?? (() => false));
      if (running.length > 0) throw busy(running);
      if (!this.opts.backup) {
        throw new HistoryClearError(
          'backup',
          'Mission Control has no backups here, and the history is never cleared without one.',
        );
      }
      const backup = await this.opts.backup();
      if (backup.outcome !== 'ok' || !backup.name) {
        throw new HistoryClearError(
          'backup',
          `The backup before clearing was not taken (${backup.detail ?? backup.outcome}); ` +
            'nothing was cleared.',
        );
      }
      const outcome = clearHistory(log, {
        ...this.liveOption(),
        by,
        backup: backup.name,
        confirmed,
      });
      this.opts.onCleared?.(outcome);
      await vacuumIncrementally(log.db, this.opts.pause ? { pause: this.opts.pause } : {});
      return {
        counts: outcome.counts,
        backup: backup.name,
        logId: outcome.logId,
        seq: outcome.seq,
        bytesBefore,
        bytesAfter: databaseBytes(log.db),
        priorDifferences: outcome.priorDifferences,
      };
    } finally {
      this.running = false;
    }
  }

  private liveOption(): Pick<ClearOptions, 'isLive'> {
    return this.opts.isLive ? { isLive: this.opts.isLive } : {};
  }
}
