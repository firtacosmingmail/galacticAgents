import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setGlobalDefaultPolicy } from '../domain/permissions.js';
import { loadConfig } from './config.js';
import {
  DEFAULT_DECLARATION_LIMITS,
  DEFAULT_RUN_SETTINGS,
  SettingsPatch,
  type TranscriptRetention as TranscriptRetentionPolicy,
} from '@galactic/protocol';
import type { TranscriptRetention } from '../runtime/transcript-retention.js';
import {
  SettingsError,
  SettingsService,
  declarationLimits,
  runSettings,
  writableFor,
} from './settings.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  setGlobalDefaultPolicy(null);
});
const temp = (prefix: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
};

/** A fresh data dir with a loaded config, and a fake home beside it. */
function setup() {
  const home = temp('galactic-home-');
  const dataDir = join(home, '.galactic');
  const env = { GALACTIC_HOME: dataDir } as NodeJS.ProcessEnv;
  const { config } = loadConfig(env);
  const settings = new SettingsService({ config, home });
  const file = () => JSON.parse(readFileSync(config.configPath, 'utf8')) as Record<string, unknown>;
  return { home, dataDir, env, config, settings, file };
}
const local = { origin: 'local' as const };
/** The environment that loads `config` again (its data folder). */
const setupEnv = (config: { dataDir: string }) =>
  ({ GALACTIC_HOME: config.dataDir }) as NodeJS.ProcessEnv;
const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof SettingsError) return { code: error.code, message: error.message };
    throw error;
  }
  return undefined;
};

describe('SettingsService (P25-01)', () => {
  it('saves the cleaned projects root, so the next start still loads the config', () => {
    const { env, settings, file } = setup();
    const target = join(temp('galactic-root-'), 'x');
    const res = settings.update({ projectsRoot: `  ${target}/ ` }, local);
    expect(res.settings.projectsRoot).toBe(target);
    expect(file()['projectsRoot']).toBe(target);
    expect(loadConfig(env).config.projectsRoot).toBe(target); // the restart works
  });

  it('refuses a projects root a workspace could not be either (decision 27)', () => {
    const { home, dataDir, settings, file } = setup();
    const before = file();
    const outside = temp('galactic-link-');
    const link = join(outside, 'to-data');
    symlinkSync(dataDir, link);
    mkdirSync(join(home, 'etc-like'));
    for (const [path, why] of [
      ['/', /cannot be \//],
      [home, /home directory/],
      [dataDir, /data directory/],
      [join(dataDir, 'projects'), /data directory/],
      [link, /data directory/], // through a symlink
      [join(link, 'inside'), /data directory/],
    ] as const) {
      const r = refusal(() => settings.update({ projectsRoot: path }, local));
      expect(r?.code, path).toBe('invalid');
      expect(r?.message, path).toMatch(why);
    }
    expect(file()).toEqual(before);
    // A folder in the home directory is fine.
    expect(
      settings.update({ projectsRoot: join(home, 'etc-like') }, local).settings.projectsRoot,
    ).toBe(join(home, 'etc-like'));
  });

  it('refuses `~` itself as the projects root', () => {
    const dataDir = join(temp('galactic-data-'), 'd');
    const { config } = loadConfig({ GALACTIC_HOME: dataDir } as NodeJS.ProcessEnv);
    const settings = new SettingsService({ config });
    expect(refusal(() => settings.update({ projectsRoot: '~' }, local))?.message).toMatch(
      /home directory/,
    );
  });

  it('the app name can be changed from a remote client too (decision 167, P8-30)', () => {
    const { config, settings, file } = setup();
    for (const write of [{ origin: 'remote' as const }, {}]) {
      const res = settings.update({ appName: 'Phone name' }, write);
      expect(res.settings.appName).toBe('Phone name');
      expect(config.appName).toBe('Phone name');
      expect(file()['appName']).toBe('Phone name');
      expect(settings.update({ appName: null }, write).settings.appName).toBeUndefined();
    }
    // Together with a field a remote client may not change, the whole patch is refused.
    const r = refusal(() =>
      settings.update({ appName: 'X', retentionDays: 3 }, { origin: 'remote' }),
    );
    expect(r?.code).toBe('remote_settings');
    expect(config.appName).toBeUndefined();
  });

  it('a remote or unknown-origin request may only change the tier and tighten the policy (decision 51)', () => {
    const { settings, file } = setup();
    const before = file();
    const root = temp('galactic-root-');
    for (const patch of [
      { caps: { maxConcurrentAgents: 64 } },
      { caps: { maxSpawnsPerHour: 10_000 } },
      { caps: { maxToolCalls: 100_000 } },
      { caps: { maxWallClockMs: 60_000 } }, // even a stricter cap: settings are local-only
      { retentionDays: 0.0001 },
      { stewardsLoadUserSettings: true },
      { projectsRoot: root },
      { qualityTier: 'mobile' as const, retentionDays: 3 }, // one refused field refuses all
    ]) {
      for (const write of [{ origin: 'remote' as const }, {}]) {
        const r = refusal(() => settings.update(patch, write));
        expect(r?.code, JSON.stringify([patch, write])).toBe('remote_settings');
      }
    }
    expect(file()).toEqual(before);

    const tier = settings.update({ qualityTier: 'balanced' }, { origin: 'remote' });
    expect(tier.settings.qualityTier).toBe('balanced');
    const policy = settings.update(
      { defaultPermissionPolicy: { rules: { push: 'allow', network: 'deny' } } },
      { origin: 'remote' },
    );
    expect(policy.floored).toBe(true);
    expect(policy.settings.defaultPermissionPolicy.rules).toMatchObject({
      push: 'ask',
      network: 'deny',
    });
    // `autoApproveRemote` lifts the rule.
    const trusted = settings.update(
      { caps: { maxConcurrentAgents: 8 } },
      { origin: 'remote', autoApproveRemote: true },
    );
    expect(trusted.settings.caps.maxConcurrentAgents).toBe(8);
  });

  it('saves and applies the budget warning threshold, locally only (P8-01)', () => {
    const home = temp('galactic-home-');
    const env = { GALACTIC_HOME: join(home, '.galactic') } as NodeJS.ProcessEnv;
    const { config } = loadConfig(env);
    const watcher = { warnAtPercent: 80 };
    const settings = new SettingsService({ config, home, budgets: watcher });
    expect(settings.current().budgets).toEqual({ warnAtPercent: 80 });
    expect(refusal(() => settings.update({ budgets: { warnAtPercent: 50 } }, {}))?.code).toBe(
      'remote_settings',
    );
    const res = settings.update({ budgets: { warnAtPercent: 65 } }, local);
    expect(res.settings.budgets).toEqual({ warnAtPercent: 65 });
    expect(watcher.warnAtPercent).toBe(65);
    expect(loadConfig(env).config.budgets).toEqual({ warnAtPercent: 65 }); // the restart keeps it
    // The environment decides it: read-only in the panel.
    const locked = loadConfig({ ...env, GALACTIC_BUDGET_WARN_PERCENT: '90' }).config;
    expect(locked.budgets).toEqual({ warnAtPercent: 90 });
    expect(locked.envOverrides).toContain('budgets');
    expect(() => loadConfig({ ...env, GALACTIC_BUDGET_WARN_PERCENT: '0' })).toThrow(
      /budget warning threshold/,
    );
  });

  it("brains' MCP servers: default waykeepers, saved locally only, applied at the next start", () => {
    const { env, config, settings, file } = setup();
    expect(settings.current().brainUserMcp).toBe('waykeepers');
    expect(settings.response().restartRequired).toEqual([]);
    expect(refusal(() => settings.update({ brainUserMcp: 'all' }, {}))?.code).toBe(
      'remote_settings',
    );
    const res = settings.update({ brainUserMcp: 'all' }, local);
    expect(res.settings.brainUserMcp).toBe('all');
    expect(res.restartRequired).toEqual(['brainUserMcp']); // the adapter reads it at start
    expect(file()['brainUserMcp']).toBe('all');
    expect(loadConfig(env).config.brainUserMcp).toBe('all'); // the restart keeps it
    expect(settings.update({ brainUserMcp: 'waykeepers' }, local).restartRequired).toEqual([]);
    writeFileSync(config.configPath, JSON.stringify({ ...file(), brainUserMcp: 'everyone' }));
    expect(() => loadConfig(env)).toThrow();
  });

  it('the app name: default absent, saved, applied live, null clears (P8-26)', () => {
    const { env, config, settings, file } = setup();
    expect(settings.current().appName).toBeUndefined();
    const res = settings.update(SettingsPatch.parse({ appName: '  Mission  ' }), local);
    expect(res.settings.appName).toBe('Mission'); // trimmed by the protocol
    expect(res.restartRequired).toEqual([]);
    expect(config.appName).toBe('Mission'); // the next page load reads it
    expect(file()['appName']).toBe('Mission');
    expect(loadConfig(env).config.appName).toBe('Mission'); // the restart keeps it
    const cleared = settings.update({ appName: null }, local);
    expect(cleared.settings.appName).toBeUndefined();
    expect(config.appName).toBeUndefined();
    expect('appName' in file()).toBe(false);
    for (const bad of ['', '   ', 'a'.repeat(31), 'two\nlines']) {
      expect(SettingsPatch.safeParse({ appName: bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('reports a hand-edited first-run marker as a timestamp, still done (P25-08)', () => {
    const { config, settings } = setup();
    config.setupCompletedAt = '2026-10-01';
    expect(settings.response().setupCompletedAt).toBe('2026-10-01T00:00:00.000Z');
    config.setupCompletedAt = 'yesterday';
    expect(settings.response().setupCompletedAt).toBe('1970-01-01T00:00:00.000Z');
    config.setupCompletedAt = '2026-10-02T10:00:00.000Z';
    expect(settings.response().setupCompletedAt).toBe('2026-10-02T10:00:00.000Z');
  });

  it('decides what a client may write as the patch does (P25-08)', () => {
    expect(writableFor({ origin: 'local' })).toBe('all');
    expect(writableFor({ origin: 'remote' })).toBe('limited');
    expect(writableFor({})).toBe('limited'); // unknown origin fails closed
    expect(writableFor({ origin: 'remote', autoApproveRemote: true })).toBe('all');
  });
});

describe('transcript retention settings (P8-02)', () => {
  it('defaults, saves key by key, applies live and survives a restart', () => {
    const { env, config, home, file } = setup();
    const job = { policy: { maxAgeDays: 90, archivedDays: 30 } as TranscriptRetentionPolicy };
    const settings = new SettingsService({
      config,
      home,
      transcriptRetention: job as unknown as TranscriptRetention,
    });
    expect(settings.current().transcriptRetention).toEqual({ maxAgeDays: 90, archivedDays: 30 });
    const res = settings.update({ transcriptRetention: { maxAgeDays: null } }, local);
    expect(res.settings.transcriptRetention).toEqual({ maxAgeDays: null, archivedDays: 30 });
    expect(job.policy).toEqual({ maxAgeDays: null, archivedDays: 30 });
    expect(file()['transcriptRetention']).toEqual({ maxAgeDays: null, archivedDays: 30 });
    expect(loadConfig(env).config.transcriptRetention).toEqual({
      maxAgeDays: null,
      archivedDays: 30,
    });
  });

  it('is changed only from this machine (decisions 51, 90)', () => {
    const { settings, file } = setup();
    const before = file();
    const r = refusal(() =>
      settings.update({ transcriptRetention: { archivedDays: 1 } }, { origin: 'remote' }),
    );
    expect(r?.code).toBe('remote_settings');
    expect(file()).toEqual(before);
    expect(
      settings.update(
        { transcriptRetention: { archivedDays: 1 } },
        { origin: 'remote', autoApproveRemote: true },
      ).settings.transcriptRetention,
    ).toEqual({ maxAgeDays: 90, archivedDays: 1 });
  });

  it('takes whole days from 1, or null (P8-02 review)', () => {
    const { settings, file } = setup();
    const before = file();
    for (const bad of [{ archivedDays: 0 }, { maxAgeDays: 0.5 }, { maxAgeDays: -1 }]) {
      expect(refusal(() => settings.update({ transcriptRetention: bad }, local))).toBeDefined();
    }
    expect(file()).toEqual(before);
  });

  it('sets the default provider live, to a registered provider only (P11-03)', () => {
    const home = temp('galactic-home-');
    const { config } = loadConfig({ GALACTIC_HOME: join(home, '.galactic') } as NodeJS.ProcessEnv);
    const settings = new SettingsService({
      config,
      home,
      runtimes: () => ['fake', 'claude-sdk', 'codex'],
    });
    const file = () =>
      JSON.parse(readFileSync(config.configPath, 'utf8')) as Record<string, unknown>;
    expect(settings.current().defaultProvider).toBeUndefined();
    expect(settings.update({ defaultProvider: 'chatgpt' }, local).settings.defaultProvider).toBe(
      'chatgpt',
    );
    expect(config.defaultProvider).toBe('chatgpt'); // live: read at every Steward spawn
    expect(file()['defaultProvider']).toBe('chatgpt');
    expect(settings.response().restartRequired).toEqual([]);
    expect(refusal(() => settings.update({ defaultProvider: 'gemini' }, local))).toMatchObject({
      code: 'invalid',
      message: expect.stringMatching(/Gemini is not set up on this server/),
    });
    expect(
      refusal(() => settings.update({ defaultProvider: 'claude' }, { origin: 'remote' })),
    ).toMatchObject({ code: 'remote_settings' });
    expect(
      settings.update({ defaultProvider: null }, local).settings.defaultProvider,
    ).toBeUndefined();
    expect(config.defaultProvider).toBeUndefined();
    expect(file()).not.toHaveProperty('defaultProvider');
  });

  it('a providers.gemini.model patch persists and null clears it (P11-03)', () => {
    const { config, settings, file } = setup();
    const set = settings.update(
      {
        providers: { gemini: { model: 'gemini-3.8-flash-high' }, chatgpt: { model: 'gpt-6-luna' } },
      },
      local,
    );
    expect(set.settings.providers).toEqual({
      gemini: { model: 'gemini-3.8-flash-high' },
      chatgpt: { model: 'gpt-6-luna' },
    });
    expect(config.providers?.gemini?.model).toBe('gemini-3.8-flash-high');
    expect(file()['providers']).toEqual({
      gemini: { model: 'gemini-3.8-flash-high' },
      chatgpt: { model: 'gpt-6-luna' },
    });
    // Merged provider by provider; `null` clears one model and keeps the others.
    const cleared = settings.update({ providers: { gemini: { model: null } } }, local);
    expect(cleared.settings.providers).toEqual({ chatgpt: { model: 'gpt-6-luna' } });
    expect(config.providers).toEqual({ chatgpt: { model: 'gpt-6-luna' } });
    expect(file()['providers']).toEqual({ chatgpt: { model: 'gpt-6-luna' } });
    // The next start reads them back.
    expect(
      new SettingsService({ config: loadConfig(setupEnv(config)).config }).current().providers,
    ).toEqual({ chatgpt: { model: 'gpt-6-luna' } });
  });

  it('upgrades a stored stewardRuntime and drops the key at the next write (P11-03)', () => {
    const home = temp('galactic-home-');
    const dataDir = join(home, '.galactic');
    const env = { GALACTIC_HOME: dataDir } as NodeJS.ProcessEnv;
    loadConfig(env); // writes the token
    const path = join(dataDir, 'config.json');
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...raw, stewardRuntime: 'codex' }));
    const loaded = loadConfig(env);
    expect(loaded.config.defaultProvider).toBe('chatgpt');
    expect(loaded.config).not.toHaveProperty('stewardRuntime');
    const settings = new SettingsService({ config: loaded.config, home });
    expect(settings.current().defaultProvider).toBe('chatgpt');
    expect(settings.current()).not.toHaveProperty('stewardRuntime');
    // The protocol no longer knows the key: a patch of it fails validation (P11-09).
    expect(SettingsPatch.safeParse({ stewardRuntime: 'acp' }).success).toBe(false);
    const after = settings.update({ qualityTier: 'mobile' }, local);
    expect(after.settings.defaultProvider).toBe('chatgpt');
    // The next write drops the old key and keeps what it became.
    const file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    expect(file).not.toHaveProperty('stewardRuntime');
    expect(file['defaultProvider']).toBe('chatgpt');
    expect(file['qualityTier']).toBe('mobile');
  });
});

describe('the IDE setting (P9-03; decision 127)', () => {
  function withIdes(installed: readonly string[] | undefined, supported = true) {
    const s = setup();
    const settings = new SettingsService({
      config: s.config,
      home: s.home,
      ides: { supported, installedBundleIds: () => installed },
    });
    return { ...s, settings };
  }

  it('defaults to auto, saves an installed IDE, applies it live and survives a restart', () => {
    const { env, config, settings, file } = withIdes([
      'com.jetbrains.WebStorm',
      'com.microsoft.VSCode',
    ]);
    expect(settings.current().deliverables).toEqual({
      ide: 'auto',
      declarations: DEFAULT_DECLARATION_LIMITS,
      runs: DEFAULT_RUN_SETTINGS,
    });
    const res = settings.update({ deliverables: { ide: 'com.microsoft.VSCode' } }, local);
    expect(res.settings.deliverables?.ide).toBe('com.microsoft.VSCode');
    expect(config.deliverables?.ide).toBe('com.microsoft.VSCode'); // the opener reads it live
    expect(file()['deliverables']).toEqual({ ide: 'com.microsoft.VSCode' });
    expect(loadConfig(env).config.deliverables?.ide).toBe('com.microsoft.VSCode');
    expect(
      settings.update({ deliverables: { ide: 'auto' } }, local).settings.deliverables?.ide,
    ).toBe('auto');
    expect(file()['deliverables']).toEqual({ ide: 'auto' });
  });

  it('refuses a bundle id that is not a detected IDE, writing nothing', () => {
    const { settings, file } = withIdes(['com.jetbrains.WebStorm']);
    const before = file();
    for (const ide of ['com.microsoft.VSCode', 'com.apple.Terminal']) {
      const r = refusal(() => settings.update({ deliverables: { ide } }, local));
      expect(r?.code).toBe('invalid');
      expect(r?.message).toMatch(/not an IDE installed on this Mac \(installed: com\.jetbrains/);
    }
    expect(file()).toEqual(before);
    // Without a detection (or an opener) only auto is accepted.
    const none = withIdes(undefined).settings;
    const webstorm = { deliverables: { ide: 'com.jetbrains.WebStorm' } };
    expect(refusal(() => none.update(webstorm, local))?.code).toBe('invalid');
    expect(none.update({ deliverables: { ide: 'auto' } }, local).settings.deliverables?.ide).toBe(
      'auto',
    );
  });

  it('cannot be changed off macOS', () => {
    const { settings } = withIdes([], false);
    const webstorm = { deliverables: { ide: 'com.jetbrains.WebStorm' } };
    expect(refusal(() => settings.update(webstorm, local))?.message).toMatch(
      /does not run on a Mac/,
    );
  });

  it('is changed only from this machine unless autoApproveRemote (decisions 51, 131)', () => {
    const { settings, file } = withIdes(['com.jetbrains.WebStorm']);
    const before = file();
    const patch = { deliverables: { ide: 'com.jetbrains.WebStorm' } };
    for (const write of [{ origin: 'remote' as const }, {}]) {
      expect(refusal(() => settings.update(patch, write))?.code).toBe('remote_settings');
    }
    expect(file()).toEqual(before);
    const trusted = settings.update(patch, { origin: 'remote', autoApproveRemote: true });
    expect(trusted.settings.deliverables?.ide).toBe('com.jetbrains.WebStorm');
  });
});

describe('the declaration limits (P9-04; decision 120)', () => {
  it('default to decision 120, merge key by key, apply live, survive a restart and keep the IDE', () => {
    const { env, config, home, file } = setup();
    const settings = new SettingsService({ config, home });
    expect(declarationLimits(config)).toEqual(DEFAULT_DECLARATION_LIMITS);
    const res = settings.update({ deliverables: { declarations: { perTask: 3 } } }, local);
    expect(res.settings.deliverables).toEqual({
      ide: 'auto',
      declarations: { ...DEFAULT_DECLARATION_LIMITS, perTask: 3 },
      runs: DEFAULT_RUN_SETTINGS,
    });
    // Live: the service reads `declarationLimits(config)` at every declaration.
    expect(declarationLimits(config).perTask).toBe(3);
    settings.update({ deliverables: { declarations: { perAgentPerHour: 5 } } }, local);
    expect(declarationLimits(config)).toMatchObject({ perTask: 3, perAgentPerHour: 5 });
    expect(file()['deliverables']).toMatchObject({
      declarations: { perTask: 3, perAgentPerHour: 5 },
    });
    expect(declarationLimits(loadConfig(env).config)).toMatchObject({
      perTask: 3,
      perAgentPerHour: 5,
      perProject: 200,
    });
    expect(
      new SettingsService({ config: loadConfig(env).config, home }).current().deliverables,
    ).toEqual({
      ide: 'auto',
      declarations: { ...DEFAULT_DECLARATION_LIMITS, perTask: 3, perAgentPerHour: 5 },
      runs: DEFAULT_RUN_SETTINGS,
    });
  });

  it('are changed only from this machine unless autoApproveRemote', () => {
    const { config, home, file } = setup();
    const settings = new SettingsService({ config, home });
    const before = file();
    const patch = { deliverables: { declarations: { perTask: 1 } } };
    expect(refusal(() => settings.update(patch, { origin: 'remote' }))?.code).toBe(
      'remote_settings',
    );
    expect(file()).toEqual(before);
    expect(declarationLimits(config).perTask).toBe(50);
  });
});

describe('the managed runs (P9-08; decision 130)', () => {
  it('default to decision 130, merge key by key (output too), apply live and survive a restart', () => {
    const { env, config, home, file } = setup();
    const settings = new SettingsService({ config, home });
    expect(runSettings(config)).toEqual(DEFAULT_RUN_SETTINGS);
    settings.update({ deliverables: { declarations: { perTask: 3 } } }, local);
    const res = settings.update(
      { deliverables: { runs: { maxConcurrent: 2, output: { keepRuns: 3 } } } },
      local,
    );
    expect(res.settings.deliverables?.runs).toEqual({
      maxConcurrent: 2,
      output: { ...DEFAULT_RUN_SETTINGS.output, keepRuns: 3 },
    });
    // The declarations set before stay.
    expect(res.settings.deliverables?.declarations?.perTask).toBe(3);
    // Live: `RunService` reads `runSettings(config)` at every start.
    expect(runSettings(config).maxConcurrent).toBe(2);
    settings.update({ deliverables: { runs: { output: { maxAgeDays: 7 } } } }, local);
    expect(runSettings(config).output).toEqual({
      maxBytesPerRun: 2 * 1024 * 1024,
      keepRuns: 3,
      maxAgeDays: 7,
    });
    expect(file()['deliverables']).toMatchObject({
      runs: { maxConcurrent: 2, output: { keepRuns: 3, maxAgeDays: 7 } },
    });
    expect(runSettings(loadConfig(env).config)).toEqual({
      maxConcurrent: 2,
      output: { maxBytesPerRun: 2 * 1024 * 1024, keepRuns: 3, maxAgeDays: 7 },
    });
  });

  it('refuse a value out of range and a remote write without autoApproveRemote', () => {
    const { config, home, file } = setup();
    const settings = new SettingsService({ config, home });
    const before = file();
    expect(SettingsPatch.safeParse({ deliverables: { runs: { maxConcurrent: 0 } } }).success).toBe(
      false,
    );
    const patch = { deliverables: { runs: { maxConcurrent: 8 } } };
    expect(refusal(() => settings.update(patch, { origin: 'remote' }))?.code).toBe(
      'remote_settings',
    );
    expect(file()).toEqual(before);
    expect(runSettings(config).maxConcurrent).toBe(4);
    expect(
      settings.update(patch, { origin: 'remote', autoApproveRemote: true }).settings.deliverables
        ?.runs?.maxConcurrent,
    ).toBe(8);
  });
});
