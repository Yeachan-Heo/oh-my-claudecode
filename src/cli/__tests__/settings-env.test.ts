/**
 * Switches read from the user's settings.json by the `omc` commands (settings-env.ts).
 *
 * The registry is replaced by one invented feature, so the tests use invented variable names only.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { FeatureEntry, SettingEntry } from '../../features/feature-panel/types.js';
import { loadedBySettings, REGISTRY } from '../../features/feature-panel/registry.js';
import { resolveHeadroomLaunch } from '../commands/headroom.js';
import { readContainerTeamConfig } from '../../team/container-launch.js';

type SettingsEnvModule = typeof import('../settings-env.js');
type ProfileModule = typeof import('../commands/profile.js');

const SWITCH = 'OMC_INVENTED_CLI_SWITCH';

const feature: FeatureEntry = {
  id: 'invented-cli-feature',
  group: 'planning',
  title: 'Invented feature',
  summary: 'A switch that exists only in these tests.',
  switch: { kind: 'env', env: SWITCH, on: '1', off: '0' },
  whenUnset: { state: 'off' },
  effects: [],
  surface: 'cli',
  needs: [],
  docs: 'docs/INVENTED.md',
};

let root = '';
let settingsEnv: SettingsEnvModule;
let profile: ProfileModule;

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-settings-env-')));
  // Importing the module loads the real settings.json unless the skip flag is set; the tests load their own files.
  vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
  settingsEnv = await import('../settings-env.js');
  profile = await import('../commands/profile.js');
  vi.unstubAllEnvs();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A config directory whose settings.json holds `content` (an object is written as JSON, a string as it is). */
function configDir(name: string, content: unknown): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'settings.json'), typeof content === 'string' ? content : JSON.stringify(content));
  return dir;
}

function load(
  env: NodeJS.ProcessEnv,
  dir: string,
  reportError = vi.fn(),
  argv: readonly string[] = ['node', 'omc', 'status'],
): Map<string, string> {
  return settingsEnv.loadSettingsSwitches({ env, argv, configDir: dir, features: [feature], settings: [], reportError });
}

describe('settings.json switches of the omc commands', () => {
  it('a value the shell sets wins, also "0" and an empty string', () => {
    const dir = configDir('shell-wins', { env: { [SWITCH]: '1' } });
    for (const shell of ['1', '0', '']) {
      const env: NodeJS.ProcessEnv = { [SWITCH]: shell };
      expect(load(env, dir).has(SWITCH)).toBe(false);
      expect(env[SWITCH]).toBe(shell);
    }
    // Control: with the shell unset, the file value is set.
    const unset: NodeJS.ProcessEnv = {};
    expect(load(unset, dir).get(SWITCH)).toBe('1');
    expect(unset[SWITCH]).toBe('1');
  });

  it('a broken settings.json prints one fixed line and the command goes on', () => {
    const dir = configDir('broken', '{ "env": ');
    const reportError = vi.fn();
    const env: NodeJS.ProcessEnv = {};
    const loaded = load(env, dir, reportError);
    expect(loaded.size).toBe(0);
    expect(env[SWITCH]).toBeUndefined();
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError).toHaveBeenCalledWith(`settings.json is not valid JSON: ${join(dir, 'settings.json')}`);
  });

  it('a project file switches nothing on', () => {
    // Only the user's config dir is read. A project's .claude files that set the switch change nothing.
    const user = configDir('project-user', {});
    const project = join(root, 'project-repo');
    mkdirSync(join(project, '.claude'), { recursive: true });
    const projectJson = JSON.stringify({ env: { [SWITCH]: '1' } });
    writeFileSync(join(project, '.claude', 'settings.json'), projectJson);
    writeFileSync(join(project, '.claude', 'settings.local.json'), projectJson);
    const env: NodeJS.ProcessEnv = {};
    expect(load(env, user).size).toBe(0);
    expect(env[SWITCH]).toBeUndefined();
  });

  it('a switch of the default folder does not reach profile X', () => {
    const defaultDir = configDir('default-folder', { env: { [SWITCH]: '1' } });
    const profileDir = join(root, 'profile-x');
    mkdirSync(profileDir, { recursive: true });
    const parentEnv: NodeJS.ProcessEnv = {};
    const loaded = load(parentEnv, defaultDir);
    // Control: the default folder's switch is loaded for omc itself.
    expect(loaded.get(SWITCH)).toBe('1');

    const setupEnv = profile.profileSetupEnv(profileDir, parentEnv, loaded);
    expect(setupEnv[SWITCH]).toBeUndefined();
    expect(setupEnv.CLAUDE_CONFIG_DIR).toBe(profileDir);

    // A value the shell sets is not removed.
    const shellEnv = profile.profileSetupEnv(profileDir, { [SWITCH]: '0' }, new Map());
    expect(shellEnv[SWITCH]).toBe('0');
  });

  it('nothing happens with OMC_CLI_SKIP_PARSE or when argv[2] starts with --hook=', () => {
    const dir = configDir('skip-or-hook', { env: { [SWITCH]: '1' } });
    // Control: the same file loads with a normal argument list.
    expect(load({}, dir).get(SWITCH)).toBe('1');

    const skipEnv: NodeJS.ProcessEnv = { OMC_CLI_SKIP_PARSE: '1' };
    expect(load(skipEnv, dir).size).toBe(0);
    expect(skipEnv[SWITCH]).toBeUndefined();

    const hookEnv: NodeJS.ProcessEnv = {};
    expect(load(hookEnv, dir, vi.fn(), ['node', 'omc', '--hook=stop-continuation']).size).toBe(0);
    expect(hookEnv[SWITCH]).toBeUndefined();

    // A broken file is not even read in those cases.
    const broken = configDir('skip-broken', '{ "env": ');
    const reportError = vi.fn();
    load({ OMC_CLI_SKIP_PARSE: '1' }, broken, reportError);
    load({}, broken, reportError, ['node', 'omc', '--hook=stop-continuation']);
    expect(reportError).not.toHaveBeenCalled();
  });

  it('under a service, a settings.json value the environment already holds is loaded, and a different one is not', () => {
    const dir = configDir('service-owned', { env: { OMC_INVENTED_SERVICE_TOKEN: 'token-1', OMC_INVENTED_SERVICE_OTHER: 'file-value' } });
    const env: NodeJS.ProcessEnv = {
      OMC_SERVICE: '1',
      OMC_SERVICE_NAME: 'wait',
      OMC_SERVICE_LAUNCHER: '/invented/launch.mjs',
      OMC_INVENTED_SERVICE_TOKEN: 'token-1',
      OMC_INVENTED_SERVICE_OTHER: 'shell-value',
    };
    const loaded = load(env, dir);
    expect(loaded.get('OMC_INVENTED_SERVICE_TOKEN')).toBe('token-1');
    expect(loaded.has('OMC_INVENTED_SERVICE_OTHER')).toBe(false);
    expect(loaded.get('OMC_SERVICE')).toBe('1');
    expect(loaded.get('OMC_SERVICE_NAME')).toBe('wait');
    expect(loaded.get('OMC_SERVICE_LAUNCHER')).toBe('/invented/launch.mjs');
    expect(env.OMC_INVENTED_SERVICE_OTHER).toBe('shell-value');

    // Control: outside a service the same equal value is not loaded.
    const plain: NodeJS.ProcessEnv = { OMC_INVENTED_SERVICE_TOKEN: 'token-1' };
    expect(load(plain, dir).has('OMC_INVENTED_SERVICE_TOKEN')).toBe(false);
  });

  it('the service command takes OMC_HOME from settings.json over the shell, and the other commands keep the shell value', () => {
    const dir = configDir('service-home', { env: { OMC_HOME: '/invented/from-settings' } });
    const service: NodeJS.ProcessEnv = { OMC_HOME: '/invented/from-shell' };
    expect(load(service, dir, vi.fn(), ['node', 'omc', 'service', 'install', 'wait']).has('OMC_HOME')).toBe(false);
    expect(service.OMC_HOME).toBe('/invented/from-settings');

    const wait: NodeJS.ProcessEnv = { OMC_HOME: '/invented/from-shell' };
    expect(load(wait, dir, vi.fn(), ['node', 'omc', 'wait']).has('OMC_HOME')).toBe(false);
    expect(wait.OMC_HOME).toBe('/invented/from-shell');
  });
});

describe('a settings.json that is not a regular file', () => {
  it.skipIf(process.platform === 'win32')('is reported and not read, so a FIFO does not block the command', () => {
    const dir = join(root, 'fifo-settings');
    mkdirSync(dir, { recursive: true });
    const fifo = join(dir, 'settings.json');
    execFileSync('mkfifo', [fifo]);
    // A writer that would unblock a read of the FIFO: with the fix nothing opens it, so the writer waits and is killed below.
    const writer = spawn('sh', ['-c', 'exec cat > "$1"', 'sh', fifo], { stdio: ['pipe', 'ignore', 'ignore'] });
    writer.stdin.end(JSON.stringify({ env: { [SWITCH]: '1' } }));
    try {
      const reportError = vi.fn();
      const env: NodeJS.ProcessEnv = {};
      const loaded = load(env, dir, reportError);
      expect(loaded.size).toBe(0);
      expect(env[SWITCH]).toBeUndefined();
      expect(reportError).toHaveBeenCalledWith(`settings.json could not be read: ${fifo}`);
    } finally {
      writer.kill();
    }
  });
});

/**
 * The variable and on/off values of a registry feature whose switch is an env variable, or a command with `env` (such as computer).
 * The name is read from the registry.
 */
function envSwitchOf(id: string): { env: string; on: string; off: string } {
  const sw = REGISTRY.features.find((feature) => feature.id === id)?.switch;
  if (sw?.kind === 'env') return { env: sw.env, on: sw.on, off: sw.off };
  if (sw?.kind === 'command' && sw.env !== undefined) return { env: sw.env.env, on: sw.env.on, off: sw.env.off };
  throw new Error(`${id} has no env switch`);
}

describe('registry switches that omc loads at start', () => {
  it('the ralph loop switch from the registry is loaded for omc ralph loop', () => {
    const ralph = envSwitchOf('ralph-loop');
    const argv = ['node', 'omc', 'ralph', 'loop'];
    const dir = configDir('registry-ralph', { env: { [ralph.env]: ralph.on } });
    const env: NodeJS.ProcessEnv = {};
    const loaded = settingsEnv.loadSettingsSwitches({
      env, argv, configDir: dir, features: REGISTRY.features, settings: REGISTRY.settings, reportError: vi.fn(),
    });
    expect(loaded.get(ralph.env)).toBe(ralph.on);
    expect(env[ralph.env]).toBe(ralph.on);

    // Control: a value the registry does not know is not loaded.
    const unknown = configDir('registry-ralph-unknown', { env: { [ralph.env]: 'not-a-known-value' } });
    const unknownLoaded = settingsEnv.loadSettingsSwitches({
      env: {}, argv, configDir: unknown, features: REGISTRY.features, settings: REGISTRY.settings, reportError: vi.fn(),
    });
    expect(unknownLoaded.has(ralph.env)).toBe(false);
  });

  it('the headroom switch from the registry reaches the headroom launch, and a shell value wins', async () => {
    const headroom = envSwitchOf('headroom');
    const argv = ['node', 'omc', 'launch', '--headroom'];
    const dir = configDir('registry-headroom', { env: { [headroom.env]: headroom.on } });
    // The launch reads the settings of CLAUDE_CONFIG_DIR and of the project: both are kept empty here.
    const claude = join(root, 'registry-headroom-claude');
    const project = join(root, 'registry-headroom-project');
    mkdirSync(claude, { recursive: true });
    mkdirSync(project, { recursive: true });
    vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
    try {
      const fromFile = settingsEnv.loadSettingsSwitches({
        env: {}, argv, configDir: dir, features: REGISTRY.features, settings: REGISTRY.settings, reportError: vi.fn(),
      });
      // The switch is on, so the launch passes its first refusal and stops at the missing API key.
      const launch = await resolveHeadroomLaunch(settingsEnv.withLoadedSwitches(Object.fromEntries(fromFile), {}), project);
      expect(launch).toMatchObject({ ok: false, message: expect.stringContaining('works only with an API key') });

      // A shell value wins over the file: the launch is refused for the switch itself.
      const shell: NodeJS.ProcessEnv = { [headroom.env]: '0' };
      const shellLoaded = settingsEnv.loadSettingsSwitches({
        env: shell, argv, configDir: dir, features: REGISTRY.features, settings: REGISTRY.settings, reportError: vi.fn(),
      });
      expect(shellLoaded.size).toBe(0);
      const refused = await resolveHeadroomLaunch(settingsEnv.withLoadedSwitches(Object.fromEntries(shellLoaded), shell), project);
      expect(refused).toEqual({ ok: false, message: '--headroom needs OMC_HEADROOM=1 in the environment.' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('the rtk-check switch from the registry is loaded for omc rtk-check, and a shell value wins', () => {
    const rtk = envSwitchOf('rtk-check');
    const argv = ['node', 'omc', 'rtk-check', 'git', 'status'];
    const dir = configDir('registry-rtk-check', { env: { [rtk.env]: rtk.on } });
    const env: NodeJS.ProcessEnv = {};
    const loaded = settingsEnv.loadSettingsSwitches({
      env, argv, configDir: dir, features: REGISTRY.features, settings: REGISTRY.settings, reportError: vi.fn(),
    });
    expect(loaded.get(rtk.env)).toBe(rtk.on);
    expect(env[rtk.env]).toBe(rtk.on);

    // Control: a value the registry does not know is not loaded.
    const unknown = configDir('registry-rtk-check-unknown', { env: { [rtk.env]: 'not-a-known-value' } });
    const unknownLoaded = settingsEnv.loadSettingsSwitches({
      env: {}, argv, configDir: unknown, features: REGISTRY.features, settings: REGISTRY.settings, reportError: vi.fn(),
    });
    expect(unknownLoaded.has(rtk.env)).toBe(false);

    // A shell value wins over the file, also the off value.
    const shell: NodeJS.ProcessEnv = { [rtk.env]: rtk.off };
    const shellLoaded = settingsEnv.loadSettingsSwitches({
      env: shell, argv, configDir: dir, features: REGISTRY.features, settings: REGISTRY.settings, reportError: vi.fn(),
    });
    expect(shellLoaded.has(rtk.env)).toBe(false);
    expect(shell[rtk.env]).toBe(rtk.off);
  });
});

describe('switches of the both surface and readByOmc values that omc loads at start', () => {
  const argv = ['node', 'omc', 'team', '1:claude', 'task'];
  const loadRegistry = (env: NodeJS.ProcessEnv, dir: string, reportError = vi.fn()): Map<string, string> =>
    settingsEnv.loadSettingsSwitches({ env, argv, configDir: dir, features: REGISTRY.features, settings: REGISTRY.settings, reportError });

  it.each(['team-pr-flow', 'security'])('loads the %s switch from settings.json, and a shell value wins', (id) => {
    const sw = envSwitchOf(id);
    const dir = configDir(`both-${id}`, { env: { [sw.env]: sw.on } });
    expect(loadRegistry({}, dir).get(sw.env)).toBe(sw.on);

    // Control: a value the registry does not know is not loaded.
    const unknown = configDir(`both-${id}-unknown`, { env: { [sw.env]: 'not-a-known-value' } });
    expect(loadRegistry({}, unknown).has(sw.env)).toBe(false);

    // A shell value wins over the file, also the off value.
    const shell: NodeJS.ProcessEnv = { [sw.env]: sw.off };
    expect(loadRegistry(shell, dir).has(sw.env)).toBe(false);
    expect(shell[sw.env]).toBe(sw.off);
  });

  it.each(['media-memory', 'voice-call', 'computer', 'acp', 'observations', 'task-journal', 'memory-recall', 'telegram', 'toolprune'])(
    'loads the %s switch, which the omc command refuses or misreports without it, from settings.json',
    (id) => {
      const sw = envSwitchOf(id);
      const dir = configDir(`session-now-both-${id}`, { env: { [sw.env]: sw.on } });
      expect(loadRegistry({}, dir).get(sw.env)).toBe(sw.on);
      const shell: NodeJS.ProcessEnv = { [sw.env]: sw.off };
      expect(loadRegistry(shell, dir).has(sw.env)).toBe(false);
      expect(shell[sw.env]).toBe(sw.off);
    },
  );

  it.each(['memory-guard', 'memory-publish', 'auto-memory', 'private-tags', 'secrets-helper', 'secrets-op', 'off-record'])(
    'loads the %s switch from settings.json now that its surface is both, and a shell value wins',
    (id) => {
      const sw = envSwitchOf(id);
      const dir = configDir(`both-moved-${id}`, { env: { [sw.env]: sw.on } });
      expect(loadRegistry({}, dir).get(sw.env)).toBe(sw.on);

      // Control: a value the registry does not know is not loaded.
      const unknown = configDir(`both-moved-${id}-unknown`, { env: { [sw.env]: 'not-a-known-value' } });
      expect(loadRegistry({}, unknown).has(sw.env)).toBe(false);

      // A shell value wins over the file, also the off value.
      const shell: NodeJS.ProcessEnv = { [sw.env]: sw.off };
      expect(loadRegistry(shell, dir).has(sw.env)).toBe(false);
      expect(shell[sw.env]).toBe(sw.off);
    },
  );

  it('does not load a token of a both feature from settings.json, since it is not a readByOmc value', () => {
    const dir = configDir('both-token', { env: { OMC_NOTION_TOKEN: 'ntn_invented_token' } });
    const env: NodeJS.ProcessEnv = {};
    expect(loadRegistry(env, dir).has('OMC_NOTION_TOKEN')).toBe(false);
    expect(env.OMC_NOTION_TOKEN).toBeUndefined();
  });

  it('loads the publish switch, its targets and its exclude list for omc memory publish from settings.json, but not the Notion token', () => {
    const values = {
      OMC_MEMORY_PUBLISH: '1',
      OMC_MEMORY_PUBLISH_GBRAIN: '1',
      OMC_GBRAIN_BIN: '/invented/bin/gbrain',
      OMC_GBRAIN_SLUG_PREFIX: 'invented',
      OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT: '/invented/vault',
      OMC_NOTION_DATABASE_ID: 'invented-database',
      OMC_MEMORY_PUBLISH_EXCLUDE: 'invented-project',
      OMC_MEMORY_CONFLICT_POLICY: 'newest_wins',
    };
    const dir = configDir('publish-drain', { env: { ...values, OMC_NOTION_TOKEN: 'ntn_invented_token' } });
    const env: NodeJS.ProcessEnv = {};
    const loaded = settingsEnv.loadSettingsSwitches({
      env, argv: ['node', 'omc', 'memory', 'publish', 'drain'], configDir: dir, features: REGISTRY.features, settings: REGISTRY.settings, reportError: vi.fn(),
    });
    expect(Object.fromEntries(loaded)).toEqual(values);
    expect(env).toMatchObject(values);
    expect(env.OMC_NOTION_TOKEN).toBeUndefined();
  });

  it('a shell value wins over the exclude list, and the vault from settings.json is still loaded', () => {
    const dir = configDir('publish-shell-wins', {
      env: { OMC_MEMORY_PUBLISH: '1', OMC_MEMORY_PUBLISH_EXCLUDE: 'invented-project', OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT: '/invented/vault' },
    });
    const shell: NodeJS.ProcessEnv = { OMC_MEMORY_PUBLISH_EXCLUDE: 'shell-project' };
    const loaded = loadRegistry(shell, dir);
    expect(loaded.get('OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT')).toBe('/invented/vault');
    expect(loaded.has('OMC_MEMORY_PUBLISH_EXCLUDE')).toBe(false);
    expect(shell.OMC_MEMORY_PUBLISH_EXCLUDE).toBe('shell-project');
  });

  it('loads the public boundary switch and its rules file from settings.json, and a shell value wins', () => {
    const dir = configDir('public-boundary', { env: { OMC_PUBLIC_BOUNDARY: '1', OMC_PUBLIC_BOUNDARY_CONFIG: '/invented/public-rules.json' } });
    const env: NodeJS.ProcessEnv = {};
    const loaded = loadRegistry(env, dir);
    expect(loaded.get('OMC_PUBLIC_BOUNDARY')).toBe('1');
    expect(loaded.get('OMC_PUBLIC_BOUNDARY_CONFIG')).toBe('/invented/public-rules.json');
    expect(env.OMC_PUBLIC_BOUNDARY).toBe('1');

    const shell: NodeJS.ProcessEnv = { OMC_PUBLIC_BOUNDARY: '0' };
    expect(loadRegistry(shell, dir).has('OMC_PUBLIC_BOUNDARY')).toBe(false);
    expect(shell.OMC_PUBLIC_BOUNDARY).toBe('0');
  });

  it.each(['preserve-dirty', 'auto-checkpoint'])('passes an opt-out of %s in settings.json on to the container of a team worker', (id) => {
    const sw = envSwitchOf(id);
    const env: NodeJS.ProcessEnv = { OMC_TEAM_CONTAINER_IMAGE: 'worker:1' };
    loadRegistry(env, configDir(`worker-opt-out-${id}`, { env: { [sw.env]: sw.off } }));
    expect(readContainerTeamConfig(env).envNames).toEqual([sw.env]);
  });

  it('loads the spend ceiling from settings.json for omc team, and a shell value wins', () => {
    // OMC_SPEND_CEILING_TOKENS is a manual switch of spend-ceiling; the others are values of the same feature.
    const tokens = 'OMC_SPEND_CEILING_TOKENS';
    const dir = configDir('spend-ceiling-settings', { env: { [tokens]: '1000', OMC_SPEND_LAUNCH_BOUND_TOKENS: '5000', OMC_PRICING_FILE: '/invented/pricing.json' } });
    const env: NodeJS.ProcessEnv = {};
    const loaded = loadRegistry(env, dir);
    expect(loaded.get(tokens)).toBe('1000');
    expect(loaded.get('OMC_SPEND_LAUNCH_BOUND_TOKENS')).toBe('5000');
    expect(loaded.get('OMC_PRICING_FILE')).toBe('/invented/pricing.json');
    expect(env[tokens]).toBe('1000');

    const shell: NodeJS.ProcessEnv = { [tokens]: '100000' };
    expect(loadRegistry(shell, dir).has(tokens)).toBe(false);
    expect(shell[tokens]).toBe('100000');
  });

  it('loads the permission option of team-read-guard in each of its values, and a shell value wins', () => {
    const name = 'OMC_TEAM_WORKER_PERMISSIONS';
    for (const value of ['guarded', 'probe', 'bypass']) {
      const dir = configDir(`permissions-${value}`, { env: { [name]: value } });
      expect(loadRegistry({}, dir).get(name)).toBe(value);
    }
    const dir = configDir('permissions-guarded-shell', { env: { [name]: 'guarded' } });
    const shell: NodeJS.ProcessEnv = { [name]: 'bypass' };
    expect(loadRegistry(shell, dir).has(name)).toBe(false);
    expect(shell[name]).toBe('bypass');
  });

  it('loads OMC_RTK_CHECK from settings.json, the switch of omc rtk-check, and a shell value wins', () => {
    const name = 'OMC_RTK_CHECK';
    const dir = configDir('rtk-check-on', { env: { [name]: '1' } });
    const env: NodeJS.ProcessEnv = {};
    expect(loadRegistry(env, dir).get(name)).toBe('1');
    expect(env[name]).toBe('1');

    // Control: a value the registry does not know is not loaded, and a readable file reports nothing.
    const unknown = configDir('rtk-check-unknown', { env: { [name]: 'yes' } });
    const reportError = vi.fn();
    expect(loadRegistry({}, unknown, reportError).has(name)).toBe(false);
    expect(reportError).not.toHaveBeenCalled();

    const shell: NodeJS.ProcessEnv = { [name]: '0' };
    expect(loadRegistry(shell, dir).has(name)).toBe(false);
    expect(shell[name]).toBe('0');
  });

  it('loads a value from settings.json exactly when the feature panel counts it as loaded', () => {
    const cases: Array<[string, string, boolean]> = [
      ['OMC_RTK_CHECK', '1', true],
      ['OMC_RTK_CHECK', '0', true],
      ['OMC_RTK_CHECK', 'yes', false],
      ['OMC_RTK_CHECK', '', false],
      ['OMC_TEAM_PR_FLOW', '1', true],
      ['OMC_TEAM_PR_FLOW', 'not-a-known-value', false],
      ['OMC_TEAM_WORKER_PERMISSIONS', 'probe', true],
      ['OMC_TEAM_WORKER_PERMISSIONS', 'not-a-known-value', false],
      ['OMC_TEAM_TASK_LEASE_MS', '900000', true],
      ['OMC_TEAM_TASK_LEASE_MS', '   ', false],
    ];
    cases.forEach(([name, value, expected], index) => {
      const dir = configDir(`panel-agrees-${index}`, { env: { [name]: value } });
      const loaded = loadRegistry({}, dir).has(name);
      expect(loaded, `${name}=${JSON.stringify(value)} loaded by omc`).toBe(expected);
      expect(loadedBySettings(REGISTRY, name, value), `${name}=${JSON.stringify(value)} counted by the panel`).toBe(expected);
    });
  });

  it('does not load a credential from settings.json, even under a name the registry knows', () => {
    const names = ['OMC_TEAMS_WEBHOOK_URL', 'OMC_INJECTION_CLASSIFIER_TOKEN', 'OMC_SMITHERY_API_KEY'];
    const dir = configDir('credentials', { env: Object.fromEntries(names.map((name) => [name, 'invented-credential'])) });
    const env: NodeJS.ProcessEnv = {};
    const loaded = loadRegistry(env, dir);
    for (const name of names) {
      expect(loaded.has(name), name).toBe(false);
      expect(env[name], name).toBeUndefined();
      expect(loadedBySettings(REGISTRY, name, 'invented-credential'), name).toBe(false);
    }
  });

  it('loads the container image of team workers from settings.json', () => {
    const name = 'OMC_TEAM_CONTAINER_IMAGE';
    const image = 'ghcr.io/example/worker:1';
    const dir = configDir('container-image', { env: { [name]: image } });
    expect(loadRegistry({}, dir).get(name)).toBe(image);
  });

  it('loads a readByOmc value of a command-line feature with any text, and skips a blank one', () => {
    const name = 'OMC_TEAM_TASK_LEASE_MS';
    const dir = configDir('readbyomc-lease', { env: { [name]: '900000' } });
    expect(loadRegistry({}, dir).get(name)).toBe('900000');

    const shell: NodeJS.ProcessEnv = { [name]: '1000' };
    expect(loadRegistry(shell, dir).has(name)).toBe(false);
    expect(shell[name]).toBe('1000');

    const empty = configDir('readbyomc-empty', { env: { [name]: '' } });
    expect(loadRegistry({}, empty).has(name)).toBe(false);
    const blank = configDir('readbyomc-blank', { env: { [name]: '   ' } });
    expect(loadRegistry({}, blank).has(name)).toBe(false);
  });

  it('loads the Jev log directory from settings.json, so omc sees the off-record markers, and a shell value wins', () => {
    const name = 'OMC_JEV_LOG_DIR';
    const dir = configDir('jev-log-dir', { env: { [name]: '/invented/jev' } });
    expect(loadRegistry({}, dir).get(name)).toBe('/invented/jev');

    // Control: a blank value is not loaded.
    const blank = configDir('jev-log-dir-blank', { env: { [name]: '   ' } });
    expect(loadRegistry({}, blank).has(name)).toBe(false);

    const shell: NodeJS.ProcessEnv = { [name]: '/invented/shell-jev' };
    expect(loadRegistry(shell, dir).has(name)).toBe(false);
    expect(shell[name]).toBe('/invented/shell-jev');
  });

  it('loads the engaged pane recheck limit of team-runtime from settings.json', () => {
    const name = 'OMC_TEAM_ENGAGED_PANE_RECHECK_MS';
    const dir = configDir('engaged-pane-recheck', { env: { [name]: '45000' } });
    expect(loadRegistry({}, dir).get(name)).toBe('45000');
  });

  it('does not load a value without readByOmc', () => {
    const dir = configDir('value-without-flag', { env: { OMC_TEAM_ROLE_OVERRIDES: '{}' } });
    expect(loadRegistry({}, dir).has('OMC_TEAM_ROLE_OVERRIDES')).toBe(false);
  });

  it('loads a readByOmc value only when its feature is outside the session surface', () => {
    const name = 'OMC_INVENTED_VALUE';
    const setting: SettingEntry = { kind: 'value', name, feature: 'invented-session-owner', readByOmc: true };
    const sessionOwner: FeatureEntry = { ...feature, id: 'invented-session-owner', surface: 'session' };
    const dir = configDir('readbyomc-session-owner', { env: { [name]: 'x' } });
    const loadWith = (owner: FeatureEntry, value: SettingEntry): Map<string, string> =>
      settingsEnv.loadSettingsSwitches({ env: {}, argv, configDir: dir, features: [owner], settings: [value], reportError: vi.fn() });
    expect(loadWith(sessionOwner, setting).has(name)).toBe(false);
    // Control: the same value under a command-line feature is loaded.
    expect(loadWith(feature, { ...setting, feature: feature.id }).get(name)).toBe('x');
  });
});
