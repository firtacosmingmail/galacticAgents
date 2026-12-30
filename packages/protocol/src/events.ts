import { z } from 'zod';
import { Id, Timestamp } from './primitives.js';
import { SetAnswer } from './question-set.js';
import { Provider } from './providers.js';
import {
  ApprovalMark,
  CommandPart,
  RecordedApproval,
  AllowedBy,
  SendGrant,
  StandingApproval,
} from './waykeeper-approvals.js';
import { ReplyQuote } from './reply.js';
import {
  AgentRole,
  AgentRuntime,
  PermissionAction,
  QuestionKind,
  RequestOrigin,
  WorkState,
} from './enums.js';
import {
  Actor,
  Agent,
  Body,
  BudgetTarget,
  BudgetUsd,
  Cost,
  Host,
  PermissionPolicy,
  PermissionRule,
  Progress,
  Project,
  PromotionOutcome,
  Proposal,
  ProposalParking,
  ProposedBody,
  Question,
  QuestionContext,
  Task,
  ToolCall,
  TrustLevel,
} from './domain.js';
import {
  Deliverable,
  DeliverableChanges,
  DeliverableRun,
  OpenAction,
  Port,
  RunOutcome,
} from './deliverables.js';
import { Panel, PanelChanges, PanelLayout } from './dashboard.js';
import { Area, FollowUp, Job, JobRun, JobRunOutcome, PublishContext } from './long-term.js';
import { HistoryClearCounts } from './history-clear.js';

// ---------------------------------------------------------------------------
// agent.* — emitted by adapters, normalised (TECHNOLOGY §3.4)
// ---------------------------------------------------------------------------

const agentBase = { agentId: Id };

/**
 * The agent row exists (TECHNOLOGY §6.2: every mutation is fully described by its events, so a
 * replaying client can build the same `agents` table as a snapshotting one). Emitted by the
 * command that creates the row, before `agent.spawned`.
 */
export const AgentCreated = z.object({ type: z.literal('agent.created'), agent: Agent });

/**
 * The agent row's placement changed (P2-01): a new supervisor (an orphaned Steward re-parented),
 * a new body (a promoted task's satellite flies), a task or project handed over; or its `meta`
 * (P12-06: a precedent added to a flagged Steward's `meta.launch`, the whole new `meta`).
 * Emitted by the domain command, never by an adapter.
 */
export const AgentUpdated = z.object({
  type: z.literal('agent.updated'),
  agentId: Id,
  changes: Agent.pick({
    supervisorId: true,
    bodyId: true,
    taskId: true,
    projectId: true,
    meta: true,
  })
    .partial()
    .refine((c) => Object.keys(c).length > 0, { message: 'an update changes something' }),
});

export const AgentSpawned = z.object({
  type: z.literal('agent.spawned'),
  ...agentBase,
  role: AgentRole,
  runtime: AgentRuntime,
  sessionRef: z.string().optional(),
  bodyId: Id,
  supervisorId: Id.optional(),
  taskId: Id.optional(),
  projectId: Id.optional(),
  /**
   * A reopened brain's first prompt folded the log up to this seq (P2-16): once that session's
   * first turn ends (`agent.idle`), a later requeue cuts here.
   */
  foldedUpTo: z.number().int().nonnegative().optional(),
});

/**
 * Transcript traffic. Routed to `transcript_chunks`, never persisted in `events` (TECHNOLOGY §6.2).
 * `terminal` (P8-08) is a PTY agent's raw terminal output, escape sequences included, for the
 * terminal view; the same output also arrives as `text` with the escapes stripped.
 */
export const AgentOutput = z.object({
  type: z.literal('agent.output'),
  ...agentBase,
  kind: z.enum(['text', 'tool', 'thinking', 'terminal']),
  text: z.string(),
});

export const AgentToolCall = z.object({
  type: z.literal('agent.tool_call'),
  ...agentBase,
  toolName: z.string(),
  toolUseId: z.string().optional(),
  input: z.unknown().optional(),
});

/**
 * The agent is blocked on a question. A permission question carries the tool call and the
 * policy action it maps to, so the policy engine (P1-10) can decide without asking the LLM.
 */
export const AgentNeedsInput = z.object({
  type: z.literal('agent.needs_input'),
  ...agentBase,
  questionId: Id,
  kind: QuestionKind,
  question: QuestionContext,
});

export const AgentProgress = z.object({
  type: z.literal('agent.progress'),
  ...agentBase,
  summary: z.string(),
  progress: Progress.optional(),
});

/**
 * A turn ended and the agent waits for its next message. `cost` is the session's running total
 * (cumulative per session, the `AgentAdapter` contract): a runtime that meters per turn sums its
 * turns in the adapter.
 */
export const AgentIdle = z.object({
  type: z.literal('agent.idle'),
  ...agentBase,
  cost: Cost.optional(),
});
export const AgentStalled = z.object({
  type: z.literal('agent.stalled'),
  ...agentBase,
  silentForMs: z.number().int().nonnegative(),
});
export const AgentPaused = z.object({ type: z.literal('agent.paused'), ...agentBase, by: Actor });
export const AgentResumed = z.object({ type: z.literal('agent.resumed'), ...agentBase, by: Actor });

export const AgentFinished = z.object({
  type: z.literal('agent.finished'),
  ...agentBase,
  result: z.string().optional(),
  cost: Cost.optional(),
});

export const AgentFailed = z.object({
  type: z.literal('agent.failed'),
  ...agentBase,
  error: z.string(),
  reason: z.enum(['cap', 'crash', 'runtime', 'limit', 'unknown']),
  /** For `reason: 'limit'`: when the subscription's limit resets (P11-02). */
  resetsAt: z.string().datetime().optional(),
  cost: Cost.optional(),
});

export const AgentStopped = z.object({ type: z.literal('agent.stopped'), ...agentBase, by: Actor });

/**
 * The server lost the session without the agent ending (a graceful shutdown, a crash of the
 * server itself found at the next start). Emitted by the runtime, never by an adapter; the
 * resume path (SPEC decision 8) respawns the agent from its `sessionRef` where the runtime can.
 */
export const AgentInterrupted = z.object({
  type: z.literal('agent.interrupted'),
  ...agentBase,
  reason: z.string(),
  /** Ids of `message.sent` messages still queued at the interruption (known on a clean shutdown). */
  pending: z.array(Id).optional(),
});

/**
 * Startup recovery left this agent interrupted (P25-01; SPEC §4.5, decision 46): it was not
 * resumed (one Harmonizer at a time), its resume failed, or a resumed session was lost before its
 * first turn and no fresh session could replace it. The work waits for the user's "Resume
 * session"; this is what the "work interrupted by a restart" notification keys on — never on
 * `agent.interrupted` itself, which every graceful shutdown and session reset logs too. Logged at
 * most once per interruption (until the agent is spawned again). Emitted by the runtime only.
 */
export const RecoveryNeedsAttention = z.object({
  type: z.literal('recovery.needs_attention'),
  agentId: Id,
  reason: z.string(),
});

/**
 * The server stopped processes attributed to a Steward (P4-14; SPEC decision 76): leftovers its
 * supervisor (a Waykeeper, or the Harmonizer for an asteroid task) or the user stopped, or the
 * server's safety-net sweep when the Steward ended (`sweep: 'agent_ended'`) or its task closed
 * (`sweep: 'task_closed'`). `commands` are the processes' command lines, clipped and redacted, in
 * the order of `pids`; `forced` the pids that needed SIGKILL after SIGTERM. Logged only when
 * something was stopped. Emitted by the server, never by an adapter.
 */
export const AgentProcessesStopped = z.object({
  type: z.literal('agent.processes_stopped'),
  agentId: Id,
  pids: z.array(z.number().int().positive()).min(1),
  commands: z.array(z.string()),
  forced: z.array(z.number().int().positive()).optional(),
  by: Actor,
  sweep: z.enum(['agent_ended', 'task_closed']).optional(),
});

/** Everything an adapter (or the runtime, for `agent.spawned`) may emit about a running agent. */
export const AgentEvent = z.discriminatedUnion('type', [
  AgentSpawned,
  AgentOutput,
  AgentToolCall,
  AgentNeedsInput,
  AgentProgress,
  AgentIdle,
  AgentStalled,
  AgentPaused,
  AgentResumed,
  AgentFinished,
  AgentFailed,
  AgentStopped,
  AgentInterrupted,
]);
export type AgentEvent = z.infer<typeof AgentEvent>;

// ---------------------------------------------------------------------------
// message.* — what the user, a supervisor or the system sends to an agent (P1-22)
// ---------------------------------------------------------------------------

/**
 * A message queued for an agent by the runtime's inbox: the user's chat line to a brain, a
 * supervisor's instruction to a Steward, a system notice. Logged so a restart can re-deliver
 * what was still queued (P1-14) and so a brain's mailbox (Phase 2) is fed from the log like
 * everything else. Delivery is not a separate event: the next `agent.*` events of the agent
 * are its trace.
 */
export const MessageSent = z.object({
  type: z.literal('message.sent'),
  messageId: Id,
  agentId: Id,
  sender: Actor,
  text: z.string(),
  /** Asked to cancel the current turn and go first. */
  interrupt: z.boolean(),
  /**
   * Where a user's message came from (P2-21): what a brain passes to the policy-writing commands
   * it calls for this message. Absent for agents' and system messages, and unknown counts as
   * remote.
   */
  origin: RequestOrigin.optional(),
  /**
   * A brain's turn prompt (P25-03): the runner's digest of what happened since its last turn,
   * sent by the system. Logged like any message, but not a line of the conversation (decision
   * 54): the panel's chat and `GET /api/agents/:id/conversation` leave it out.
   */
  turn: z.literal(true).optional(),
  /**
   * The user's message replies to a line of the chat (P8-17, SPEC decision 139): the quote the
   * server resolved from the log when it was sent. No sub-thread; the brain's turn prompt carries
   * the quote. `answered`: the reply answered that open clarification (logged after its
   * `question.answered`).
   */
  replyTo: ReplyQuote.optional(),
  /**
   * The finding question whose "Implement it" answer this system message carries to the
   * project's Waykeeper (P10-05, SPEC decision 144): the one system message that wakes a brain.
   */
  fromFinding: Id.optional(),
  /**
   * The panel this system message is about (P15-05): the unchanged-panel nudge to the project's
   * Waykeeper. Like `fromFinding`, it wakes the brain.
   */
  fromPanel: Id.optional(),
});

/**
 * The adapter accepted a queued message (P1-33): the agent has it in its session. What a restart
 * redelivers is exactly the `message.sent` messages without a `message.delivered`.
 */
export const MessageDelivered = z.object({
  type: z.literal('message.delivered'),
  messageId: Id,
  agentId: Id,
});

// ---------------------------------------------------------------------------
// question.* (SPEC §2.6, TECHNOLOGY §5.3)
// ---------------------------------------------------------------------------

export const QuestionOpened = z.object({ type: z.literal('question.opened'), question: Question });
export const QuestionEscalated = z.object({
  type: z.literal('question.escalated'),
  questionId: Id,
  from: Actor,
  to: Actor,
  version: z.number().int().nonnegative(),
});
export const QuestionAnswered = z.object({
  type: z.literal('question.answered'),
  questionId: Id,
  answer: z.string(),
  answeredBy: Actor,
  version: z.number().int().nonnegative(),
  /**
   * Every agent that held the question, past and present, oldest first (P2-03): their mailboxes
   * learn it was answered and stop waiting. Absent when no agent ever held it.
   */
  holders: z.array(Id).optional(),
  /**
   * The answerer's idempotency key (P7-05): a client generates one per answer it composes and
   * resends it on a retry, so an answer whose acknowledgement was lost is not refused as stale.
   * Folded into the row as `meta.answerId`. Absent for answers without one.
   */
  answerId: z.string().min(1).max(100).optional(),
  /**
   * The user answered by replying to the question in this brain's chat (P8-17): that brain learns
   * it from the reply's own `message.sent` line, so the answer does not wake it a second time.
   */
  repliedIn: Id.optional(),
  /** The structured answer of a question-set row (P8-19); folded into `meta.answerDetail`. */
  detail: SetAnswer.optional(),
  /**
   * A publish approved with edited text (P11-06): the request as approved — the edited text and
   * its recomputed fingerprint — folded into the row as `context.publish`.
   */
  publish: PublishContext.optional(),
});
/**
 * The user saved or cleared an unsent draft answer on an open question-set row (P8-19). Folded
 * into `meta.draft` (`null` clears it); wakes no one and does not bump `version`.
 */
export const QuestionDrafted = z.object({
  type: z.literal('question.drafted'),
  questionId: Id,
  draft: SetAnswer.nullable(),
  by: Actor,
});
/**
 * A launch approval was taken to start its Steward (P12-07): folded into the question row as
 * `meta.launchUsed`, so a replay of the log keeps the approval single-use. Wakes no one and does
 * not bump `version`.
 */
export const LaunchApprovalTaken = z.object({
  type: z.literal('question.launch_used'),
  questionId: Id,
  taskId: Id,
  agentId: Id,
});
/**
 * The question can no longer be answered (P1-34): its agent ended or was interrupted, or an
 * interrupt withdrew it (the agent went idle without an answer). A resumed agent re-asks under a
 * new id.
 *
 * A **dismissal** (P9-14, SPEC decision 135) carries `by`: the user dismissed it (`by: user`,
 * reason "dismissed by the user") or the system withdrew a clarification the user's own message
 * to its agent superseded (`by: system`, reason "superseded by the user's message"). The asking
 * agent is told and carries on; a dismissed permission request was denied. Folded into the row
 * as `meta.cancelledBy` / `meta.cancelReason`. Absent on every other cancellation.
 */
export const QuestionCancelled = z.object({
  type: z.literal('question.cancelled'),
  questionId: Id,
  agentId: Id,
  reason: z.string(),
  version: z.number().int().nonnegative(),
  /** Every agent that held the question, past and present (as on `question.answered`). */
  holders: z.array(Id).optional(),
  /** Who dismissed it (P9-14); absent for a cancellation that is not a dismissal. */
  by: Actor.optional(),
  /** Where the user's dismissal came from (P9-14; decision 90): the phone may dismiss. */
  origin: RequestOrigin.optional(),
  /**
   * A dismissal that did not unblock the agent (P9-14): its runtime could not be told (a
   * terminal's prompt is still up), so it keeps waiting until someone types into it.
   */
  stillWaiting: z.literal(true).optional(),
});
/** Holder changed without an escalation, e.g. the holder died (orphaned question). */
export const QuestionReassigned = z.object({
  type: z.literal('question.reassigned'),
  questionId: Id,
  from: Actor,
  to: Actor,
  reason: z.string(),
  version: z.number().int().nonnegative(),
});

// ---------------------------------------------------------------------------
// permission.* (SPEC §3.6, decision 7; P2-04)
// ---------------------------------------------------------------------------

/**
 * The project's policy table decided a tool call without the user (P2-04): `allow` answered a
 * permission request at once, `deny` refused it (or the gate refused the call before any request
 * existed). `questionId` is the adapter's request the decision answered; absent when the gate
 * refused the call outright. No question row is ever opened for it. `decidedBy` is the system for
 * the table's decisions; the P12 scope watch records a launch-flag allow as the Steward's
 * supervisor. Since P13 (SPEC decision 154) the Waykeeper's request judge may approve on the user's
 * behalf: that decision is recorded with `decidedBy` = the project's Waykeeper and
 * `waykeeperApproval: true`, with `standingApprovalId` or `quote` saying what it rested on; the
 * judge never decides a permission the table denies.
 */
export const PermissionDecided = z.object({
  type: z.literal('permission.decided'),
  agentId: Id,
  questionId: Id.optional(),
  toolCall: ToolCall,
  decision: z.enum(['allow', 'deny']),
  /** The category that produced the decision, when one was recognised. */
  action: PermissionAction.optional(),
  /** Why, for a denial (the policy line, a check failure). */
  reason: z.string().optional(),
  decidedBy: Actor,
  /** The project's "Allow similar" rule that allowed it (P9-17, decision 138): "allowed by rule". */
  ruleId: Id.optional(),
  /** P14: every rule that together covered it; `ruleId` is then `ruleIds[0]`. */
  ruleIds: z.array(Id).min(1).optional(),
  /** The project's standing approval that approved it (P13, decision 154). */
  standingApprovalId: Id.optional(),
  /** The user's words the Waykeeper's judge leaned on to approve it (P13, decision 154). */
  quote: z.string().optional(),
  /**
   * The Waykeeper's request judge approved it (P13, decision 154): only such a decision is
   * "Approved by <Waykeeper>" and counted among the Waykeeper's approvals. The P12 scope watch's
   * launch-flag allows, also decided by an agent, never carry it.
   */
  waykeeperApproval: z.literal(true).optional(),
  /** The parts of the request, for the approvals log and for making marks (P13-13). */
  parts: z.array(CommandPart).optional(),
  /** The Steward's working directory when it asked (P13-13). */
  cwd: z.string().optional(),
  /** The send grant that allowed it (Auto, design 2026-11-18). */
  grantId: Id.optional(),
  /** What allowed it, for the approvals log label. */
  allowedBy: AllowedBy.optional(),
});

/**
 * The user made an "Allow similar" rule for a project from a permission card (P9-17, decision
 * 138): appended to `Project.permissionRules`, in the command that answered the card "allow".
 */
export const PermissionRuleAdded = z.object({
  type: z.literal('permission.rule_added'),
  rule: PermissionRule,
});

/**
 * A rule is gone (P9-17): removed by the user from the project's permission settings, or by the
 * system when the project was closed, cancelled or archived. Dropped from `Project.permissionRules`.
 */
export const PermissionRuleRemoved = z.object({
  type: z.literal('permission.rule_removed'),
  projectId: Id,
  ruleId: Id,
  by: Actor,
  reason: z.string(),
});

/** The user turned Waykeeper approvals on or off for a project (P13, decision 154). */
export const WaykeeperApprovalsSet = z.object({
  type: z.literal('waykeeper_approvals.set'),
  projectId: Id,
  on: z.boolean(),
  /** Auto mode (P13-13); absent = false. */
  auto: z.boolean().optional(),
  by: Actor,
});

/** A standing approval was added to a project (P13); appended to `Project.standingApprovals`. */
export const StandingApprovalAdded = z.object({
  type: z.literal('standing_approval.added'),
  approval: StandingApproval,
});

/**
 * A standing approval is gone (P13): removed by the user, or by the system when the project was
 * closed, cancelled or archived. Dropped from `Project.standingApprovals`.
 */
export const StandingApprovalRemoved = z.object({
  type: z.literal('standing_approval.removed'),
  projectId: Id,
  approvalId: Id,
  by: Actor,
  reason: z.string(),
});

/** An approval mark was added to a project (P13-13); appended to `Project.approvalMarks`. */
export const ApprovalMarkAdded = z.object({
  type: z.literal('approval_mark.added'),
  mark: ApprovalMark,
});

/**
 * An approval mark is gone (P13-13): removed by the user, or by the system when the project was
 * closed, cancelled or archived. Dropped from `Project.approvalMarks`.
 */
export const ApprovalMarkRemoved = z.object({
  type: z.literal('approval_mark.removed'),
  /** Absent: a standalone mark. */
  projectId: Id.optional(),
  markId: Id,
  by: Actor,
  reason: z.string(),
});

/** A send grant was made (Auto, design 2026-11-18); appended to the project's, or standalone's, grants. */
export const SendGrantAdded = z.object({
  type: z.literal('send_grant.added'),
  grant: SendGrant,
});

/** A send grant is gone: removed by the user, expired, or ended with its project. */
export const SendGrantRemoved = z.object({
  type: z.literal('send_grant.removed'),
  grantId: Id,
  /** Absent: a standalone grant. */
  projectId: Id.optional(),
  by: Actor,
  reason: z.string(),
});

/**
 * A send grant was paused by a grant-conflict question (P13-34, SPEC decision 166): it covers
 * nothing until the question is resolved or closes without an answer. Sets `SendGrant.pausedBy`.
 */
export const SendGrantPaused = z.object({
  type: z.literal('send_grant.paused'),
  grantId: Id,
  /** Absent: a standalone grant. */
  projectId: Id.optional(),
  questionId: Id,
});

/**
 * A paused send grant counts again (P13-34): Cosmin kept it, or its question closed without an
 * answer. Clears `SendGrant.pausedBy`.
 */
export const SendGrantUnpaused = z.object({
  type: z.literal('send_grant.unpaused'),
  grantId: Id,
  /** Absent: a standalone grant. */
  projectId: Id.optional(),
  questionId: Id,
  reason: z.string(),
});

/**
 * The Waykeeper's approval was recorded on the project (P13), or on standalone work's approvals
 * when `projectId` is absent (P13-27); keeps the newest 100.
 */
export const ApprovalRecorded = z.object({
  type: z.literal('approval.recorded'),
  projectId: Id.optional(),
  approval: RecordedApproval,
});

// ---------------------------------------------------------------------------
// proposal.* (SPEC §3.3, decision 16)
// ---------------------------------------------------------------------------

export const ProposalCreated = z.object({
  type: z.literal('proposal.created'),
  proposal: Proposal,
});
export const ProposalApproved = z.object({ type: z.literal('proposal.approved'), proposalId: Id });
export const ProposalEdited = z.object({
  type: z.literal('proposal.edited'),
  proposalId: Id,
  changes: Proposal.pick({ kind: true, proposedBody: true, workspace: true })
    .extend({
      /** The user's consent to `git init` an existing non-git workspace (decision 27): `meta.initGit`. */
      initGit: z.boolean().optional(),
      /** The trust level the user chose for the project (decision 49): `meta.trust`. */
      trust: TrustLevel.optional(),
      /** The budget the user gave the work (P8-01): `meta.budgetUsd`; `null` drops it. */
      budgetUsd: BudgetUsd.nullable().optional(),
    })
    .partial(),
});
export const ProposalRejected = z.object({
  type: z.literal('proposal.rejected'),
  proposalId: Id,
  reason: z.string().optional(),
});
/**
 * Parked (decision 16). A card the server parked for lack of room also carries what the card
 * shows (`ProposalParking`: the body kind it waits for, the occupied bodies, the offers); the
 * parking is kept in `meta.parked` until the next decision.
 */
export const ProposalParked = z.object({
  type: z.literal('proposal.parked'),
  proposalId: Id,
  reason: z.string(),
  waitingFor: ProposalParking.shape.waitingFor,
  occupied: ProposalParking.shape.occupied,
  offers: ProposalParking.shape.offers,
});
/**
 * A card parked for lack of room is pending again (P2-09): a body of its kind freed. It now
 * proposes `proposedBody` (the catalogue's choice) and loses `meta.parked`; the user decides it.
 */
export const ProposalUnparked = z.object({
  type: z.literal('proposal.unparked'),
  proposalId: Id,
  proposedBody: ProposedBody,
  reason: z.string(),
});

/**
 * An approved promotion card was carried out by the server (P2-12; SPEC §3.4): the work moved,
 * its Waykeeper runs, its Stewards were handed over — or, with `ok: false`, why not. The card
 * keeps the outcome as `meta.carriedOut`; the brain that owns the card is woken to report it.
 */
export const PromotionCarriedOut = z.object({
  type: z.literal('promotion.carried_out'),
  proposalId: Id,
  outcome: PromotionOutcome,
});

// ---------------------------------------------------------------------------
// body.* (SPEC §3.4, decision 9)
// ---------------------------------------------------------------------------

/** A body that did not exist in the catalogue before: a procedural asteroid, a task's body. */
export const BodyCreated = z.object({ type: z.literal('body.created'), body: Body });
export const BodyAssigned = z.object({ type: z.literal('body.assigned'), bodyId: Id, host: Host });
/**
 * Work moved from one body to another (SPEC §3.4; its satellite flies). `toBodyId` hosts `host`
 * from now on — unless `intoProjectId` is set: a standalone task joined that project and lives on
 * its body, whose host does not change (decision 9). Either way the old body loses its host and
 * shows the "moved to …" marker (`Body.movedTo`, stamped with the event's `at`) until it is freed.
 */
export const BodyMoved = z.object({
  type: z.literal('body.moved'),
  host: Host,
  fromBodyId: Id,
  toBodyId: Id,
  intoProjectId: Id.optional(),
});
/** The body is free again: no host, no "moved to …" marker. */
export const BodyFreed = z.object({ type: z.literal('body.freed'), bodyId: Id });
/**
 * The body is gone from the world for good (P7-07): a demo body made outside the catalogue
 * (`/dev/seed`, `meta.demo`) whose project was archived. Never a catalogue body or an asteroid.
 * The server keeps the row as a tombstone (`meta.retired`, left out of snapshots) so archived work
 * still names it; the client deletes it.
 */
export const BodyRetired = z.object({ type: z.literal('body.retired'), bodyId: Id });

// ---------------------------------------------------------------------------
// project.* and task.*
// ---------------------------------------------------------------------------

export const ProjectCreated = z.object({ type: z.literal('project.created'), project: Project });
/**
 * What `project.updated` / `task.updated` may change (P2-20; TECHNOLOGY §6.2). A key that is
 * absent (or `undefined`) is unchanged; an explicit `null` clears an optional field — detaching a
 * sub-project (`parentProjectId`), dropping the policy, forgetting a merged task's worktree. Only
 * the fields listed here are clearable; the server's commands and the web reducer fold the same
 * changes with `applyChanges`, so replaying the log rebuilds the server's rows.
 */
export const ProjectChanges = Project.omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  state: true,
  // Rules change only by their own events (P9-17), never by a project update.
  permissionRules: true,
  // Nor do Waykeeper approvals (P13): their own events only.
  waykeeperApprovals: true,
  waykeeperAuto: true,
  standingApprovals: true,
  approvalMarks: true,
  sendGrants: true,
  recordedApprovals: true,
})
  .extend({
    repoPath: z.string().nullable(),
    parentProjectId: Id.nullable(),
    permissionPolicy: PermissionPolicy.nullable(),
    budgetUsd: BudgetUsd.nullable(),
    defaultProvider: Provider.nullable(),
  })
  .partial();
export type ProjectChanges = z.infer<typeof ProjectChanges>;

export const TaskChanges = Task.omit({ id: true, createdAt: true, updatedAt: true, state: true })
  .extend({
    worktreePath: z.string().nullable(),
    branch: z.string().nullable(),
    budgetUsd: BudgetUsd.nullable(),
    provider: Provider.nullable(),
    model: z.string().nullable(),
  })
  .partial();
export type TaskChanges = z.infer<typeof TaskChanges>;

/** The fields an explicit `null` clears, per row kind (everything else must not be `null`). */
export const CLEARABLE_PROJECT_FIELDS = [
  'repoPath',
  'parentProjectId',
  'permissionPolicy',
  'budgetUsd',
  'defaultProvider',
] as const;
export const CLEARABLE_TASK_FIELDS = [
  'worktreePath',
  'branch',
  'budgetUsd',
  'provider',
  'model',
] as const;

/**
 * Folds `changes` into `current` (P2-20): `undefined` leaves a field unchanged, `null` removes it,
 * anything else replaces it. Pure; the one patch rule the server and the client share.
 */
export function applyChanges<T extends object>(
  current: T,
  changes: { readonly [key: string]: unknown },
): T {
  const next = { ...current } as Record<string, unknown>;
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete next[key];
    else if (value !== undefined) next[key] = value;
  }
  return next as T;
}

export const ProjectUpdated = z.object({
  type: z.literal('project.updated'),
  projectId: Id,
  changes: ProjectChanges,
});
export const ProjectStateChanged = z.object({
  type: z.literal('project.state_changed'),
  projectId: Id,
  from: WorkState,
  to: WorkState /** Who asked for it; absent for a derived change (P2-15). */,
  by: Actor.optional(),
});

export const TaskCreated = z.object({ type: z.literal('task.created'), task: Task });
export const TaskUpdated = z.object({
  type: z.literal('task.updated'),
  taskId: Id,
  changes: TaskChanges,
});
export const TaskStateChanged = z.object({
  type: z.literal('task.state_changed'),
  taskId: Id,
  from: WorkState,
  to: WorkState /** Who asked for it; absent for a derived change (P2-15). */,
  by: Actor.optional(),
});

// ---------------------------------------------------------------------------
// control.* — panel actions recorded as events so supervisors adjust (decision 11b)
// ---------------------------------------------------------------------------

export const ControlTarget = z.object({ kind: z.enum(['agent', 'task', 'project']), id: Id });
export type ControlTarget = z.infer<typeof ControlTarget>;

const controlBase = { target: ControlTarget, by: Actor };

export const ControlStop = z.object({ type: z.literal('control.stop'), ...controlBase });
export const ControlCancel = z.object({ type: z.literal('control.cancel'), ...controlBase });
export const ControlPause = z.object({ type: z.literal('control.pause'), ...controlBase });
export const ControlResume = z.object({ type: z.literal('control.resume'), ...controlBase });
export const ControlEdit = z.object({
  type: z.literal('control.edit'),
  ...controlBase,
  changes: z.record(z.string(), z.unknown()),
});
export const ControlClose = z.object({ type: z.literal('control.close'), ...controlBase });
export const ControlArchive = z.object({ type: z.literal('control.archive'), ...controlBase });
export const ControlPin = z.object({
  type: z.literal('control.pin'),
  ...controlBase,
  pinned: z.boolean(),
});
export const ControlReopen = z.object({ type: z.literal('control.reopen'), ...controlBase });

// ---------------------------------------------------------------------------
// The union, the envelope
// ---------------------------------------------------------------------------

/**
 * A budget was set, changed or removed (P8-01; SPEC decision 18): logged with the
 * `project.updated` / `task.updated` that changes the row's `budgetUsd`, which is what folds it.
 * `usd` absent: the budget was removed. Re-arms the warning and the exceeded notice.
 */
export const BudgetSet = z.object({
  type: z.literal('budget.set'),
  target: BudgetTarget,
  usd: BudgetUsd.optional(),
  previousUsd: BudgetUsd.optional(),
  by: Actor,
});

/**
 * The reported cost of a budgeted project or task reached the warning threshold (P8-01; the
 * settings' `budgets.warnAtPercent`, default 80 %). Logged once per budget value; the server
 * posts it in the Harmonizer's chat and wakes the Waykeeper that runs the work.
 */
export const BudgetWarning = z.object({
  type: z.literal('budget.warning'),
  target: BudgetTarget,
  spentUsd: z.number().nonnegative(),
  budgetUsd: BudgetUsd,
  warnAtPercent: z.number().positive().max(100),
});

/**
 * The reported cost reached the budget (P8-01). Running agents are not stopped (SPEC
 * decision 98); new spawns for the work are refused until the budget is raised or removed.
 * Logged once per budget value.
 */
export const BudgetExceeded = z.object({
  type: z.literal('budget.exceeded'),
  target: BudgetTarget,
  spentUsd: z.number().nonnegative(),
  budgetUsd: BudgetUsd,
});

/**
 * A spawn was refused because the work is over its budget (P8-01). Logged by the refused
 * `spawnAgent` (no agent row, body or session is written); the caller gets a `conflict` error
 * with the same reason, and the Harmonizer's chat shows it.
 */
export const BudgetSpawnRefused = z.object({
  type: z.literal('budget.spawn_refused'),
  target: BudgetTarget,
  role: AgentRole,
  taskId: Id.optional(),
  projectId: Id.optional(),
  /** The brain that asked for the spawn (absent: the panel or the server). */
  supervisorId: Id.optional(),
  spentUsd: z.number().nonnegative(),
  budgetUsd: BudgetUsd,
  reason: z.string(),
});

// ---------------------------------------------------------------------------
// deliverable.* and run.* (Phase 9; SPEC §4.7, decisions 118–134; TECHNOLOGY §9.1)
// ---------------------------------------------------------------------------

/** A deliverable was added (declared, detected or added by hand): the whole row. */
export const DeliverableAdded = z.object({
  type: z.literal('deliverable.added'),
  deliverable: Deliverable,
});

/**
 * A deliverable's own fields changed: edited, re-pointed or copied by the merge hook, marked
 * missing, an application's confirmed open (`meta.confirmedOpen`), or moved with its task to
 * another project (`changes.projectId`, decision 124). `version` is the row's new version; an
 * absent key is unchanged, `null` clears a clearable field (`CLEARABLE_DELIVERABLE_FIELDS`).
 */
export const DeliverableUpdated = z.object({
  type: z.literal('deliverable.updated'),
  deliverableId: Id,
  changes: DeliverableChanges.refine((c) => Object.keys(c).length > 0, {
    message: 'an update changes something',
  }),
  version: z.number().int().positive(),
});

/** Removed from the lists — never a file (decision 122); the row stays for the history. */
export const DeliverableRemoved = z.object({
  type: z.literal('deliverable.removed'),
  deliverableId: Id,
  by: Actor,
  reason: z.string().min(1).optional(),
  version: z.number().int().positive(),
});

/** A removed deliverable is listed again ("Show removed" → Restore, decision 119). */
export const DeliverableRestored = z.object({
  type: z.literal('deliverable.restored'),
  deliverableId: Id,
  by: Actor,
  version: z.number().int().positive(),
});

/** The audit of an open on the Mac (decision 127): folds to nothing. */
export const DeliverableOpened = z.object({
  type: z.literal('deliverable.opened'),
  deliverableId: Id,
  action: OpenAction,
  by: Actor,
});

/** A command's run started (decision 130), logged after the fork: the run as it starts. */
export const RunStarted = z.object({ type: z.literal('run.started'), run: DeliverableRun });

/** The ports a run listens on changed (from its output and the system, TECHNOLOGY §9.8). */
export const RunPorts = z.object({
  type: z.literal('run.ports'),
  runId: Id,
  deliverableId: Id,
  ports: z.array(Port),
});

/**
 * A run ended: `exited` with its code, `failed` (a signal or a start failure), `stopped` by
 * someone (`by`) or by the server with a `reason` (`RUN_END_REASONS`).
 */
export const RunEnded = z.object({
  type: z.literal('run.ended'),
  runId: Id,
  deliverableId: Id,
  outcome: RunOutcome,
  exitCode: z.number().int().optional(),
  signal: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
  by: Actor.optional(),
});

// ---------------------------------------------------------------------------
// area.*, job.* and job_run.* (Phase 10; SPEC decisions 143, 144)
// ---------------------------------------------------------------------------

/** What `area.updated` may change: its name or its moon. */
export const AreaChanges = Area.pick({ name: true, bodyId: true, meta: true }).partial();
export type AreaChanges = z.infer<typeof AreaChanges>;

/**
 * What `job.updated` may change; an absent key is unchanged, `null` clears a field of
 * `CLEARABLE_JOB_FIELDS`. The defaulted fields are re-declared without their default so that a
 * change never fills in a field it did not carry.
 */
export const JobChanges = Job.omit({
  id: true,
  projectId: true,
  taskId: true,
  createdAt: true,
  updatedAt: true,
})
  .extend({
    provider: Provider,
    followUps: z.array(FollowUp),
    model: z.string().nullable(),
    followUpProvider: Provider.nullable(),
    followUpModel: z.string().nullable(),
    limitQuestionId: Id.nullable(),
    pausedReason: z.string().nullable(),
    failureQuestionId: Id.nullable(),
    nextRunAt: Timestamp.nullable(),
    runningRunId: Id.nullable(),
    publishes: z.boolean(),
  })
  .partial();
export type JobChanges = z.infer<typeof JobChanges>;

/** The job fields an explicit `null` clears. */
export const CLEARABLE_JOB_FIELDS = [
  'pausedReason',
  'failureQuestionId',
  'nextRunAt',
  'runningRunId',
  'model',
  'followUpProvider',
  'followUpModel',
  'limitQuestionId',
] as const;

const changesSomething = { message: 'an update changes something' };

/** An area was made on a moon of its project's planet: the whole row. */
export const AreaCreated = z.object({ type: z.literal('area.created'), area: Area });
export const AreaUpdated = z.object({
  type: z.literal('area.updated'),
  areaId: Id,
  changes: AreaChanges.refine((c) => Object.keys(c).length > 0, changesSomething),
});

/** A job was made (its area and hidden task in the same command): the whole row. */
export const JobCreated = z.object({ type: z.literal('job.created'), job: Job });
/** A job changed: edited, paused, stopped, or its `lastRun` / `runningRunId` / follow-ups moved. */
export const JobUpdated = z.object({
  type: z.literal('job.updated'),
  jobId: Id,
  changes: JobChanges.refine((c) => Object.keys(c).length > 0, changesSomething),
});

/**
 * A job run started: the run as it starts. Folds to nothing (run history is REST); the job's
 * `runningRunId` changes through a `job.updated` in the same command.
 */
export const JobRunStarted = z.object({ type: z.literal('job_run.started'), run: JobRun });
/** A job run ended. Folds to nothing; the job's `lastRun` changes through `job.updated`. */
export const JobRunEnded = z.object({
  type: z.literal('job_run.ended'),
  runId: Id,
  jobId: Id,
  outcome: JobRunOutcome.exclude(['running']),
  endedAt: Timestamp,
  summary: z.string().optional(),
  numbers: z.record(z.string(), z.number()).optional(),
});

// ---------------------------------------------------------------------------
// panel.*, panels.arranged and job.values_cleared (Phase 15; SPEC decision 156)
// ---------------------------------------------------------------------------

/** A panel was added to a project's dashboard: the whole row. */
export const PanelCreated = z.object({ type: z.literal('panel.created'), panel: Panel });
/** A panel changed: edited, re-laid-out, its history cleared, or a removal suggested. */
export const PanelUpdated = z.object({
  type: z.literal('panel.updated'),
  panelId: Id,
  changes: PanelChanges.refine((c) => Object.keys(c).length > 0, changesSomething),
  by: Actor,
});
/** A panel was removed (its row is deleted; the event keeps who and why). */
export const PanelRemoved = z.object({
  type: z.literal('panel.removed'),
  panelId: Id,
  projectId: Id,
  by: Actor,
  reason: z.string(),
});
/** Cosmin arranged the dashboard: every panel's new layout, in one event. */
export const PanelsArranged = z.object({
  type: z.literal('panels.arranged'),
  projectId: Id,
  layouts: z.array(z.object({ panelId: Id, layout: PanelLayout })),
  by: Actor,
});
/**
 * A job's stored values (the `numbers` and `data` of its runs up to `upTo`) were cleared. Folds to
 * nothing in the world; on the server the command deletes the run data in the same transaction.
 */
export const JobValuesCleared = z.object({
  type: z.literal('job.values_cleared'),
  jobId: Id,
  upTo: Timestamp,
  by: Actor,
});

/** Every event that can appear in the `events` log and on the WebSocket stream. */
// ---------------------------------------------------------------------------
// history.cleared (P8-34; SPEC decision 168)
// ---------------------------------------------------------------------------

/**
 * Settings' "Clear history" deleted every finished project and finished standalone task with
 * everything under them, and their events (`domain/history-clear.ts`). Written in the transaction
 * that gives the log a new identity; a connected client is made to reconnect on it and takes a
 * fresh snapshot. Folds to nothing (the rows are already gone).
 */
export const HistoryCleared = z.object({
  type: z.literal('history.cleared'),
  by: Actor,
  removed: HistoryClearCounts,
  /** The backup taken right before (its file name in `backups/`). */
  backup: z.string().optional(),
});

export const Event = z.discriminatedUnion('type', [
  AgentCreated,
  AgentUpdated,
  AgentSpawned,
  AgentOutput,
  AgentToolCall,
  AgentNeedsInput,
  AgentProgress,
  AgentIdle,
  AgentStalled,
  AgentPaused,
  AgentResumed,
  AgentFinished,
  AgentFailed,
  AgentStopped,
  AgentInterrupted,
  RecoveryNeedsAttention,
  AgentProcessesStopped,
  MessageSent,
  MessageDelivered,
  QuestionOpened,
  QuestionEscalated,
  QuestionAnswered,
  QuestionDrafted,
  LaunchApprovalTaken,
  QuestionReassigned,
  QuestionCancelled,
  PermissionDecided,
  PermissionRuleAdded,
  PermissionRuleRemoved,
  WaykeeperApprovalsSet,
  StandingApprovalAdded,
  StandingApprovalRemoved,
  ApprovalMarkAdded,
  ApprovalMarkRemoved,
  SendGrantAdded,
  SendGrantRemoved,
  SendGrantPaused,
  SendGrantUnpaused,
  ApprovalRecorded,
  ProposalCreated,
  ProposalApproved,
  ProposalEdited,
  ProposalRejected,
  ProposalParked,
  ProposalUnparked,
  PromotionCarriedOut,
  BodyCreated,
  BodyAssigned,
  BodyMoved,
  BodyFreed,
  BodyRetired,
  ProjectCreated,
  ProjectUpdated,
  ProjectStateChanged,
  TaskCreated,
  TaskUpdated,
  TaskStateChanged,
  ControlStop,
  ControlCancel,
  ControlPause,
  ControlResume,
  ControlEdit,
  ControlClose,
  ControlArchive,
  ControlPin,
  ControlReopen,
  BudgetSet,
  BudgetWarning,
  BudgetExceeded,
  BudgetSpawnRefused,
  DeliverableAdded,
  DeliverableUpdated,
  DeliverableRemoved,
  DeliverableRestored,
  DeliverableOpened,
  RunStarted,
  RunPorts,
  RunEnded,
  AreaCreated,
  AreaUpdated,
  JobCreated,
  JobUpdated,
  JobRunStarted,
  JobRunEnded,
  PanelCreated,
  PanelUpdated,
  PanelRemoved,
  PanelsArranged,
  JobValuesCleared,
  HistoryCleared,
]);
export type Event = z.infer<typeof Event>;
export type EventType = Event['type'];
export type EventOfType<T extends EventType> = Extract<Event, { type: T }>;

/** All event type names, in union order. Handy for exhaustiveness tests. */
export const EVENT_TYPES = Event.options.map((o) => o.shape.type.value) as readonly EventType[];

/** What the log stores and the stream carries: server-assigned `seq` (= events.rowid) and time. */
export const EventEnvelope = z.object({
  seq: z.number().int().positive(),
  at: Timestamp,
  event: Event,
});
export type EventEnvelope = z.infer<typeof EventEnvelope>;

/** `agent.output` never enters the `events` table; it goes to transcript_chunks. */
export const isTranscriptEvent = (e: Event): e is z.infer<typeof AgentOutput> =>
  e.type === 'agent.output';

/** A helper to type-check exhaustive switches. */
export function assertNever(x: never): never {
  throw new Error(`Unhandled event: ${JSON.stringify(x)}`);
}
