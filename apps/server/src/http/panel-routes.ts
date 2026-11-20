import type { FastifyInstance, FastifyReply } from 'fastify';
import type { z } from 'zod';
import {
  AgentRuntime as RuntimeName,
  ConversationQuery,
  HistoryEventsQuery,
  StandaloneDecisionsQuery,
  type StandaloneDecisionsResponse,
  HistoryQuestionsQuery,
  HistoryWorkParams,
  HistoryWorkQuery,
  NotificationsQuery,
  PROVIDER_RUNTIME,
  SettingsPatch,
  TranscriptQuery,
  type ConversationResponse,
  type HistoryEventsResponse,
  type HistoryQuestionsResponse,
  type HistoryWorkDetail,
  type HistoryWorkResponse,
  type IdeResponse,
  type NotificationsResponse,
  type PreflightResponse,
  type Provider,
  type RuntimePreflight,
  type SettingsResponse,
  type TranscriptResponse,
} from '@galactic/protocol';
import type { ServerConfig } from '../config/config.js';
import type { Opener } from '../deliverables/opener.js';
import { SettingsError, writableFor, type SettingsService } from '../config/settings.js';
import type { EventLog } from '../domain/event-log.js';
import type { AgentRuntime } from '../runtime/agent-runtime.js';
import { CursorError } from '../runtime/cursor-error.js';
import { History } from '../runtime/history.js';
import { HistoryEvents } from '../runtime/history-events.js';
import { HistoryView } from '../runtime/history-view.js';
import { notificationFeed } from '../runtime/notifications.js';
import { redactSecrets } from '../runtime/redact.js';
import type { TranscriptPipeline } from '../runtime/transcripts.js';
import { bearerGuard, originOf } from './security.js';
import { fileWriteRefusal, storageRefusal } from './storage-refusal.js';

/**
 * The side panel's endpoints (P25-01; `docs/tasks/notes/P25-01-endpoints.md`), bearer-guarded in
 * their own encapsulated scope like the other `/api` routes:
 *
 * - `GET /api/agents/:id/conversation` — the chat history with an agent (messages to it and its
 *   replies), paged by an opaque cursor;
 * - `GET /api/agents/:id/transcript` — its transcript chunks, paged by `seq`;
 * - `GET /api/settings`, `PATCH /api/settings` — the settings page (SPEC §4.6);
 * - `GET /api/preflight` — every registered runtime's check;
 * - `GET /api/notifications` — the SPEC §4.5 feed;
 * - `GET /api/history/work`, `GET /api/history/questions` — the history view (P25-10): finished
 *   and archived work, past questions, searched and paged back by an opaque cursor; each row
 *   with its trail (closure dates, moves) or holder chain (P5-03);
 * - `GET /api/history/work/:kind/:id` — one project or task inspected from the history (P5-03):
 *   its trail, state changes, tasks, agents and their questions; 404 when there is none;
 * - `GET /api/history/events` — the timeline scrubber (P4-07): the events that touch one project,
 *   oldest first, paged forward by `seq` (read-only; `runtime/history-events.ts`);
 * - `GET /api/ide` — the IDEs installed on the Mac, the IDE setting and the one Open in IDE uses
 *   (P9-03; TECHNOLOGY §9.7): open to every client (the phone shows the list, read-only).
 *
 * Errors: 400 `invalid_query` / `invalid_body` (zod issues) or `invalid` (a value the settings
 * refuse, with a message), 403 `remote_settings` (a remote client may change only the quality
 * tier and the app name, and tighten the default policy, decisions 51 and 167), 404 `not_found`,
 * 409 `env_override`.
 */

export interface PanelRoutesOptions {
  log: EventLog;
  runtime?: AgentRuntime;
  transcripts?: TranscriptPipeline;
  settings?: SettingsService;
  /** The opener (P9-03): enables `GET /api/ide` and checks `deliverables.ide` patches. */
  opener?: Opener;
  /** How long a preflight result is reused (default 30 s); `?refresh=1` runs it again. */
  preflightTtlMs?: number;
  /**
   * The youngest result `?refresh=1` may replace (default 5 s): a refresh within that time gets
   * the cached result, so a client cannot keep the server spawning `claude`.
   */
  preflightMinRefreshMs?: number;
}

export function registerPanelRoutes(
  parent: FastifyInstance,
  config: ServerConfig,
  opts: PanelRoutesOptions,
): void {
  void parent.register(async (app) => {
    const { log } = opts;
    const history = new History(log.db);
    app.addHook('onRequest', bearerGuard(config));

    const parse = <T>(
      schema: z.ZodType<T>,
      input: unknown,
      reply: FastifyReply,
      error: 'invalid_query' | 'invalid_body',
    ): T | undefined => {
      const parsed = schema.safeParse(input ?? {});
      if (parsed.success) return parsed.data;
      void reply.code(400).send({ error, issues: parsed.error.issues });
      return undefined;
    };
    const knownAgent = (id: string) => log.tables.agents.get(id) !== undefined;

    app.get('/api/agents/:id/conversation', async (req, reply) => {
      const id = (req.params as { id: string }).id;
      const q = parse(ConversationQuery, req.query, reply, 'invalid_query');
      if (!q) return;
      if (!knownAgent(id)) return reply.code(404).send({ error: 'not_found' });
      try {
        return history.conversation(id, q) satisfies ConversationResponse;
      } catch (error) {
        if (error instanceof CursorError) {
          return reply.code(400).send({ error: 'invalid_query', message: error.message });
        }
        throw error;
      }
    });

    app.get('/api/agents/:id/transcript', async (req, reply) => {
      const id = (req.params as { id: string }).id;
      const q = parse(TranscriptQuery, req.query, reply, 'invalid_query');
      if (!q) return;
      if (!knownAgent(id)) return reply.code(404).send({ error: 'not_found' });
      return history.transcript(id, q) satisfies TranscriptResponse;
    });

    // The history view (P25-10): finished and archived work, past questions.
    const past = new HistoryView(log.db, log.tables);
    const page = <T>(read: () => T, reply: FastifyReply): T | undefined => {
      try {
        return read();
      } catch (error) {
        if (error instanceof CursorError) {
          void reply.code(400).send({ error: 'invalid_query', message: error.message });
          return undefined;
        }
        throw error;
      }
    };
    app.get('/api/history/work', async (req, reply) => {
      const q = parse(HistoryWorkQuery, req.query, reply, 'invalid_query');
      if (!q) return;
      return page(() => past.work(q) satisfies HistoryWorkResponse, reply);
    });
    // One project or task inspected from the history (P5-03), in any state.
    app.get('/api/history/work/:kind/:id', async (req, reply) => {
      const params = parse(HistoryWorkParams, req.params, reply, 'invalid_query');
      if (!params) return;
      const detail = past.detail(params.kind, params.id);
      if (!detail) return reply.code(404).send({ error: 'not_found' });
      return detail satisfies HistoryWorkDetail;
    });
    app.get('/api/history/questions', async (req, reply) => {
      const q = parse(HistoryQuestionsQuery, req.query, reply, 'invalid_query');
      if (!q) return;
      return page(() => past.questions(q) satisfies HistoryQuestionsResponse, reply);
    });

    // The timeline scrubber (P4-07): one project's events, for a replay folded on the client.
    const replay = new HistoryEvents(log.db);
    app.get('/api/history/events', async (req, reply) => {
      const q = parse(HistoryEventsQuery, req.query, reply, 'invalid_query');
      if (!q) return;
      if (!replay.has(q.projectId)) return reply.code(404).send({ error: 'not_found' });
      return replay.read(q) satisfies HistoryEventsResponse;
    });
    // The approvals log of standalone tasks (P13-30): decisions of agents in no project.
    app.get('/api/history/standalone-decisions', async (req, reply) => {
      const q = parse(StandaloneDecisionsQuery, req.query, reply, 'invalid_query');
      if (!q) return;
      return replay.readStandaloneDecisions(q) satisfies StandaloneDecisionsResponse;
    });

    app.get('/api/notifications', async (req, reply) => {
      const q = parse(NotificationsQuery, req.query, reply, 'invalid_query');
      if (!q) return;
      return notificationFeed(log, q) satisfies NotificationsResponse;
    });

    const { settings } = opts;
    if (settings) {
      // `writable` tells the client what it may change, decided as the patch decides it.
      const writeOf = (req: Parameters<typeof originOf>[0]) => ({
        origin: originOf(req),
        autoApproveRemote: config.autoApproveRemote,
      });
      app.get('/api/settings', async (req): Promise<SettingsResponse> =>
        settings.response({ writable: writableFor(writeOf(req)) }),
      );
      app.patch('/api/settings', async (req, reply) => {
        const patch = parse(SettingsPatch, req.body, reply, 'invalid_body');
        if (!patch) return;
        try {
          const write = writeOf(req);
          // An IDE can be chosen only among the installed ones: detect first (cached 60 s).
          // A remote patch is refused by `update` before anything is detected.
          if (
            patch.deliverables?.ide !== undefined &&
            patch.deliverables.ide !== 'auto' &&
            writableFor(write) === 'all'
          ) {
            await opts.opener?.ides();
          }
          return {
            ...settings.update(patch, write),
            writable: writableFor(write),
          } satisfies SettingsResponse;
        } catch (error) {
          if (error instanceof SettingsError) {
            return reply
              .code(
                error.code === 'env_override' ? 409 : error.code === 'remote_settings' ? 403 : 400,
              )
              .send({ error: error.code, message: error.message });
          }
          // The disk refused config.json (full): a storage refusal, nothing changed (P8-09).
          const refusal = fileWriteRefusal(error) ?? storageRefusal(error);
          if (refusal) return reply.code(refusal.status).send(refusal.body);
          req.log.error(error);
          return reply.code(500).send({ error: 'internal' });
        }
      });
    }

    const { opener } = opts;
    if (opener) {
      app.get('/api/ide', async (): Promise<IdeResponse> => {
        const [installed, effective] = [await opener.ides(), await opener.effectiveIde()];
        return {
          supported: opener.supported,
          installed,
          setting: config.deliverables?.ide ?? 'auto',
          ...(effective ? { effective } : {}),
        };
      });
    }

    const { runtime } = opts;
    if (runtime) {
      const ttl = opts.preflightTtlMs ?? 30_000;
      const minRefresh = opts.preflightMinRefreshMs ?? 5_000;
      let cached: { at: number; value: PreflightResponse } | undefined;
      let running: Promise<PreflightResponse> | undefined;
      const check = async (): Promise<PreflightResponse> => {
        // Concurrent: a slow CLI (`agy models`) must not hold the others up.
        const checked = await Promise.all(
          RuntimeName.options.map(async (name): Promise<RuntimePreflight | undefined> => {
            const adapter = runtime.adapter(name);
            if (!adapter) return undefined;
            if (!adapter.preflight)
              return { runtime: name, ok: true, installed: true, problems: [] };
            try {
              const found = await adapter.preflight();
              // P11-09: the page shows each provider's models and limits next to its login; a
              // runtime that is not ready is never asked (it would spawn its CLI for nothing).
              const provider =
                found.provider ??
                (Object.keys(PROVIDER_RUNTIME) as Provider[]).find(
                  (p) => PROVIDER_RUNTIME[p] === name,
                );
              const models = found.ok
                ? (found.models ?? (await listed(() => adapter.models?.())))
                : found.models;
              const usage = found.ok
                ? (found.usage ?? (await listed(() => adapter.usage?.())))
                : found.usage;
              return {
                ...found,
                ...(provider ? { provider } : {}),
                ...(models && models.length > 0 ? { models } : {}),
                ...(usage ? { usage } : {}),
              };
            } catch (error) {
              return {
                runtime: name,
                ok: false,
                installed: false,
                problems: [
                  {
                    code: 'check_failed',
                    severity: 'error',
                    message: redactSecrets(`the ${name} check failed: ${(error as Error).message}`),
                  },
                ],
              };
            }
          }),
        );
        const runtimes = checked.filter((r): r is RuntimePreflight => r !== undefined);
        return {
          // R23: only the brains' runtime (and the dev fake) decide; Codex and Antigravity are
          // optional providers whose problems show on their own rows.
          ok: runtimes.filter((r) => !OPTIONAL_RUNTIMES.has(r.runtime)).every((r) => r.ok),
          runtimes,
          checkedAt: new Date().toISOString(),
        };
      };
      app.get('/api/preflight', async (req): Promise<PreflightResponse> => {
        const refresh = (req.query as { refresh?: string }).refresh;
        const age = cached ? Date.now() - cached.at : Infinity;
        const fresh = (refresh === '1' || refresh === 'true') && age >= minRefresh;
        if (!fresh && age < ttl) return cached!.value;
        // Concurrent callers share one run (it spawns `claude` twice).
        running ??= check().finally(() => {
          running = undefined;
        });
        const value = await running;
        cached = { at: Date.now(), value };
        return value;
      });
    }
  });
}

/** An optional adapter listing (`models()`, `usage()`); a failure leaves it out. */
async function listed<T>(read: () => Promise<T> | undefined): Promise<T | undefined> {
  try {
    return await read();
  } catch {
    return undefined;
  }
}

/** Providers a user may leave unset: their state never makes the overall check fail. */
const OPTIONAL_RUNTIMES: ReadonlySet<string> = new Set(['codex', 'agy']);
