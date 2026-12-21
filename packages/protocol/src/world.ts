import type { AgentSpend } from './budget.js';
import { foldSpend } from './budget.js';
import type { Deliverable, RunSummary } from './deliverables.js';
import type { Agent, Body, Project, Proposal, Question, StatusRecord, Task } from './domain.js';
import { foldProposalMeta, type ProposalMetaChanges } from './domain.js';
import { applyChanges, type EventEnvelope } from './events.js';
import { type Panel } from './dashboard.js';
import type { Area, Job } from './long-term.js';
import type { Id, Meta } from './primitives.js';
import { summarize, type SystemSummary } from './summary.js';
import {
  emptyStandaloneApprovals,
  MAX_RECORDED_APPROVALS,
  type SendGrant,
  type StandaloneApprovals,
} from './waykeeper-approvals.js';
import type { Snapshot } from './ws.js';

/**
 * The world fold (moved here from the web client's `state/reduce.ts` with P8-03): one pure
 * function from the event log to the domain rows, shared by the web client (which folds the
 * stream) and the server (which rebuilds its tables from an imported log, `db/map-import.ts`).
 * The web client's conformance test (`apps/web/src/state/conformance.test.ts`) checks that folding
 * a recorded log equals the server's snapshot after every commit — so the server's rebuild path
 * is covered by the same test.
 */

/** Everything the page knows, derived from the stream only (TECHNOLOGY §6.3). */
export interface WorldState {
  /**
   * The last event folded in. A store that keeps its world for an event changing no row
   * (`foldEvent`, P8-31) keeps this one too: there it is the last event that changed a record,
   * and the store holds the last applied seq beside the world (the web store's `seq`).
   */
  seq: number;
  bodies: Record<Id, Body>;
  projects: Record<Id, Project>;
  tasks: Record<Id, Task>;
  agents: Record<Id, Agent>;
  questions: Record<Id, Question>;
  proposals: Record<Id, Proposal>;
  statuses: Record<Id, StatusRecord>;
  /** Every agent's reported cost (P8-01): the snapshot's, folded on with `foldSpend`. */
  spend: Record<Id, AgentSpend>;
  /**
   * Every deliverable (P9-01), removed ones included, each with its newest run folded from
   * `run.*` (`lastRun`). The snapshot's `deliverables` (absent from older servers: none).
   */
  deliverables: Record<Id, Deliverable>;
  /**
   * The long-term projects' areas and jobs (P10-01). The snapshot's `areas` / `jobs` (absent
   * from older servers: none); `job_run.*` fold to nothing (run history is REST).
   */
  areas: Record<Id, Area>;
  jobs: Record<Id, Job>;
  /** The long-term projects' dashboard panels (P15-01). The snapshot's `panels` (absent: none). */
  panels: Record<Id, Panel>;
  /** Standalone work's approval marks, send grants and recorded approvals (no project). */
  standalone: StandaloneApprovals;
}

export const emptyWorld = (): WorldState => ({
  seq: 0,
  bodies: {},
  projects: {},
  tasks: {},
  agents: {},
  questions: {},
  proposals: {},
  statuses: {},
  spend: {},
  deliverables: {},
  areas: {},
  jobs: {},
  panels: {},
  standalone: emptyStandaloneApprovals(),
});

const byId = <T extends { id: Id }>(items: T[]): Record<Id, T> =>
  Object.fromEntries(items.map((i) => [i.id, i]));

export function applySnapshot(snapshot: Snapshot): WorldState {
  return {
    seq: snapshot.seq,
    bodies: byId(snapshot.bodies),
    projects: byId(snapshot.projects),
    tasks: byId(snapshot.tasks),
    agents: byId(snapshot.agents),
    questions: byId(snapshot.questions),
    proposals: byId(snapshot.proposals),
    statuses: Object.fromEntries(snapshot.statuses.map((s) => [s.agentId, s])),
    spend: Object.fromEntries((snapshot.spend ?? []).map((s) => [s.agentId, s])),
    deliverables: byId(snapshot.deliverables ?? []),
    areas: byId(snapshot.areas ?? []),
    jobs: byId(snapshot.jobs ?? []),
    panels: byId(snapshot.panels ?? []),
    standalone: snapshot.standalone ?? emptyStandaloneApprovals(),
  };
}

/** The agent's spend after `envelope` (P8-01), the same fold as the server's `agent_spend`. */
function spendAfter(state: WorldState, envelope: EventEnvelope, agentId: Id): WorldState {
  // A world built before P8-01 (a test fixture, a replay base) may have no spend yet.
  const spend = state.spend ?? {};
  const next = foldSpend(spend[agentId], envelope);
  return next ? { ...state, spend: { ...spend, [agentId]: next } } : state;
}

/**
 * A proposal decision (P2-09): its field changes, and its `meta` folded by the protocol's
 * `foldProposalMeta` exactly as the server folds it (`parked` set or dropped, `initGit`, `trust`).
 */
function decide(
  map: Record<Id, Proposal>,
  id: Id,
  changes: { [K in keyof Proposal]?: Proposal[K] | undefined },
  metaChanges: ProposalMetaChanges,
): Record<Id, Proposal> {
  const current = map[id];
  if (!current) return map;
  const meta = foldProposalMeta(current.meta, metaChanges);
  return { ...map, [id]: applyChanges(current, { ...changes, meta: meta ?? null }) };
}

/**
 * Applies `changes` to a known item with the server's patch rule (`applyChanges`, P2-20): an
 * `undefined` value means "unchanged", an explicit `null` (a clearable field of `project.updated`
 * or `task.updated`) means "cleared".
 */
/** `meta` without its draft; `null` (nothing left) so `patch` removes the key. */
function withoutDraft(meta: Meta | undefined): Meta | null {
  if (!meta) return null;
  const { draft: _draft, ...rest } = meta;
  return Object.keys(rest).length > 0 ? rest : null;
}

function patch<T extends object>(
  map: Record<Id, T>,
  id: Id,
  changes: { [K in keyof T]?: T[K] | null | undefined },
): Record<Id, T> {
  const current = map[id];
  if (!current) return map;
  return { ...map, [id]: applyChanges(current, changes) };
}

/**
 * Folds one event into the world. Pure: returns a new state, never mutates. The server's domain
 * commands emit events that fully describe their mutations and stamp rows with the event's `at`
 * (P2-01), so folding them here builds exactly the server's tables — `conformance.test.ts`
 * replays a recorded log and checks it against the server's snapshot at every commit.
 */
export function applyEvent(state: WorldState, envelope: EventEnvelope): WorldState {
  const folded = foldEvent(state, envelope);
  return folded === state ? { ...state, seq: envelope.seq } : folded;
}

/**
 * `applyEvent` for a store that keeps its world while nothing changes (P8-31): an event that
 * changes no row (`agent.tool_call`, `message.sent`, … — most of the stream) returns `state`
 * itself, `seq` left behind, so whatever subscribed to the world or one of its records does not
 * render again; any other event returns a new world with `seq` advanced, like `applyEvent`, and
 * every record it did not touch kept. The web store tracks the last applied seq beside it.
 */
export function foldEvent(state: WorldState, envelope: EventEnvelope): WorldState {
  // An event type this build does not know (an imported log from a newer one) falls out of the
  // switch: it changes nothing.
  const folded = foldRows(state, envelope) as WorldState | undefined;
  if (!folded || folded === state || sameRecords(folded, state)) return state;
  return { ...folded, seq: envelope.seq };
}

/** Whether two worlds hold the very same records (`seq` aside). */
function sameRecords(a: WorldState, b: WorldState): boolean {
  for (const key of Object.keys(a) as (keyof WorldState)[]) {
    if (key !== 'seq' && a[key] !== b[key]) return false;
  }
  return Object.keys(a).length === Object.keys(b).length;
}

/** The records after `envelope`: `state` itself when the event changes none (`seq` untouched). */
function foldRows(state: WorldState, envelope: EventEnvelope): WorldState {
  const { at, event } = envelope;
  const next = state;
  switch (event.type) {
    case 'project.created':
      return { ...next, projects: { ...next.projects, [event.project.id]: event.project } };
    case 'project.updated':
      return {
        ...next,
        projects: patch(next.projects, event.projectId, { ...event.changes, updatedAt: at }),
      };
    case 'project.state_changed': {
      const projects = patch(next.projects, event.projectId, { state: event.to, updatedAt: at });
      // Closing or archiving ends the recorded approvals, as on the server (`endStandingApprovals`).
      return {
        ...next,
        projects:
          event.to === 'completed' || event.to === 'archived'
            ? withoutRecorded(projects, event.projectId)
            : projects,
      };
    }

    case 'task.created':
      return { ...next, tasks: { ...next.tasks, [event.task.id]: event.task } };
    case 'task.updated':
      return {
        ...next,
        tasks: patch(next.tasks, event.taskId, { ...event.changes, updatedAt: at }),
      };
    case 'task.state_changed':
      return {
        ...next,
        tasks: patch(next.tasks, event.taskId, { state: event.to, updatedAt: at }),
      };

    case 'body.created':
      return { ...next, bodies: { ...next.bodies, [event.body.id]: event.body } };
    case 'body.assigned':
      return { ...next, bodies: patch(next.bodies, event.bodyId, { host: event.host }) };
    case 'body.freed': {
      const body = next.bodies[event.bodyId];
      if (!body) return next;
      const { host: _host, movedTo: _marker, ...freed } = body;
      return { ...next, bodies: { ...next.bodies, [event.bodyId]: freed } };
    }
    case 'body.retired': {
      // A retired demo body (P7-07) is gone from the world for good, as from the server's
      // snapshot (which leaves its tombstone row out).
      if (!next.bodies[event.bodyId]) return next;
      const { [event.bodyId]: _gone, ...bodies } = next.bodies;
      return { ...next, bodies };
    }
    case 'body.moved': {
      // The old body shows "moved to …" (P2-02, decision 15) until `body.freed`; a task that
      // joined a project lives on the project's body without hosting it (`intoProjectId`).
      let bodies = next.bodies;
      const from = bodies[event.fromBodyId];
      if (from) {
        const { host: _host, ...rest } = from;
        const movedTo = { bodyId: event.toBodyId, host: event.host, at };
        bodies = { ...bodies, [event.fromBodyId]: { ...rest, movedTo } };
      }
      if (event.intoProjectId) return { ...next, bodies };
      return { ...next, bodies: patch(bodies, event.toBodyId, { host: event.host }) };
    }

    case 'question.opened':
      return { ...next, questions: { ...next.questions, [event.question.id]: event.question } };
    case 'question.escalated':
    case 'question.reassigned':
      return {
        ...next,
        questions: patch(next.questions, event.questionId, {
          holder: event.to,
          version: event.version,
          updatedAt: at,
        }),
      };
    case 'question.cancelled': {
      // A dismissal (P9-14) says who and why on the row, as the server keeps it.
      const prior = next.questions[event.questionId]?.meta;
      return {
        ...next,
        questions: patch(next.questions, event.questionId, {
          status: 'cancelled',
          version: event.version,
          updatedAt: at,
          meta: withoutDraft({
            ...prior,
            ...(event.by ? { cancelledBy: event.by, cancelReason: event.reason } : {}),
          }),
        }),
      };
    }
    case 'question.launch_used':
      // The approval's single use is on the row (P12-07): no version bump.
      return {
        ...next,
        questions: patch(next.questions, event.questionId, {
          meta: { ...next.questions[event.questionId]?.meta, launchUsed: true },
        }),
      };
    case 'question.drafted': {
      // A draft is folded as the server keeps it: `meta.draft`, no version bump (P8-19).
      const prior = next.questions[event.questionId]?.meta;
      return {
        ...next,
        questions: patch(next.questions, event.questionId, {
          meta: event.draft ? { ...prior, draft: event.draft } : withoutDraft(prior),
        }),
      };
    }
    case 'question.answered': {
      // The answer's idempotency key goes on the row as the server keeps it (P7-05).
      const prior = next.questions[event.questionId]?.meta;
      const context = next.questions[event.questionId]?.context;
      return {
        ...next,
        questions: patch(next.questions, event.questionId, {
          // A publish approved with edited text carries the approved request (P11-06).
          ...(event.publish && context ? { context: { ...context, publish: event.publish } } : {}),
          status: 'answered',
          answer: event.answer,
          answeredBy: event.answeredBy,
          version: event.version,
          updatedAt: at,
          meta: withoutDraft({
            ...prior,
            ...(event.answerId ? { answerId: event.answerId } : {}),
            ...(event.detail ? { answerDetail: event.detail } : {}),
          }),
        }),
      };
    }

    case 'proposal.created':
      return { ...next, proposals: { ...next.proposals, [event.proposal.id]: event.proposal } };
    case 'proposal.approved':
      return {
        ...next,
        proposals: decide(
          next.proposals,
          event.proposalId,
          { state: 'approved', updatedAt: at },
          { parked: null },
        ),
      };
    case 'proposal.edited': {
      const { initGit, trust, budgetUsd, ...changes } = event.changes;
      return {
        ...next,
        proposals: decide(
          next.proposals,
          event.proposalId,
          { ...changes, state: 'edited', updatedAt: at },
          {
            parked: null,
            ...(initGit !== undefined ? { initGit } : {}),
            ...(trust !== undefined ? { trust } : {}),
            ...(budgetUsd !== undefined ? { budgetUsd } : {}),
          },
        ),
      };
    }
    case 'proposal.rejected':
      return {
        ...next,
        proposals: decide(
          next.proposals,
          event.proposalId,
          { state: 'rejected', updatedAt: at },
          { parked: null },
        ),
      };
    case 'proposal.parked': {
      const { type: _type, proposalId, ...parked } = event;
      return {
        ...next,
        proposals: decide(
          next.proposals,
          proposalId,
          { state: 'parked', updatedAt: at },
          { parked },
        ),
      };
    }
    case 'proposal.unparked':
      return {
        ...next,
        proposals: decide(
          next.proposals,
          event.proposalId,
          { state: 'pending', proposedBody: event.proposedBody, updatedAt: at },
          { parked: null },
        ),
      };
    case 'promotion.carried_out': {
      // The card keeps how it was carried out (P2-12), as the server's row does.
      const card = next.proposals[event.proposalId];
      return card
        ? {
            ...next,
            proposals: patch(next.proposals, event.proposalId, {
              meta: { ...(card.meta ?? {}), carriedOut: event.outcome },
              updatedAt: at,
            }),
          }
        : next;
    }

    // Status records are a server-owned projection (TECHNOLOGY §4, decision recorded with P0-18):
    // the client receives them in the snapshot and, from P1-05, as status messages, and never
    // folds `agent.*` events itself — two implementations of one projection would drift.
    case 'agent.created':
      // The row itself (P1-05 follow-up): a replaying client keeps `agents` in step with a snapshot.
      return { ...next, agents: { ...next.agents, [event.agent.id]: event.agent } };
    case 'agent.updated':
      return {
        ...next,
        agents: patch(next.agents, event.agentId, { ...event.changes, updatedAt: at }),
      };
    case 'agent.spawned': {
      // The spend's session meter (P8-01) follows the session, as on the server.
      const spent = spendAfter(next, envelope, event.agentId);
      // The server stores a new session ref only (a resume under the same ref changes nothing).
      return event.sessionRef && spent.agents[event.agentId]?.sessionRef !== event.sessionRef
        ? {
            ...spent,
            agents: patch(spent.agents, event.agentId, {
              sessionRef: event.sessionRef,
              updatedAt: at,
            }),
          }
        : spent;
    }
    case 'agent.idle':
    case 'agent.finished':
    case 'agent.failed':
      return spendAfter(next, envelope, event.agentId); // a cost report (P8-01)
    case 'agent.progress':
    case 'agent.tool_call':
    case 'agent.needs_input':
    case 'agent.stalled':
    case 'agent.paused':
    case 'agent.resumed':
    case 'agent.stopped':
    case 'agent.interrupted':
    case 'recovery.needs_attention': // a notification (P25-07), not world state
    case 'agent.processes_stopped': // OS processes are not world state (P4-14)
      return next;
    case 'agent.output':
      return next; // transcript traffic never reaches this stream
    case 'message.sent':
    case 'message.delivered':
      return next; // the inbox is runtime state; a chat view (Phase 2.5) will fold these
    case 'permission.decided':
      return next; // the policy answered without the user: no question row (P2-04)
    case 'permission.rule_added': {
      // "Allow similar" rules (P9-17) live on their project's row; the project's `updatedAt`
      // stays (a rule is not an edit of the project), as on the server.
      const project = next.projects[event.rule.projectId];
      if (!project) return next;
      const rules = [...(project.permissionRules ?? []), event.rule];
      return {
        ...next,
        projects: { ...next.projects, [project.id]: { ...project, permissionRules: rules } },
      };
    }
    case 'permission.rule_removed': {
      const project = next.projects[event.projectId];
      if (!project?.permissionRules) return next;
      const rules = project.permissionRules.filter((r) => r.id !== event.ruleId);
      const { permissionRules: _old, ...rest } = project;
      return {
        ...next,
        projects: {
          ...next.projects,
          [project.id]: rules.length > 0 ? { ...rest, permissionRules: rules } : rest,
        },
      };
    }
    case 'waykeeper_approvals.set': {
      // Waykeeper approvals (P13) live on the project's row; `updatedAt` stays, as on the server.
      const project = next.projects[event.projectId];
      if (!project) return next;
      const { waykeeperApprovals: _old, waykeeperAuto: _auto, ...rest } = project;
      return {
        ...next,
        projects: {
          ...next.projects,
          [project.id]: event.on
            ? { ...rest, waykeeperApprovals: true, ...(event.auto ? { waykeeperAuto: true } : {}) }
            : rest,
        },
      };
    }
    case 'standing_approval.added': {
      const project = next.projects[event.approval.projectId];
      if (!project) return next;
      const approvals = [...(project.standingApprovals ?? []), event.approval];
      return {
        ...next,
        projects: { ...next.projects, [project.id]: { ...project, standingApprovals: approvals } },
      };
    }
    case 'standing_approval.removed': {
      const project = next.projects[event.projectId];
      if (!project?.standingApprovals) return next;
      const approvals = project.standingApprovals.filter((a) => a.id !== event.approvalId);
      const { standingApprovals: _old, ...rest } = project;
      return {
        ...next,
        projects: {
          ...next.projects,
          [project.id]: approvals.length > 0 ? { ...rest, standingApprovals: approvals } : rest,
        },
      };
    }
    case 'approval_mark.added': {
      if (event.mark.projectId === undefined) {
        const standalone = standaloneOf(next);
        return {
          ...next,
          standalone: { ...standalone, approvalMarks: [...standalone.approvalMarks, event.mark] },
        };
      }
      const project = next.projects[event.mark.projectId];
      if (!project) return next;
      const marks = [...(project.approvalMarks ?? []), event.mark];
      return {
        ...next,
        projects: { ...next.projects, [project.id]: { ...project, approvalMarks: marks } },
      };
    }
    case 'approval_mark.removed': {
      if (event.projectId === undefined) {
        const standalone = standaloneOf(next);
        return {
          ...next,
          standalone: {
            ...standalone,
            approvalMarks: standalone.approvalMarks.filter((m) => m.id !== event.markId),
          },
        };
      }
      const project = next.projects[event.projectId];
      if (!project?.approvalMarks) return next;
      const marks = project.approvalMarks.filter((m) => m.id !== event.markId);
      const { approvalMarks: _old, ...rest } = project;
      return {
        ...next,
        projects: {
          ...next.projects,
          [project.id]: marks.length > 0 ? { ...rest, approvalMarks: marks } : rest,
        },
      };
    }
    case 'send_grant.added': {
      if (event.grant.projectId === undefined) {
        const standalone = standaloneOf(next);
        return {
          ...next,
          standalone: { ...standalone, sendGrants: [...standalone.sendGrants, event.grant] },
        };
      }
      const project = next.projects[event.grant.projectId];
      if (!project) return next;
      const grants = [...(project.sendGrants ?? []), event.grant];
      return {
        ...next,
        projects: { ...next.projects, [project.id]: { ...project, sendGrants: grants } },
      };
    }
    case 'send_grant.removed': {
      if (event.projectId === undefined) {
        const standalone = standaloneOf(next);
        return {
          ...next,
          standalone: {
            ...standalone,
            sendGrants: standalone.sendGrants.filter((g) => g.id !== event.grantId),
          },
        };
      }
      const project = next.projects[event.projectId];
      if (!project?.sendGrants) return next;
      const grants = project.sendGrants.filter((g) => g.id !== event.grantId);
      const { sendGrants: _old, ...rest } = project;
      return {
        ...next,
        projects: {
          ...next.projects,
          [project.id]: grants.length > 0 ? { ...rest, sendGrants: grants } : rest,
        },
      };
    }
    case 'send_grant.paused':
    case 'send_grant.unpaused': {
      const pausedBy = event.type === 'send_grant.paused' ? event.questionId : undefined;
      const pause = (g: SendGrant): SendGrant => {
        if (g.id !== event.grantId) return g;
        const { pausedBy: _old, ...rest } = g;
        return pausedBy !== undefined ? { ...rest, pausedBy } : rest;
      };
      if (event.projectId === undefined) {
        const standalone = standaloneOf(next);
        return {
          ...next,
          standalone: { ...standalone, sendGrants: standalone.sendGrants.map(pause) },
        };
      }
      const project = next.projects[event.projectId];
      if (!project?.sendGrants) return next;
      return {
        ...next,
        projects: {
          ...next.projects,
          [project.id]: { ...project, sendGrants: project.sendGrants.map(pause) },
        },
      };
    }
    case 'approval.recorded': {
      if (event.projectId === undefined) {
        const standalone = standaloneOf(next);
        return {
          ...next,
          standalone: {
            ...standalone,
            recordedApprovals: [...standalone.recordedApprovals, event.approval].slice(
              -MAX_RECORDED_APPROVALS,
            ),
          },
        };
      }
      const project = next.projects[event.projectId];
      if (!project) return next;
      const recorded = [...(project.recordedApprovals ?? []), event.approval].slice(
        -MAX_RECORDED_APPROVALS,
      );
      return {
        ...next,
        projects: { ...next.projects, [project.id]: { ...project, recordedApprovals: recorded } },
      };
    }

    case 'control.cancel':
      // A cancelled project turns `failed` like a failed Waykeeper's does, but only a cancel ends
      // its recorded approvals (`cascade.ts` calls `endStandingApprovals(…, 'cancelled')`).
      return event.target.kind === 'project'
        ? { ...next, projects: withoutRecorded(next.projects, event.target.id) }
        : next;
    case 'control.stop':
    case 'control.pause':
    case 'control.resume':
    case 'control.edit':
    case 'control.close':
    case 'control.archive':
    case 'control.pin':
    case 'control.reopen':
      return next; // panel actions are recorded for supervisors; their effects arrive as domain events
    case 'budget.set': // the row's `budgetUsd` arrives as project.updated / task.updated
    case 'budget.warning': // notices (P8-01): the spend and the budget are already folded
    case 'budget.exceeded':
    case 'budget.spawn_refused':
      return next;

    // Deliverables (P9-01; TECHNOLOGY §9.1): the row's own changes stamp `updatedAt` and carry
    // the new `version`; `run.*` only fold `lastRun`, which changes neither.
    case 'deliverable.added': {
      const deliverables = next.deliverables ?? {};
      return {
        ...next,
        deliverables: { ...deliverables, [event.deliverable.id]: event.deliverable },
      };
    }
    case 'deliverable.updated':
      return {
        ...next,
        deliverables: patch(next.deliverables ?? {}, event.deliverableId, {
          ...event.changes,
          version: event.version,
          updatedAt: at,
        }),
      };
    case 'deliverable.removed':
      return {
        ...next,
        deliverables: patch(next.deliverables ?? {}, event.deliverableId, {
          removedAt: at,
          removedBy: event.by,
          removedReason: event.reason ?? null,
          version: event.version,
          updatedAt: at,
        }),
      };
    case 'deliverable.restored':
      return {
        ...next,
        deliverables: patch(next.deliverables ?? {}, event.deliverableId, {
          removedAt: null,
          removedBy: null,
          removedReason: null,
          version: event.version,
          updatedAt: at,
        }),
      };
    case 'deliverable.opened':
      return next; // the audit of decision 127: nothing in the row changes
    case 'run.started': {
      const { run } = event;
      const lastRun: RunSummary = {
        runId: run.id,
        state: run.state,
        startedAt: run.startedAt,
        ports: run.ports,
      };
      return {
        ...next,
        deliverables: patch(next.deliverables ?? {}, run.deliverableId, { lastRun }),
      };
    }
    case 'run.ports':
      return withLastRun(next, event.deliverableId, event.runId, (r) => ({
        ...r,
        ports: event.ports,
      }));
    case 'run.ended':
      return withLastRun(next, event.deliverableId, event.runId, (r) => ({
        ...r,
        state: 'ended',
        endedAt: at,
        outcome: event.outcome,
        ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
        ...(event.signal !== undefined ? { signal: event.signal } : {}),
        ...(event.reason !== undefined ? { reason: event.reason } : {}),
      }));

    // Areas and jobs (P10-01). A world built before them (a fixture, a replay base) may lack the
    // records. A run's effect on its job arrives as `job.updated` in the same command.
    case 'area.created':
      return { ...next, areas: { ...(next.areas ?? {}), [event.area.id]: event.area } };
    case 'area.updated':
      return {
        ...next,
        areas: patch(next.areas ?? {}, event.areaId, { ...event.changes, updatedAt: at }),
      };
    case 'job.created':
      return { ...next, jobs: { ...(next.jobs ?? {}), [event.job.id]: event.job } };
    case 'job.updated':
      return {
        ...next,
        jobs: patch(next.jobs ?? {}, event.jobId, { ...event.changes, updatedAt: at }),
      };
    case 'job_run.started':
    case 'job_run.ended':
      return next; // run history is REST (`GET /api/jobs/:id/runs`)

    // Dashboard panels (P15-01). A world built before them may lack the record.
    case 'panel.created':
      return { ...next, panels: { ...(next.panels ?? {}), [event.panel.id]: event.panel } };
    case 'panel.updated':
      return {
        ...next,
        panels: patch(next.panels ?? {}, event.panelId, { ...event.changes, updatedAt: at }),
      };
    case 'panel.removed': {
      const { [event.panelId]: _removed, ...rest } = next.panels ?? {};
      return { ...next, panels: rest };
    }
    case 'panels.arranged': {
      const panels = { ...(next.panels ?? {}) };
      for (const { panelId, layout } of event.layouts) {
        const panel = panels[panelId];
        if (panel && panel.projectId === event.projectId) {
          panels[panelId] = { ...panel, layout, updatedAt: at };
        }
      }
      return { ...next, panels };
    }
    case 'job.values_cleared':
      return next; // the run data is on the server; the command deletes it
    case 'history.cleared':
      return next; // the rows are gone already; the client takes a fresh snapshot (P8-34)
  }
}

/**
 * Applies `change` to the deliverable's `lastRun` when it is the run `runId` (an event about an
 * older run — one that ended after a newer one started — leaves the summary alone).
 */
function withLastRun(
  state: WorldState,
  deliverableId: Id,
  runId: Id,
  change: (run: RunSummary) => RunSummary,
): WorldState {
  const deliverable = state.deliverables?.[deliverableId];
  if (deliverable?.lastRun?.runId !== runId) return state;
  return {
    ...state,
    deliverables: {
      ...state.deliverables,
      [deliverableId]: { ...deliverable, lastRun: change(deliverable.lastRun) },
    },
  };
}

/**
 * The system summary counts (P2-15) of a folded world: the same pure function the server uses,
 * over the same rows, so the badge never disagrees with the server's view.
 */
export function summaryOf(
  world: Pick<WorldState, 'questions' | 'tasks' | 'projects'>,
): SystemSummary {
  return summarize({
    questions: Object.values(world.questions),
    tasks: Object.values(world.tasks),
    projects: Object.values(world.projects),
  });
}

/**
 * The projects with `recordedApprovals` and `waykeeperAuto` dropped from one (absent project, or
 * neither present: unchanged).
 */
function withoutRecorded(projects: Record<Id, Project>, id: Id): Record<Id, Project> {
  const project = projects[id];
  if (!project?.recordedApprovals && !project?.waykeeperAuto) return projects;
  const { recordedApprovals: _old, waykeeperAuto: _auto, ...rest } = project;
  return { ...projects, [id]: rest };
}

/** Standalone approvals of `world`; a world built before them may lack the record. */
function standaloneOf(world: WorldState): StandaloneApprovals {
  return world.standalone ?? emptyStandaloneApprovals();
}

/** A project's dashboard panels, in the order Cosmin arranged them. */
export function panelsOf(world: Pick<WorldState, 'panels'>, projectId: Id): Panel[] {
  return Object.values(world.panels ?? {})
    .filter((p) => p.projectId === projectId)
    .sort((a, b) => a.layout.order - b.layout.order || a.createdAt.localeCompare(b.createdAt));
}
