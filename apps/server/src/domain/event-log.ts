import { randomUUID } from 'node:crypto';
import type { Database, Statement } from 'better-sqlite3';
import {
  Event,
  isRetiredBody,
  isTranscriptEvent,
  type EventEnvelope,
  type Id,
  type Snapshot,
} from '@galactic/protocol';
import { tables, type Tables } from '../db/tables.js';
import type { ChooseOptions } from './catalogue.js';
import { projectBudgetEvent } from './budgets.js';
import { projectRunEvent } from './deliverables.js';
import { isStorageFailure } from '../db/database.js';
import { standaloneOf } from './waykeeper-approvals.js';

/** What a command sees: the domain tables and a way to append events to the same transaction. */
export interface CommandContext {
  tables: Tables;
  /**
   * The command's clock reading (P2-01): every event it appends carries it as `at`, and every row
   * it writes uses it for `createdAt` / `updatedAt` — so a client folding `updatedAt = at` builds
   * exactly the rows the server holds (TECHNOLOGY §6.2). A nested command reads its own.
   */
  now: string;
  /** Queues an event; it is inserted right after the mutation, inside the same transaction. */
  emit(event: Event): void;
  /**
   * How a command that is not handed options picks bodies (decision 10's "is its Waykeeper
   * running"): the log's `choose`, which the composition wires to the status store. Body-freeing
   * paths (archival, the marker sweep, `freeBody`) un-park cards with it, so they choose the way
   * an approval does.
   */
  choose?: ChooseOptions;
}

export interface CommandOutcome<T> {
  value: T;
  /** The events this command appended, with their committed `seq`. */
  events: EventEnvelope[];
}

export type Subscriber = (envelope: EventEnvelope) => void;

/**
 * Runs before every outermost command (P8-04 review): the agent runtime registers one that writes
 * the agent events it holds for a full disk first, so no command commits ahead of them — and
 * throws the storage error when they still cannot be written, which refuses the command whole.
 */
export type BeforeCommand = () => void;

/**
 * Told how every outermost command went with the storage (P8-09): `error` when the storage refused
 * it (`isStorageFailure`), undefined when it committed events. A command that fails for another
 * reason, or commits nothing, says nothing about the storage and is not reported.
 */
export type StorageObserver = (error: unknown) => void;

export interface RunOptions {
  /**
   * The command's clock reading, when it is not now: an agent event held while the disk was full
   * keeps the time it happened (P8-04 review). Default: the log's clock.
   */
  at?: string;
}

function db_get(db: Database, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    { value: string } | undefined;
  return row?.value;
}

export interface EventLogOptions {
  /** Clock, injectable for tests. Must return an ISO timestamp. */
  now?: () => string;
  /** Called when a subscriber throws; the other subscribers still get the event. */
  onSubscriberError?: (error: unknown, envelope: EventEnvelope) => void;
  /** Above this many missed events a reconnecting client gets a snapshot instead of a replay. */
  maxReplay?: number;
}

/**
 * The domain tables at one `seq`. The wire `Snapshot` adds the status records, a projection the
 * runtime owns (TECHNOLOGY §4): `ws/snapshot.ts` assembles the two, so the domain log never
 * depends on the runtime layer.
 */
export type TableSnapshot = Omit<Snapshot, 'statuses'>;

/**
 * The event bus and the one write rule (TECHNOLOGY §6.1): `runCommand` runs the domain mutation
 * and inserts its events in one transaction, `seq` is the events rowid, and in-memory subscribers
 * are notified strictly in `seq` order after the outermost commit. A throw anywhere rolls back
 * both the rows and the events.
 */
export class EventLog {
  readonly tables: Tables;
  /**
   * Identity of this log, generated once when the database is created and kept in `settings`.
   * A client may only resume (`hello{lastEventId, logId}`) against the log it took its state
   * from; a deleted or replaced database gives it a snapshot instead of an unrelated replay, and
   * so does a log whose history was cleared (`renewLogId`, P8-34).
   */
  get logId(): string {
    return this.currentLogId;
  }
  private currentLogId: string;
  /**
   * The identity `renewLogId` wrote in the transaction under way (and the command depth it was
   * written at), taken on at its commit.
   */
  private renewed: { id: string; depth: number } | undefined;
  private readonly now: () => string;
  private readonly onSubscriberError: (error: unknown, envelope: EventEnvelope) => void;
  readonly maxReplay: number;
  /** Every command's `ctx.choose` (the composition sets `isRunning`); default: none. */
  choose: ChooseOptions = {};
  private readonly subscribers = new Set<Subscriber>();
  private readonly insertEvent: Statement;
  private readonly selectSince: Statement;
  private readonly selectMax: Statement;
  private readonly selectMin: Statement;
  /** Events committed but not yet published (only non-empty while publishing). */
  private pending: EventEnvelope[] = [];
  /**
   * Events inserted by the transaction under way (the outermost command and every nested one),
   * handed to `pending` only when the outermost command commits: a nested command that
   * succeeded inside an outer one that then threw is rolled back with it and never published.
   */
  private uncommitted: EventEnvelope[] = [];
  private depth = 0;
  private selectLatestOf: Statement | undefined;
  private selectLatestOfUntil: Statement | undefined;
  /** True while subscribers are being notified; commands run by a subscriber queue behind the batch. */
  private publishing = false;
  private readonly beforeCommand = new Set<BeforeCommand>();
  /** True while the `beforeCommand` hooks run: the commands they run do not call them again. */
  private inHook = false;
  private readonly storageObservers = new Set<StorageObserver>();
  /** Outermost commits that wrote at least one event (their own or a nested command's). */
  private eventCommits = 0;

  constructor(
    readonly db: Database,
    opts: EventLogOptions = {},
  ) {
    this.tables = tables(db);
    this.now = opts.now ?? (() => new Date().toISOString());
    this.onSubscriberError = opts.onSubscriberError ?? (() => {});
    this.maxReplay = opts.maxReplay ?? 10_000;
    this.insertEvent = db.prepare('INSERT INTO events (at, type, payload) VALUES (?, ?, ?)');
    this.selectSince = db.prepare(
      'SELECT id, at, type, payload FROM events WHERE id > ? ORDER BY id LIMIT ?',
    );
    this.selectMax = db.prepare('SELECT COALESCE(MAX(id), 0) AS seq FROM events');
    this.selectMin = db.prepare('SELECT COALESCE(MIN(id), 0) AS seq FROM events');
    this.currentLogId = this.loadLogId();
    this.backfillProjections();
    this.backfillRuns();
  }

  /**
   * Folds the `run.*` events of a log into the run history (`deliverable_runs`, P9-01) once
   * (settings key `run_projection`): a log imported from an export (TECHNOLOGY §6.4), whose rows
   * the import rebuilt but whose run history is a projection of its events. Only the run events
   * are read (by `type`, indexed).
   */
  private backfillRuns(): void {
    if (this.tables.settings.get('run_projection') !== undefined) return;
    const select = this.db.prepare(
      `SELECT id, at, payload FROM events
        WHERE type IN ('run.started', 'run.ports', 'run.ended') AND id > ? ORDER BY id LIMIT 5000`,
    );
    this.db.transaction(() => {
      let after = 0;
      for (;;) {
        const page = select.all(after) as { id: number; at: string; payload: string }[];
        if (page.length === 0) break;
        for (const r of page) {
          projectRunEvent(this.tables, {
            seq: r.id,
            at: r.at,
            event: JSON.parse(r.payload) as Event,
          });
        }
        after = page.at(-1)!.id;
      }
      this.tables.settings.set('run_projection', 1);
    })();
  }

  /**
   * Folds a log written before the budget projections existed (migration 0012, P8-01) into
   * `agent_spend` and `budget_notices`, once (settings key `budget_projection`).
   */
  private backfillProjections(): void {
    if (this.tables.settings.get('budget_projection') !== undefined) return;
    this.db.transaction(() => {
      let after = 0;
      for (;;) {
        const page = this.eventsSince(after, 5_000);
        if (page.length === 0) break;
        for (const envelope of page) projectBudgetEvent(this.tables, envelope);
        after = page.at(-1)!.seq;
      }
      this.tables.settings.set('budget_projection', 1);
    })();
  }

  private loadLogId(): string {
    const row = db_get(this.db, 'log_id');
    if (row) return row;
    const id = randomUUID();
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('log_id', id);
    return id;
  }

  /**
   * Gives the log a new identity (P8-34: the history was cleared, so a client's `lastEventId`
   * no longer names a log it could be caught up from). Call inside a command: the new id is
   * written in its transaction and taken on when the outermost command commits — before its
   * events are published — and dropped if it rolls back.
   */
  renewLogId(): string {
    if (this.depth === 0) throw new Error('renewLogId runs inside a command');
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO settings (key, value) VALUES ('log_id', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(id);
    this.renewed = { id, depth: this.depth };
    return id;
  }

  /** The log's clock: what a command run now would carry as `at`. */
  clock(): string {
    return this.now();
  }

  /** Registers a hook run before every outermost command (see `BeforeCommand`). */
  addBeforeCommand(hook: BeforeCommand): () => void {
    this.beforeCommand.add(hook);
    return () => {
      this.beforeCommand.delete(hook);
    };
  }

  /** Registers a storage observer (see `StorageObserver`). */
  addStorageObserver(observer: StorageObserver): () => void {
    this.storageObservers.add(observer);
    return () => {
      this.storageObservers.delete(observer);
    };
  }

  /** Runs `fn` under the one write rule. Nested calls join the outer transaction. */
  runCommand<T>(fn: (ctx: CommandContext) => T, opts: RunOptions = {}): CommandOutcome<T> {
    if (this.depth > 0 || this.storageObservers.size === 0) return this.run(fn, opts);
    let outcome: CommandOutcome<T>;
    const commits = this.eventCommits;
    try {
      outcome = this.run(fn, opts);
    } catch (error) {
      if (isStorageFailure(error)) this.tellStorage(error);
      throw error;
    }
    if (this.eventCommits > commits) this.tellStorage(undefined);
    return outcome;
  }

  private tellStorage(error: unknown): void {
    for (const observer of [...this.storageObservers]) {
      try {
        observer(error);
      } catch {
        // An observer's failure must not change the command's outcome.
      }
    }
  }

  private run<T>(fn: (ctx: CommandContext) => T, opts: RunOptions): CommandOutcome<T> {
    if (this.depth === 0 && !this.inHook && this.beforeCommand.size > 0) {
      this.inHook = true;
      try {
        for (const hook of [...this.beforeCommand]) hook();
      } finally {
        this.inHook = false;
      }
    }
    const mine: EventEnvelope[] = [];
    const queued: Event[] = [];
    const at = opts.at ?? this.now();
    const ctx: CommandContext = {
      tables: this.tables,
      now: at,
      choose: this.choose,
      emit: (event) => {
        const parsed = Event.parse(event);
        if (isTranscriptEvent(parsed)) {
          throw new Error('agent.output belongs in transcript_chunks, not in the event log');
        }
        queued.push(parsed);
      },
    };

    this.depth++;
    const mark = this.uncommitted.length;
    let value: T;
    try {
      value = this.db.transaction(() => {
        const result = fn(ctx);
        for (const event of queued) {
          const info = this.insertEvent.run(at, event.type, JSON.stringify(event));
          const envelope = { seq: Number(info.lastInsertRowid), at, event };
          // The log's own projections (P8-01: spend and budget notices), in the same transaction.
          projectBudgetEvent(this.tables, envelope);
          projectRunEvent(this.tables, envelope); // the run history (P9-01)
          mine.push(envelope);
        }
        return result;
      })();
      this.uncommitted.push(...mine);
      if (this.depth === 1) {
        // The outermost command committed: its events (and its nested commands') are published.
        if (this.renewed) this.currentLogId = this.renewed.id;
        this.renewed = undefined;
        if (this.uncommitted.length > 0) this.eventCommits++;
        this.pending.push(...this.uncommitted);
        this.uncommitted = [];
      }
    } catch (error) {
      // This command's savepoint (or the whole transaction) was rolled back: so were the events
      // its nested commands inserted. Events of an enclosing publish loop are already committed.
      this.uncommitted.length = mark;
      // A renewal made by the command rolled back (or a nested one of it) is rolled back with it.
      if (this.renewed && this.renewed.depth >= this.depth) this.renewed = undefined;
      throw error;
    } finally {
      this.depth--;
    }

    if (this.depth === 0) this.publish();
    return { value, events: mine };
  }

  /**
   * Notifies subscribers strictly in `seq` order. A subscriber may run a command of its own while
   * being notified (a projection reacting to an event, a brain mailbox); its events are committed
   * at once but published only after the current batch, so no subscriber ever sees a later `seq`
   * before an earlier one.
   */
  private publish(): void {
    if (this.publishing) return; // the outer drain loop picks up what was just queued
    this.publishing = true;
    try {
      while (this.pending.length > 0) {
        const envelope = this.pending.shift()!;
        for (const subscriber of [...this.subscribers]) {
          try {
            subscriber(envelope);
          } catch (error) {
            this.onSubscriberError(error, envelope);
          }
        }
      }
    } finally {
      this.publishing = false;
    }
  }

  subscribe(subscriber: Subscriber): () => void {
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  /** The `seq` of the latest committed event, 0 when the log is empty. */
  currentSeq(): number {
    return (this.selectMax.get() as { seq: number }).seq;
  }

  /** The oldest `seq` still in the log (retention pruning may raise it), 0 when empty. */
  oldestSeq(): number {
    return (this.selectMin.get() as { seq: number }).seq;
  }

  /** Events with `seq > since`, in order. */
  /**
   * The newest `limit` events of `type` about `agentId` (the payload's `agentId`), oldest first:
   * an indexed read (migration 0006), never a scan of the whole log (P2-18: the chat history).
   * With `until`, only those logged at or before that time.
   */
  latestOf(type: Event['type'], agentId: Id, limit: number, until?: string): EventEnvelope[] {
    let rows: { id: number; at: string; payload: string }[];
    if (until === undefined) {
      this.selectLatestOf ??= this.db.prepare(
        `SELECT id, at, payload FROM events
          WHERE type = ? AND json_extract(payload, '$.agentId') = ?
          ORDER BY id DESC LIMIT ?`,
      );
      rows = this.selectLatestOf.all(type, agentId, limit) as typeof rows;
    } else {
      // Only events logged at or before `until` (P13-04: the user's words before a proposal).
      this.selectLatestOfUntil ??= this.db.prepare(
        `SELECT id, at, payload FROM events
          WHERE type = ? AND json_extract(payload, '$.agentId') = ? AND at <= ?
          ORDER BY id DESC LIMIT ?`,
      );
      rows = this.selectLatestOfUntil.all(type, agentId, until, limit) as typeof rows;
    }
    return rows
      .reverse()
      .map((r) => ({ seq: r.id, at: r.at, event: JSON.parse(r.payload) as Event }));
  }

  eventsSince(since: number, limit = this.maxReplay): EventEnvelope[] {
    const rows = this.selectSince.all(since, limit) as {
      id: number;
      at: string;
      payload: string;
    }[];
    return rows.map((r) => ({ seq: r.id, at: r.at, event: JSON.parse(r.payload) as Event }));
  }

  /**
   * Whether a client that last saw `since` of the log `logId` can be caught up by replay: it is
   * this log, the events after `since` are still in it and there are not too many of them.
   */
  canReplayFrom(since: number, logId?: string): boolean {
    if (logId !== this.logId) return false;
    const oldest = this.oldestSeq();
    const current = this.currentSeq();
    if (since > current) return false;
    if (oldest > 0 && since < oldest - 1) return false;
    return current - since <= this.maxReplay;
  }

  /** The current state of every table, consistent with the `seq` it reports. */
  snapshot(): TableSnapshot {
    return this.db.transaction(() => ({
      logId: this.logId,
      seq: this.currentSeq(),
      agents: this.tables.agents.all(),
      // A retired demo body (P7-07) is gone from the world: its row only names archived work.
      bodies: this.tables.bodies.all().filter((b) => !isRetiredBody(b)),
      projects: this.tables.projects.all(),
      tasks: this.tables.tasks.all(),
      questions: this.tables.questions.all(),
      proposals: this.tables.proposals.all(),
      spend: this.tables.spend.all(),
      deliverables: this.tables.deliverables.all(),
      areas: this.tables.areas.all(),
      jobs: this.tables.jobs.all(),
      panels: this.tables.panels.all(),
      standalone: standaloneOf(this.tables),
    }))();
  }
}
