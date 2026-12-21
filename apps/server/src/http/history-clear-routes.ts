import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  HistoryClearRequest,
  type HistoryClearPreview,
  type HistoryClearResponse,
} from '@galactic/protocol';
import type { ServerConfig } from '../config/config.js';
import { HistoryClearError, type HistoryClearService } from '../domain/history-clear.js';
import type { PeerCheck } from './peer-guard.js';
import { bearerGuard, originOf } from './security.js';

/**
 * "Clear history" in the settings (P8-34; SPEC decision 168), bearer-guarded in its own scope:
 *
 * - `GET /api/history/clear` — the dry run: what would be removed (counts) and what of it still
 *   runs; nothing changes;
 * - `POST /api/history/clear` with `{confirm: true, selection}` — the clear
 *   (`HistoryClearService`) of what the dry run listed and the user confirmed (`selection`), and
 *   of nothing that finished since: the `pre-clear` backup, then the deletes. Refused with 409 `busy` while work it would remove still
 *   runs (the blockers listed), 409 `drift` when the replay check finds the remaining log would not
 *   rebuild the remaining rows (nothing is deleted; the differences listed), 503 `backup_failed`
 *   when the backup could not be taken (nothing is deleted).
 *
 * Both belong to the Mac, like the backups (SPEC decision 90): a remote client is refused with 403
 * `remote_control` unless `autoApproveRemote`. The clear is also refused from an agent's or a run's
 * process (403 `agent_peer`, as the "Allow similar" rules are): only the user clears.
 */

export interface HistoryClearRoutesOptions {
  service: Pick<HistoryClearService, 'preview' | 'clear'>;
  /** The agent speed bump (`agentPeerGuard`); `index.ts` passes the OS one. */
  peer?: PeerCheck;
}

export function registerHistoryClearRoutes(
  parent: FastifyInstance,
  config: ServerConfig,
  opts: HistoryClearRoutesOptions,
): void {
  void parent.register(async (app) => {
    app.addHook('onRequest', bearerGuard(config));
    const refuseRemote = (req: FastifyRequest, reply: FastifyReply): boolean => {
      if (config.autoApproveRemote || originOf(req) === 'local') return false;
      void reply.code(403).send({
        error: 'remote_control',
        message: "History is cleared only from this machine's own browser.",
      });
      return true;
    };

    app.get('/api/history/clear', async (req, reply) => {
      if (refuseRemote(req, reply)) return reply;
      return (await opts.service.preview()) satisfies HistoryClearPreview;
    });

    app.post('/api/history/clear', async (req, reply) => {
      if (refuseRemote(req, reply)) return reply;
      const body = HistoryClearRequest.safeParse(req.body ?? {});
      if (!body.success) {
        return reply.code(400).send({
          error: 'invalid_body',
          message:
            'Send {"confirm": true, "selection": …} with the selection of the dry run to clear the history.',
        });
      }
      if (opts.peer) {
        let refused: string | undefined;
        try {
          const verdict = await opts.peer(req);
          if (verdict.unknown) {
            req.log.warn(`history clear: the peer could not be identified (${verdict.unknown})`);
          }
          refused = verdict.refused;
        } catch (error) {
          req.log.warn({ err: error }, 'history clear: the peer could not be identified; allowed');
        }
        if (refused) return reply.code(403).send({ error: 'agent_peer', message: refused });
      }
      try {
        return (await opts.service.clear(body.data.selection, {
          type: 'user',
        })) satisfies HistoryClearResponse;
      } catch (error) {
        if (!(error instanceof HistoryClearError)) throw error;
        req.log.warn(`history clear refused (${error.code}): ${error.message}`);
        if (error.code === 'backup') {
          return reply.code(503).send({ error: 'backup_failed', message: error.message });
        }
        return reply.code(409).send({
          error: error.code,
          message: error.message,
          ...(error.details.running ? { running: error.details.running } : {}),
          ...(error.details.differences ? { differences: error.details.differences } : {}),
        });
      }
    });
  });
}
