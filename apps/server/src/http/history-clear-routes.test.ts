import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HistoryClearPreview, HistoryClearResponse, type Actor } from '@galactic/protocol';
import { BackupService, listBackups } from '../db/backup.js';
import { openDatabase } from '../db/database.js';
import { seedDemoProject } from '../domain/demo.js';
import { EventLog } from '../domain/event-log.js';
import { HistoryClearError, HistoryClearService } from '../domain/history-clear.js';
import { archiveProject, closeProject } from '../domain/projects.js';
import { startTestApp, testConfig, TEST_TOKEN } from '../test/harness.js';

/**
 * P8-34 — `GET`/`POST /api/history/clear`: the dry run and the clear, bearer-guarded, Mac only
 * unless `autoApproveRemote`, refused from an agent's process, with the refusals mapped to 409 and
 * 503.
 */

const USER: Actor = { type: 'user' };
const apps: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop();
});

/** A map with one archived (demo) project and one running one. */
async function start(
  opts: { autoApproveRemote?: boolean; service?: HistoryClearService; peer?: boolean } = {},
) {
  const config = testConfig({ autoApproveRemote: opts.autoApproveRemote ?? false });
  const db = openDatabase(config.dbPath);
  const log = new EventLog(db);
  const old = log.runCommand((ctx) => seedDemoProject(ctx)).value;
  log.runCommand((ctx) => {
    closeProject(ctx, old.id, USER);
    archiveProject(ctx, old.id, USER);
  });
  const running = log.runCommand((ctx) => seedDemoProject(ctx)).value;
  const backups = new BackupService({
    db,
    dir: join(config.dataDir, 'backups'),
    freeBytes: () => 100 * 2 ** 30,
  });
  const service =
    opts.service ?? new HistoryClearService({ log, backup: () => backups.backupNow('pre-clear') });
  const t = await startTestApp({
    config,
    log,
    historyClear: {
      service,
      ...(opts.peer ? { peer: async () => ({ refused: 'not from an agent' }) } : {}),
    },
  });
  apps.push(t);
  apps.push({ stop: async () => config.cleanup() });
  return { t, log, old, running, config };
}

/** A confirmation of an empty selection (the refusal and remote tests never get as far). */
const CONFIRM = { confirm: true, selection: { projects: [], tasks: [], proposals: [] } };

const call = (
  base: string,
  method: 'GET' | 'POST',
  body?: unknown,
  headers: Record<string, string> = {},
) =>
  fetch(`${base}/api/history/clear`, {
    method,
    headers: {
      authorization: `Bearer ${TEST_TOKEN}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

describe('history clear routes (P8-34)', () => {
  it('previews, refuses a POST without the confirmation, then clears', async () => {
    const { t, log, old, running, config } = await start();
    const preview = HistoryClearPreview.parse(await (await call(t.baseUrl, 'GET')).json());
    expect(preview.counts.projects).toBe(1);
    expect(preview.running).toEqual([]);
    expect(log.tables.projects.get(old.id)).toBeDefined(); // the dry run changes nothing

    expect((await call(t.baseUrl, 'POST')).status).toBe(400);
    expect((await call(t.baseUrl, 'POST', { confirm: 'yes' })).status).toBe(400);
    expect((await call(t.baseUrl, 'POST', { confirm: true })).status).toBe(400); // no selection

    const res = await call(t.baseUrl, 'POST', { confirm: true, selection: preview.selection });
    expect(res.status).toBe(200);
    const result = HistoryClearResponse.parse(await res.json());
    expect(result.counts.projects).toBe(1);
    expect(result.logId).toBe(log.logId);
    expect(log.tables.projects.all().map((p) => p.id)).toEqual([running.id]);
    expect(listBackups(join(config.dataDir, 'backups')).map((b) => b.name)).toEqual([
      result.backup,
    ]);
    expect((await call(t.baseUrl, 'GET', undefined, {})).status).toBe(200);
  });

  it('refuses a remote client unless the server trusts remote clients, and an agent’s process', async () => {
    const remote = { 'x-forwarded-for': '100.64.0.2', host: 'mymac.tail1234.ts.net' };
    const { t, log, old } = await start();
    for (const method of ['GET', 'POST'] as const) {
      const res = await call(t.baseUrl, method, method === 'POST' ? CONFIRM : undefined, remote);
      expect(res.status, method).toBe(403);
      expect(await res.json()).toMatchObject({ error: 'remote_control' });
    }
    expect(log.tables.projects.get(old.id)).toBeDefined();
    const trusting = await start({ autoApproveRemote: true });
    expect((await call(trusting.t.baseUrl, 'GET', undefined, remote)).status).toBe(200);

    const guarded = await start({ peer: true });
    const refused = await call(guarded.t.baseUrl, 'POST', CONFIRM);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'agent_peer' });
    expect(guarded.log.tables.projects.get(guarded.old.id)).toBeDefined();
    expect((await fetch(`${t.baseUrl}/api/history/clear`)).status).toBe(401);
  });

  it('maps the refusals: busy and drift to 409, a failed backup to 503', async () => {
    const refusing = (error: HistoryClearError) =>
      ({
        preview: () => {
          throw new Error('unused');
        },
        clear: async () => {
          throw error;
        },
      }) as unknown as HistoryClearService;
    const busy = await start({
      service: refusing(
        new HistoryClearError('busy', 'still runs', {
          running: [{ id: 'a-1', label: 'Steward of "x"' }],
        }),
      ),
    });
    const b = await call(busy.t.baseUrl, 'POST', CONFIRM);
    expect(b.status).toBe(409);
    expect(await b.json()).toMatchObject({
      error: 'busy',
      running: [{ id: 'a-1', label: 'Steward of "x"' }],
    });
    const drift = await start({
      service: refusing(new HistoryClearError('drift', 'no', { differences: ['tasks t: x'] })),
    });
    const d = await call(drift.t.baseUrl, 'POST', CONFIRM);
    expect(d.status).toBe(409);
    expect(await d.json()).toMatchObject({ error: 'drift', differences: ['tasks t: x'] });
    const backup = await start({ service: refusing(new HistoryClearError('backup', 'disk full')) });
    const k = await call(backup.t.baseUrl, 'POST', CONFIRM);
    expect(k.status).toBe(503);
    expect(await k.json()).toMatchObject({ error: 'backup_failed', message: 'disk full' });
  });

  it('refuses to clear when no backup can be taken', async () => {
    const config = testConfig();
    const log = new EventLog(openDatabase(config.dbPath));
    const old = log.runCommand((ctx) => seedDemoProject(ctx)).value;
    log.runCommand((ctx) => {
      closeProject(ctx, old.id, USER);
      archiveProject(ctx, old.id, USER);
    });
    const t = await startTestApp({
      config,
      log,
      historyClear: {
        service: new HistoryClearService({
          log,
          backup: async () => ({
            at: new Date().toISOString(),
            kind: 'pre-clear',
            outcome: 'skipped',
            detail: 'the disk has 1 MiB free',
          }),
        }),
      },
    });
    apps.push(t);
    const { selection } = HistoryClearPreview.parse(await (await call(t.baseUrl, 'GET')).json());
    expect(selection.projects).toEqual([old.id]);
    const res = await call(t.baseUrl, 'POST', { confirm: true, selection });
    expect(res.status).toBe(503);
    expect((await res.json()) as { message: string }).toMatchObject({
      message: expect.stringContaining('the disk has 1 MiB free'),
    });
    expect(log.tables.projects.get(old.id)).toBeDefined();
  });
});
