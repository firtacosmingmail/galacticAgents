import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { dataPaths, loadConfig } from './config/config.js';
import { prepareRemoteHost } from './remote/tailscale.js';
import { readTurnedOff, RemoteService } from './remote/service.js';
import {
  DEFAULT_BRAIN_USER_MCP,
  SettingsService,
  declarationLimits,
  runSettings,
} from './config/settings.js';
import { Opener } from './deliverables/opener.js';
import { setGlobalDefaultPolicy } from './domain/permissions.js';
import { buildApp } from './app.js';
import {
  harmonizerBrain,
  harmonizerRuntime,
  startHarmonizer,
  type HarmonizerDeps,
} from './brains/harmonizer/index.js';
import { harmonizerRestarter } from './brains/harmonizer/restart.js';
import { PromotionFlow } from './brains/promotion.js';
import { waykeeperDefinition } from './brains/waykeeper/index.js';
import type { AgentAdapter } from '@galactic/protocol';
import { AcpAdapter, resolveCommand } from './adapters/acp/index.js';
import { CodexAdapter } from './adapters/codex/index.js';
import { AgyAdapter, HookBridge } from './adapters/agy/index.js';
import { PtyAdapter } from './adapters/pty/index.js';
import {
  ClaudeSdkAdapter,
  createDefaultSdkRequestJudge,
  createDefaultSdkScopeJudge,
} from './adapters/claude-sdk/index.js';
import { failClosedFakeRequestJudge, failClosedFakeScopeJudge } from './adapters/fake/index.js';
import { FakeAdapter } from './adapters/fake/fake-adapter.js';
import { DEV_FAKE_COMMANDS } from './adapters/fake/scenario.js';
import { BACKUP_CHECK_INTERVAL_MS, BACKUP_DIR, BackupService } from './db/backup.js';
import { HistoryClearService } from './domain/history-clear.js';
import { acquireDataLock, DataLockError, removeStaleTempDatabases } from './db/data-lock.js';
import { openDatabase } from './db/database.js';
import { CONVERSION_RETRY_ENV, startupConversion } from './db/vacuum.js';
import { createPush } from './push/index.js';
import { ARCHIVAL_INTERVAL_MS } from './runtime/archival.js';
import { JOB_TICK_MS } from './domain/job-runs.js';
import { composeRuntime } from './runtime/compose.js';
import { ProviderCatalog } from './runtime/provider-catalog.js';
import { harnessBrains } from './runtime/harness-brains.js';
import { HarnessJobScripts, harnessJobs } from './runtime/harness-jobs.js';
import {
  DEV_PROVIDER_RUNTIMES,
  HarnessClock,
  harnessStewards,
  installProviderFakes,
} from './runtime/harness-stewards.js';
import { TRANSCRIPT_RETENTION_INTERVAL_MS } from './runtime/transcript-retention.js';
import { SqliteProcessStore } from './runtime/process-store.js';
import { runIdOfKey } from './runtime/process-attribution.js';
import { ProcessSupervisor } from './runtime/supervisor.js';
import { Workspaces } from './workspace/workspaces.js';
import { agentPeerGuard } from './http/peer-guard.js';
import { osProcessTable } from './runtime/process-table.js';

// Phone access asked for by the desktop app (P9-16): this Mac's Tailscale name becomes
// `remoteHost` before the config is read, so this server starts with it — unless the user turned
// phone access off on purpose (`remote-off.json`). The variable is removed at once: the agents and
// runs this server starts must not inherit it. A hung Tailscale gives up after 5 s.
const phoneAccessAsked = process.env['GALACTIC_PHONE_ACCESS'] === '1';
delete process.env['GALACTIC_PHONE_ACCESS'];
if (phoneAccessAsked && !readTurnedOff(dataPaths(process.env).dataDir)) {
  try {
    const added = await prepareRemoteHost({
      configPath: dataPaths(process.env).configPath,
      env: process.env,
      locate: { log: (line) => console.log(`[remote] ${line}`) },
    });
    if (added) console.log(added);
  } catch (error) {
    console.warn(
      `[remote] remoteHost not added: ${error instanceof Error ? error.message : error}`,
    );
  }
}
const { config, tokenGenerated, warnings } = loadConfig();
// Remote-access settings that work but deserve a word (P7-02): wildcards, identity headers.
for (const warning of warnings) console.warn(`[config] ${warning}`);
// The global default permission table from the settings (P25-01), before any agent runs.
setGlobalDefaultPolicy(config.defaultPermissionPolicy);
const onError = (error: unknown, context: string) =>
  console.error(`[runtime] ${context}:`, error instanceof Error ? error.message : error);

// The data lock (P8-03 review): one server per database, and no import or restore under it.
// Taken before the database is opened; removed on exit (a killed server leaves it stale).
let dataLock: ReturnType<typeof acquireDataLock>;
try {
  dataLock = acquireDataLock(config.dbPath, 'server');
} catch (error) {
  console.error(
    error instanceof DataLockError
      ? `Cannot start: ${error.message} Stop it first.`
      : `Cannot take the data lock: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
process.on('exit', () => dataLock.release());
for (const name of removeStaleTempDatabases(config.dbPath)) {
  console.log(`Removed ${name}, left by an import or restore that did not finish`);
}

const db = openDatabase(config.dbPath);
// Transcript retention gives space back in small steps (P8-02), which needs incremental
// auto-vacuum; a database made before it is converted once, here, before the server listens —
// unless the disk lacks room for it, or it already failed too often (`db/vacuum.ts`).
startupConversion(db, {
  dbPath: config.dbPath,
  retry: process.env[CONVERSION_RETRY_ENV] === '1',
  log: { info: (m) => console.log(m), warn: (m) => console.warn(m) },
});
// The supervisor owns every agent child process; its PID table lives in the same database.
const supervisor = new ProcessSupervisor({ store: new SqliteProcessStore(db) });
const reconciled = supervisor.reconcile();
if (reconciled.dead.length + reconciled.orphans.length > 0) {
  console.log(
    `Reconciled the process table: ${reconciled.dead.length} dead, ${reconciled.orphans.length} orphaned (killed)`,
  );
}
// Launches the killed run forked but never recorded (P8-11): their processes are found by the
// launch id in their environment and stopped, before anything of this run is spawned.
const launches = await supervisor.reconcileLaunches();
for (const take of launches.taken) {
  console.log(
    `Stopped an unrecorded launch of agent ${take.agentId} from the previous run: ` +
      `pids ${take.pids.join(', ')}${take.forced ? ' (forced)' : ''}`,
  );
}

// Adapters: the fake one always (dev mode without Claude), the real one for Claude Code, and the
// ACP one for any ACP agent when `acp.command` is configured (P8-07), the PTY one for a
// command-line agent when `pty.command` is (P8-08; node-pty loads at its first spawn).
// The Codex one (P11-04) when `codex.command` is configured or `codex` is on the PATH.
// The Antigravity one (P11-05) when `agy.command` is configured or `agy` is on the PATH; its hook
// and tool server reach this server's `/api/agy-hook` routes over loopback.
// The fake one's sessions report a few slash commands, so the composer's list can be tried (P8-13).
// In development mode a job run's Steward may follow a test's script (P10-08, `/dev/harness/jobs`).
const jobScripts = config.dev ? new HarnessJobScripts() : undefined;
// Development mode also has the clock the usage-limit waits are checked against (P11-10).
const harnessClock = config.dev ? new HarnessClock() : undefined;
const fake = new FakeAdapter({
  commands: DEV_FAKE_COMMANDS,
  // The fake runtime stands in for Claude Code in development: it may carry a publish (P11-06).
  canPublish: true,
  ...(jobScripts ? { scenarioFor: (opts) => jobScripts.scenarioFor(opts) } : {}),
});
// The port the server listens on (known after `listen()`; recovery may start an agy turn before:
// the configured port then, and the hook waits a little for the server to come up).
let boundPort: number | undefined;
const agyBridge = new HookBridge();
const adapters: AgentAdapter[] = [
  fake,
  new ClaudeSdkAdapter({
    supervisor,
    ...(process.env['GALACTIC_MODEL'] ? { model: process.env['GALACTIC_MODEL'] } : {}),
    // SPEC §8 open question: Stewards load `~/.claude` unless the settings say not (P25-01).
    ...(config.stewardsLoadUserSettings === false
      ? { stewardSettingSources: ['project', 'local'] as ('project' | 'local')[] }
      : {}),
    // Which brains get the user's MCP servers (claude.ai connectors, plugins' servers): the
    // Waykeepers unless the settings say otherwise (TECHNOLOGY §3.1).
    brainUserMcp: config.brainUserMcp ?? DEFAULT_BRAIN_USER_MCP,
    onError,
  }),
  ...(config.codex?.command || resolveCommand('codex', process.env['PATH'] ?? '')
    ? [
        new CodexAdapter({
          supervisor,
          command: config.codex?.command ?? 'codex',
          // Mission Control's own Codex home (ruling R7): none of ~/.codex/config.toml reaches it.
          home: join(config.dataDir, 'codex-home'),
          onError,
        }),
      ]
    : []),
  ...(config.agy?.command || resolveCommand('agy', process.env['PATH'] ?? '')
    ? [
        new AgyAdapter({
          supervisor,
          command: config.agy?.command ?? 'agy',
          hookUrl: () => `http://127.0.0.1:${boundPort ?? config.port}/api/agy-hook`,
          bridge: agyBridge,
          // The hook and tool-server scripts, and the original bytes of ~/.gemini's files.
          stateDir: join(config.dataDir, 'agy'),
          onError,
        }),
      ]
    : []),
  ...(config.acp
    ? [
        new AcpAdapter({
          supervisor,
          agent: {
            command: config.acp.command,
            ...(config.acp.args ? { args: config.acp.args } : {}),
            ...(config.acp.passEnv ? { passEnv: config.acp.passEnv } : {}),
            ...(config.acp.mode ? { mode: config.acp.mode } : {}),
            ...(config.acp.allowPermissiveMode ? { allowPermissiveMode: true } : {}),
            ...(config.acp.userSettings ? { userSettings: true } : {}),
            ...(config.acp.sessionMeta ? { sessionMeta: config.acp.sessionMeta } : {}),
          },
          onError,
        }),
      ]
    : []),
  ...(config.pty
    ? [
        new PtyAdapter({
          supervisor,
          agent: {
            command: config.pty.command,
            ...(config.pty.args ? { args: config.pty.args } : {}),
            ...(config.pty.passEnv ? { passEnv: config.pty.passEnv } : {}),
            ...(config.pty.idlePattern ? { idlePattern: config.pty.idlePattern } : {}),
            ...(config.pty.questionPatterns
              ? {
                  questionPatterns: config.pty.questionPatterns.map((q) => ({
                    pattern: q.pattern,
                    ...(q.flags !== undefined ? { flags: q.flags } : {}),
                    ...(q.yes !== undefined ? { yes: q.yes } : {}),
                    ...(q.no !== undefined ? { no: q.no } : {}),
                  })),
                }
              : {}),
            ...(config.pty.clarificationPatterns
              ? { clarificationPatterns: config.pty.clarificationPatterns }
              : {}),
            ...(config.pty.quietMs !== undefined ? { quietMs: config.pty.quietMs } : {}),
            ...(config.pty.idleAfterMs !== undefined
              ? { idleAfterMs: config.pty.idleAfterMs }
              : {}),
          },
          onError,
        }),
      ]
    : []),
];
// The e2e harness only (P11-10, ruling R25: `GALACTIC_FAKE_PROVIDERS` with `GALACTIC_DEV`): fakes
// stand in for the Codex and Antigravity runtimes, so a task on ChatGPT or Gemini runs a scripted
// Steward. Development mode alone (`--dev`, `pnpm dev`, `pnpm remote`) keeps the real adapters.
const providerFakes = installProviderFakes(
  config,
  adapters,
  jobScripts ? (opts) => jobScripts.scenarioFor(opts) : undefined,
  (m) => console.log(m),
);
if (
  config.stewardRuntimeOverride &&
  !adapters.some((a) => a.runtime === config.stewardRuntimeOverride)
) {
  console.warn(
    `[config] GALACTIC_STEWARD_RUNTIME is ${config.stewardRuntimeOverride}, which is not set up ` +
      `here: new Stewards run on their provider's runtime`,
  );
  delete config.stewardRuntimeOverride;
}
// The providers (P11-03): model lists and checks over the adapters; the Settings' default provider
// and models are read from the config at every Steward spawn, so the settings apply live.
const catalog = new ProviderCatalog({
  adapters: () => adapters,
  settings: () => ({
    ...(config.defaultProvider ? { defaultProvider: config.defaultProvider } : {}),
    ...(config.providers ? { providers: config.providers } : {}),
  }),
});
const composed = composeRuntime(db, {
  adapters,
  // The launch-flag scope judge (P12-05): the fake, failing closed, on the fake harness.
  scopeJudge:
    harmonizerRuntime(process.env['GALACTIC_HARMONIZER']) === 'fake'
      ? failClosedFakeScopeJudge()
      : createDefaultSdkScopeJudge(),
  // The Waykeeper's request judge (P13-03): the fake, forwarding everything, on the fake harness.
  requestJudge:
    harmonizerRuntime(process.env['GALACTIC_HARMONIZER']) === 'fake'
      ? failClosedFakeRequestJudge()
      : createDefaultSdkRequestJudge(),
  // Auto for standalone tasks (P13-27): the Settings service changes `config` in place.
  standaloneAuto: () => config.standaloneAuto === true,
  // Which provider and model a new Steward runs on (P11-03): one resolver over these Settings.
  catalog,
  // Development only: every new Steward on this runtime (`GALACTIC_STEWARD_RUNTIME`).
  ...(config.stewardRuntimeOverride
    ? { stewardRuntimeOverride: () => config.stewardRuntimeOverride }
    : {}),
  // ...except on the dev harness's fakes for the Codex and Antigravity runtimes (P11-10).
  ...(providerFakes ? { stewardRuntimeKeeps: () => DEV_PROVIDER_RUNTIMES } : {}),
  // Brain tools create worktrees and merge through this service (P2-05, P2-10).
  workspaces: { projectsRoot: config.projectsRoot, dataDir: config.dataDir },
  onError,
  autoApproveRemote: config.autoApproveRemote,
  // Spawn caps (decision 18, P2-17): concurrency, Stewards per Waykeeper, spawns per hour.
  caps: config.caps,
  // Finished work past decision 4's retention period is archived hourly (P2-13).
  archival: { retentionMs: config.retentionMs, intervalMs: ARCHIVAL_INTERVAL_MS },
  // Transcript chunks past the transcript retention policy are removed hourly (P8-02).
  transcriptRetention: {
    ...(config.transcriptRetention ? { policy: config.transcriptRetention } : {}),
    intervalMs: TRANSCRIPT_RETENTION_INTERVAL_MS,
  },
  // Stewards' leftover processes (P4-14): attributed from the supervisor's process groups.
  processes: { groups: supervisor },
  // Dollar budgets (P8-01): the warning threshold.
  ...(config.budgets ? { budgets: config.budgets } : {}),
  // Agents' declarations (P9-04): the limits are read at every declaration, so the settings apply
  // live; a copy into a deliverables folder leaves the backups' reserve free (P9-06, decision 122).
  deliverables: {
    dataDir: config.dataDir,
    limits: () => declarationLimits(config),
    reserveBytes: () => config.backups?.reserveBytes,
  },
  // Managed runs (P9-08): through the same supervisor; the limits are read at every start.
  runs: { supervisor, settings: () => runSettings(config) },
  // Development: a test moves the clock a wait for a usage limit's reset is checked against.
  ...(harnessClock ? { usageLimits: { now: harnessClock.now } } : {}),
});
const { log, statuses, transcripts } = composed;
jobScripts?.attach(log.tables);
// Web Push (P7-04): follows the log from here on, so questions asked while agents resume are sent.
const push = createPush(db, config, {
  log: { info: (m) => console.log(m), warn: (m) => console.warn(m) },
});
push.service.start(log);
// Backups (P8-03): daily when the log is quiet, rotated; "Back up now" from the settings page.
const backups = new BackupService({
  db,
  dir: join(config.dataDir, BACKUP_DIR),
  ...(config.backups
    ? {
        schedule: (({ reserveBytes: _r, ...schedule }) => schedule)(config.backups),
        ...(config.backups.reserveBytes !== undefined
          ? { reserveBytes: config.backups.reserveBytes }
          : {}),
      }
    : {}),
  log: { info: (m) => console.log(m), warn: (m) => console.warn(m) },
});
// "Clear history" (P8-34): a `pre-clear` backup first (after any backup under way), refused while
// work it would remove still runs; afterwards the runtime forgets the removed agents.
const historyClear = new HistoryClearService({
  log,
  backup: async () => {
    await backups.idle();
    return backups.backupNow('pre-clear');
  },
  isLive: (agentId) =>
    composed.runtime.liveAgents().some((a) => a.id === agentId) ||
    composed.runnerOf(agentId) !== undefined ||
    supervisor.livePid(agentId) !== undefined,
  onCleared: (outcome) => {
    statuses.forget(outcome.agents);
    composed.workStates.rebuild(log.eventsSince(0, Number.MAX_SAFE_INTEGER));
    console.log(
      `History cleared: ${outcome.counts.projects} projects, ${outcome.counts.tasks} tasks, ` +
        `${outcome.counts.agents} agents, ${outcome.counts.events} events removed`,
    );
  },
});
// Opening on the Mac (P9-03): the IDE setting is read at each Open in IDE.
const opener = new Opener({ ideSetting: () => config.deliverables?.ide ?? 'auto' });
// The settings page (P25-01): caps and retention apply live through the runtime and the job.
const settings = new SettingsService({
  config,
  caps: composed.runtime.caps,
  archival: composed.archival,
  transcriptRetention: composed.transcriptRetention,
  budgets: composed.budgets,
  runtimes: () => adapters.map((a) => a.runtime),
  ides: opener,
});

// Shutdown is wired before anything is resumed or listening (P1-32): a signal during recovery
// or a failed listen still interrupts the agents and saves their sessions.
const server: { app?: ReturnType<typeof buildApp> } = {};
let promotions: PromotionFlow | undefined;
let shuttingDown = false;
// Every agent is stopped in parallel, each within the supervisor's grace + term periods; the
// deadline leaves room for that plus the flushes around it.
const SHUTDOWN_DEADLINE_MS = 10_000 + 5_000 + 10_000;
function shutdown(code: number): void {
  if (shuttingDown) return;
  shuttingDown = true;
  const deadline = setTimeout(() => {
    console.error('shutdown deadline reached: exiting');
    process.exit(1);
  }, SHUTDOWN_DEADLINE_MS);
  deadline.unref();
  // The promotion flow stops with the runtime: no card is carried out while agents are stopping.
  promotions?.stop();
  composed.jobs.stop();
  push.service.stop();
  backups.stop();
  // A backup being taken finishes (or fails) before the process exits, so no half copy is left.
  void Promise.all([
    composed.shutdown().catch((error) => console.error('[runtime] shutdown:', error)),
    backups.idle(),
  ])
    .then(() => supervisor.dispose())
    .catch((error) => console.error('[supervisor] dispose:', error))
    .then(() => server.app?.close())
    .catch((error) => console.error('[server] close:', error))
    .then(() => process.exit(code));
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) {
      console.error('second signal: exiting now');
      process.exit(1);
    }
    shutdown(0);
  });
}

// Promotion cards are carried out by the server once the user approves them (P2-12): the move,
// the new project's Waykeeper and the Steward hand-over. The flow starts after the Harmonizer
// (below), so cards approved before a restart find their supervisor running.
const startWaykeeper = async (input: {
  projectId: string;
  supervisorId: string;
  runtime: Parameters<typeof composed.startBrain>[1]['runtime'];
}) => {
  const runner = await composed.startBrain(waykeeperDefinition(), input);
  return { agentId: runner.agentId };
};

// The brains' definitions, before recovery (P2-16): an interrupted Harmonizer or Waykeeper comes
// back through its runner — tools, system prompt, mailbox — not as a bare session.
const hqRuntime = harmonizerRuntime(process.env['GALACTIC_HARMONIZER']);
mkdirSync(config.projectsRoot, { recursive: true });
const workspaces =
  composed.workspaces ??
  new Workspaces({ projectsRoot: config.projectsRoot, dataDir: config.dataDir });
const harmonizerDeps: HarmonizerDeps = {
  projectsRoot: workspaces.projectsRoot,
  checkPath: (path) => workspaces.checkPath(path),
  runtime: hqRuntime ?? (config.dev ? 'fake' : 'claude-sdk'),
  // `spawn_waykeeper` starts a Waykeeper brain (P2-10) for the approved project.
  startWaykeeper,
};
composed.defineBrains({
  harmonizer: () => harmonizerBrain(harmonizerDeps),
  waykeeper: () => waykeeperDefinition(),
});

// Runs the previous server life left live show as stopped (decision 130): what still carries
// their marker is stopped (`reconcile()` above took their groups), and none is started again.
if (composed.runs && !shuttingDown) {
  // The previous life's runs by their PID rows and launch intents: what escaped their groups is
  // found by the marker, even for a run whose `run.started` the crash never let it write.
  const rows = [...reconciled.dead, ...reconciled.orphans].flatMap((key) => {
    const runId = runIdOfKey(key);
    const row = runId !== undefined ? supervisor.processRecord(key) : undefined;
    return runId !== undefined && row ? [{ runId, intendedAt: row.startedAt }] : [];
  });
  const runs = await composed.runs.recover({ launches: [...rows, ...(launches.runs ?? [])] });
  if (runs.ended.length > 0) {
    console.log(
      `Runs: ${runs.ended.length} stopped by the restart` +
        (runs.stopped.length > 0 ? ` (pids ${runs.stopped.join(', ')} stopped)` : ''),
    );
  }
}
// Resume what the previous server life left running (SPEC decision 8): supervisors first.
const recovery = await composed.recover();
if (recovery.resumed.length + recovery.needAttention.length > 0) {
  console.log(
    `Recovered: ${recovery.resumed.length} agents resumed, ${recovery.needAttention.length} need attention`,
  );
}
// One detection pass over the active projects (P9-05, decision 119), after recovery and in the
// background, staggered: what changed in their folders while the server was down is listed.
if (composed.detection && !shuttingDown) {
  void composed.detection.detectAll().then((results) => {
    const changed = results.filter(
      (r) => r.added.length + r.updated.length + r.removed.length + r.restored.length > 0,
    ).length;
    if (changed > 0) console.log(`Deliverables: ${changed} project(s) changed since the last run`);
  });
}
// The panel's "Restart Harmonizer" (P5-06): on the last Harmonizer's runtime, else the boot one.
const restartHarmonizer = harmonizerRestarter(composed, {
  ...(hqRuntime ? { defaultRuntime: hqRuntime } : {}),
  cwd: workspaces.projectsRoot,
  deps: harmonizerDeps,
  onError,
});
const webDir = process.env['GALACTIC_WEB_DIR'];
// Phone access (P9-16): the status every client reads, the Mac's start / stop.
const gatewayRef: { clients?: () => { connected: number; lastSeenAt?: string } } = {};
const remote = new RemoteService({
  dataDir: config.dataDir,
  configPath: config.configPath,
  port: () => boundPort,
  remoteHost: config.remoteHost,
  remoteHostFromEnv: Boolean(process.env['GALACTIC_REMOTE_HOST']),
  remoteClients: () => gatewayRef.clients?.() ?? { connected: 0 },
  log: (line) => console.log(`[remote] ${line}`),
});
const app = buildApp({
  remote: {
    service: remote,
    // Turning phone access on or off from an agent's or a run's process is refused (P9-16 review).
    peer: agentPeerGuard({
      table: osProcessTable(),
      refusal:
        'Turning phone access on or off from an agent’s or a run’s process is refused: the user does it from the panel or the menu bar on the Mac.',
    }),
  },
  // Making or removing an "Allow similar" rule from an agent's or a run's process is refused (P9-17).
  rulesPeer: agentPeerGuard({
    table: osProcessTable(),
    refusal:
      'Making or removing an “Allow similar” rule from an agent’s or a run’s process is refused: the user does it from the panel.',
  }),
  // Answering a permission request or dismissing a question from one is refused too (P9-17 S4).
  answersPeer: agentPeerGuard({
    table: osProcessTable(),
    refusal:
      'Answering a permission request or dismissing a question from an agent’s or a run’s process is refused: the user answers from the panel or the menu bar.',
  }),
  config,
  log,
  statuses,
  transcripts,
  agyBridge,
  runtime: composed.runtime,
  commands: composed.commands,
  jobs: composed.jobs,
  ...(composed.processes ? { processes: composed.processes } : {}),
  settings,
  opener,
  push,
  storage: composed.storage,
  backups,
  historyClear: {
    service: historyClear,
    // Clearing from an agent's or a run's process is refused: only the user clears (P8-34).
    peer: agentPeerGuard({
      table: osProcessTable(),
      refusal:
        'Clearing the history from an agent’s or a run’s process is refused: the user does it from the settings on the Mac.',
    }),
  },
  ...(composed.deliverableCopies ? { deliverableCopies: composed.deliverableCopies } : {}),
  ...(composed.runs && composed.runOutput
    ? {
        runs: {
          service: composed.runs,
          output: composed.runOutput,
          // A start from an agent's or a run's process is refused (P9-12 review S3).
          peer: agentPeerGuard({ table: osProcessTable() }),
        },
      }
    : {}),
  // The panel's Rescan (P9-05): the same scan as after a merge, within its 10 s window.
  ...(composed.detection
    ? { rescanDeliverables: (id: string) => composed.detection!.detectProject(id) }
    : {}),
  restartHarmonizer: async () => {
    const hq = await restartHarmonizer();
    console.log(
      `Harmonizer restarted by the user (${hq.agentId})` +
        (hq.replaced ? `, replacing ${hq.replaced}` : ''),
    );
    return hq;
  },
  scenarios: () => fake.scenarioNames(),
  // The scene harness's real folders and Stewards' declarations (development only, P9-12).
  harness: {
    workspaces,
    // Real brains on the fake runtime that a test drives (P8-21, `/dev/harness/brains/*`).
    brains: harnessBrains({
      log,
      commands: composed.commands,
      workspaces,
      liveAgents: () => composed.runtime.liveAgents(),
      startWaykeeper,
      runnerOf: (id) => composed.runnerOf(id),
    }),
    // A job's run now, its Steward following a test's script, and a scheduler tick (P10-08).
    ...(jobScripts
      ? {
          jobs: harnessJobs({
            log,
            scheduler: composed.jobs,
            scripts: jobScripts,
            commands: composed.commands,
          }),
        }
      : {}),
    ...(jobScripts && harnessClock
      ? {
          stewards: harnessStewards({
            log,
            scripts: jobScripts,
            clock: harnessClock,
            limits: composed.usageLimits,
          }),
        }
      : {}),
    ...(composed.deliverables
      ? {
          deliverables: {
            declare: (agentId, target, input) =>
              composed.deliverables!.declare(agentId, target, {
                kind: input.kind,
                title: input.title,
                ...(input.path !== undefined ? { path: input.path } : {}),
                ...(input.command !== undefined ? { command: input.command } : {}),
                ...(input.url !== undefined ? { url: input.url } : {}),
                ...(input.description !== undefined ? { description: input.description } : {}),
              }),
          },
        }
      : {}),
  },
  logger: process.env['GALACTIC_LOG'] !== 'silent',
  ...(webDir ? { webDir } : {}),
});

server.app = app;
gatewayRef.clients = () => app.gateway.remoteClients();

if (tokenGenerated) {
  console.log(`Token generated and stored in ${config.configPath}`);
}
try {
  const port = await app.listen();
  boundPort = port;
  dataLock.update({ port, host: config.host });
  // The first check waits for the server to be up; a backup already due runs once the log is quiet.
  backups.start(BACKUP_CHECK_INTERVAL_MS);
  // `galactic start` watches for this line to print its banner and open the browser.
  console.log(`GalacticAgents Mission Control listening on http://${config.host}:${port}`);
} catch (error) {
  console.error('[server] listen:', error instanceof Error ? error.message : error);
  shutdown(1);
}

// The Harmonizer starts with the application and is idle otherwise (SPEC §2.1, P2-08). One at a
// time (decision 32): one that recovery resumed is left running.
if (hqRuntime && !shuttingDown) {
  try {
    const hq = await startHarmonizer(composed, {
      runtime: hqRuntime,
      cwd: workspaces.projectsRoot,
      deps: harmonizerDeps,
    });
    console.log(
      hq.status === 'started'
        ? `Harmonizer started on ${hqRuntime} (${hq.agentId})` +
            (hq.replaced ? `, replacing ${hq.replaced} (another runtime)` : '')
        : `Harmonizer resumed on ${hqRuntime} (${hq.agentId})`,
    );
  } catch (error) {
    console.error('[harmonizer] start:', error instanceof Error ? error.message : error);
  }
  // From now on a Harmonizer that ends (other than by the user's stop) is replaced (P2-16).
  if (!shuttingDown) {
    composed.keepHarmonizer(async () => {
      const hq = await startHarmonizer(composed, {
        runtime: hqRuntime,
        cwd: workspaces.projectsRoot,
        deps: harmonizerDeps,
      });
      if (hq.status === 'started') console.log(`Harmonizer restarted (${hq.agentId})`);
    });
  }
}
// The Harmonizer tells the user what the restart recovered (SPEC §5: "recovered: N resumed, M need
// attention"), in its chat.
if (!shuttingDown) composed.announceRecovery(recovery);

// After recovery and the Harmonizer: a resumed Waykeeper is found running instead of doubled, an
// approved card left unrecorded is carried out under a running Harmonizer, and the Stewards of
// cards still waiting for the user are paused again (a pause does not survive a restart).
if (!shuttingDown) {
  promotions = new PromotionFlow({
    log,
    commands: composed.commands,
    liveAgents: () => composed.runtime.liveAgents(),
    startWaykeeper,
    onError,
  }).start();
  // Recurring jobs (P10-04): after recovery (a run cut short by the restart is recorded
  // interrupted, its Steward not resumed) and the Harmonizer; the first tick catches up at once.
  composed.jobs.start(JOB_TICK_MS);
  // Usage limits (P11-07): after recovery too, so a wait whose reset passed while Mission Control
  // was down restarts its Steward after the supervisors are back and the interrupted ones known.
  composed.usageLimits.start();
}
