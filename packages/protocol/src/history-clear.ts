import { z } from 'zod';
import { Id } from './primitives.js';

// --- clear history (P8-34; SPEC decision 168) ----------------------------------------------------

/**
 * What "Clear history" removes (or removed): every finished project (`completed`, `archived`) with
 * everything under it, every finished standalone task (`completed`, `archived`, `failed`) with its
 * Stewards, the decided proposals that belong to nothing kept, and the events of all of these.
 * `bodiesFreed`: planets, moons and asteroids that hosted removed work and are free afterwards.
 */
export const HistoryClearCounts = z.object({
  projects: z.number().int().nonnegative(),
  tasks: z.number().int().nonnegative(),
  agents: z.number().int().nonnegative(),
  questions: z.number().int().nonnegative(),
  proposals: z.number().int().nonnegative(),
  deliverables: z.number().int().nonnegative(),
  areas: z.number().int().nonnegative(),
  jobs: z.number().int().nonnegative(),
  panels: z.number().int().nonnegative(),
  events: z.number().int().nonnegative(),
  transcriptChunks: z.number().int().nonnegative(),
  bodiesFreed: z.number().int().nonnegative(),
});
export type HistoryClearCounts = z.infer<typeof HistoryClearCounts>;

/**
 * Work the clear would remove that still runs — an agent, a deliverable's managed run, a job's
 * run: the clear is refused until it ends.
 */
export const HistoryClearBlocker = z.object({
  /** The agent's or the run's id. */
  id: Id,
  /** "Steward of <task>", "Waykeeper of <project>", "a run of <deliverable>", in words. */
  label: z.string(),
});
export type HistoryClearBlocker = z.infer<typeof HistoryClearBlocker>;

/**
 * What the user confirmed: the finished projects, tasks and cards the dry run listed. The clear
 * removes only these (with what is under them) and only if they are still finished when it
 * commits: work that finished after the dry run is kept for the next clear.
 */
export const HistoryClearSelection = z.object({
  projects: z.array(Id),
  tasks: z.array(Id),
  proposals: z.array(Id),
});
export type HistoryClearSelection = z.infer<typeof HistoryClearSelection>;

/** `GET /api/history/clear`: the dry run (nothing is changed). Mac only, like the clear itself. */
export const HistoryClearPreview = z.object({
  counts: HistoryClearCounts,
  /** What the counts cover; the `POST` sends it back. */
  selection: HistoryClearSelection,
  /** Work to remove that still runs; non-empty: `POST` is refused (409 `busy`). */
  running: z.array(HistoryClearBlocker),
  /** The database's size now, in bytes. */
  bytes: z.number().int().nonnegative(),
});
export type HistoryClearPreview = z.infer<typeof HistoryClearPreview>;

/**
 * `POST /api/history/clear`'s body: the confirmation, spelled out (a bare POST is refused), and
 * the selection the user saw and confirmed (the dry run's).
 */
export const HistoryClearRequest = z.object({
  confirm: z.literal(true),
  selection: HistoryClearSelection,
});
export type HistoryClearRequest = z.infer<typeof HistoryClearRequest>;

/** `POST /api/history/clear`: what was removed. */
export const HistoryClearResponse = z.object({
  counts: HistoryClearCounts,
  /** The backup taken right before (`backups/galactic-<time>-pre-clear.sqlite`); absent when there was nothing to clear. */
  backup: z.string().optional(),
  /** The log's new identity: every client takes a fresh snapshot. */
  logId: z.string(),
  seq: z.number().int().nonnegative(),
  bytesBefore: z.number().int().nonnegative(),
  bytesAfter: z.number().int().nonnegative(),
  /**
   * Differences between the log and the kept rows that were there before the clear and are left
   * as they were (the replay check refuses only new ones).
   */
  priorDifferences: z.array(z.string()),
});
export type HistoryClearResponse = z.infer<typeof HistoryClearResponse>;
