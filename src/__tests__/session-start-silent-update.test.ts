/**
 * silentAutoUpdate: true in the standalone SessionStart hook (templates/hooks/session-start.mjs).
 *
 * The hook runs from the layout the real install() writes into a temporary CLAUDE_CONFIG_DIR, so it sees exactly the helpers
 * STANDALONE_HOOK_LIB_FILES lists. The walker below follows every relative import of the installed templates, direct or not,
 * and fails on any that does not resolve in that layout. `omc`, `npm` and `curl` are stubs on PATH, and a --import preload makes
 * fetch reject, so no network is reached and no real update runs. The `omc` stub sleeps only for `update --background`, so a hook
 * that waited for the update would hit HOOK_TIMEOUT_MS.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

type Installer = typeof import('../installer/index.js');

const TEST_DIR = fileURLToPath(new URL('.', import.meta.url));
const describeUnix = process.platform === 'win32' ? describe.skip : describe;
const HOOK_TIMEOUT_MS = 10_000;
const SETTLE_MS = 1_500;
const CASE_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 120_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ENV_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'OMC_STATE_DIR', 'CLAUDE_PLUGIN_ROOT', 'OMC_TEST_LOG', 'PATH'] as const;
const ROOT = mkdtempSync(join(tmpdir(), 'omc-silent-update-'));
const CLAUDE_DIR = join(ROOT, 'claude');
const HOME_DIR = join(ROOT, 'home');
const STATE_DIR = join(ROOT, 'state');
const BIN = join(ROOT, 'bin');
const NETWORK_BLOCK = join(ROOT, 'block-network.mjs');
const HOOKS_DIR = join(CLAUDE_DIR, 'hooks');
const HOOK = join(HOOKS_DIR, 'session-start.mjs');

let installer: Installer;
const savedEnv = new Map<string, string | undefined>();

// Module imports of the hook templates: static `from`, dynamic `import(`, and join(__dirname, 'lib', 'x.mjs') as the hook writes it.
const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"\n]+)\1/g;
const DIRNAME_JOIN = /join\(\s*__dirname((?:\s*,\s*'[^']+')+)\s*\)/g;

function relativeSpecs(source: string): string[] {
  const specs = [...source.matchAll(SPEC)].map((m) => m[2]);
  for (const m of source.matchAll(DIRNAME_JOIN)) {
    const spec = `./${[...m[1].matchAll(/'([^']+)'/g)].map((p) => p[1]).join('/')}`;
    if (/\.(mjs|cjs|js)$/.test(spec)) specs.push(spec);
  }
  return specs;
}

/** Relative imports of the entrypoints that do not resolve inside hooksDir, direct or through another hook file. */
function unresolvedImports(hooksDir: string): string[] {
  const missing = new Set<string>();
  const seen = new Set<string>();
  const queue = installer.STANDALONE_HOOK_TEMPLATE_FILES.map((name) => join(hooksDir, name));
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    if (!existsSync(file)) {
      missing.add(relative(hooksDir, file));
      continue;
    }
    if (!/\.(mjs|cjs|js)$/.test(file)) continue;
    for (const spec of relativeSpecs(readFileSync(file, 'utf8'))) {
      const target = resolve(dirname(file), spec);
      if (relative(hooksDir, target).startsWith('..')) continue;
      if (existsSync(target)) queue.push(target);
      else missing.add(`${relative(hooksDir, file)} -> ${spec}`);
    }
  }
  return [...missing].sort();
}

function writeStub(dir: string, name: string, body: string): void {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}`);
  chmodSync(file, 0o755);
}

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  for (const dir of [CLAUDE_DIR, HOME_DIR, STATE_DIR, BIN]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(HOME_DIR, 'CLAUDE.md'), '# test home claude');
  writeFileSync(NETWORK_BLOCK, 'globalThis.fetch = () => Promise.reject(new Error("network is blocked in this test"));\n');
  writeStub(BIN, 'omc', 'echo "omc $*" >> "$OMC_TEST_LOG"\nif [ "$1" = update ] && [ "$2" = --background ]; then echo $$ > "$OMC_TEST_LOG.pid"; exec sleep 30; fi\nexit 0\n');
  writeStub(BIN, 'npm', 'echo "npm $*" >> "$OMC_TEST_LOG"\nexit 1\n');
  writeStub(BIN, 'curl', 'echo "curl $*" >> "$OMC_TEST_LOG"\nexit 1\n');

  process.env.HOME = HOME_DIR;
  process.env.USERPROFILE = HOME_DIR;
  process.env.CLAUDE_CONFIG_DIR = CLAUDE_DIR;
  process.env.XDG_CONFIG_HOME = join(ROOT, 'xdg-install');
  process.env.OMC_STATE_DIR = STATE_DIR;
  process.env.OMC_TEST_LOG = join(ROOT, 'install.log');
  process.env.PATH = [BIN, process.env.PATH ?? ''].join(delimiter);
  delete process.env.CLAUDE_PLUGIN_ROOT;

  vi.resetModules();
  installer = await import('../installer/index.js');
  const result = installer.install({ force: true, skipClaudeCheck: true });
  expect(result.success).toBe(true);
}, INSTALL_TIMEOUT_MS);

afterAll(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(ROOT, { recursive: true, force: true });
});

interface Fixture {
  home: string;
  configDir: string;
  xdg: string;
  project: string;
  log: string;
}

const started: Fixture[] = [];
let nextCase = 0;

function newFixture(): Fixture {
  const root = join(ROOT, `case-${nextCase++}`);
  const fixture: Fixture = {
    home: join(root, 'home'),
    configDir: join(root, 'claude'),
    xdg: join(root, 'xdg'),
    project: join(root, 'project'),
    log: join(root, 'calls.log'),
  };
  for (const dir of [fixture.home, fixture.configDir, fixture.xdg, join(fixture.project, '.git')]) {
    mkdirSync(dir, { recursive: true });
  }
  execFileSync('git', ['init', '--quiet'], { cwd: fixture.project, stdio: 'ignore' });
  started.push(fixture);
  return fixture;
}

function findGit(): string {
  const found = (process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, 'git')).find((path) => existsSync(path));
  if (!found) throw new Error('git is not on PATH');
  return found;
}

function writeOmcConfig(fixture: Fixture, config: unknown): void {
  writeFileSync(join(fixture.configDir, '.omc-config.json'), typeof config === 'string' ? config : JSON.stringify(config));
}

function writeVersionFile(fixture: Fixture, lastCheckAt: string): void {
  writeFileSync(join(fixture.configDir, '.omc-version.json'), JSON.stringify({ version: '1.0.0', installMethod: 'npm', lastCheckAt }));
}

function writeSettings(fixture: Fixture, settings: unknown): void {
  writeFileSync(join(fixture.configDir, 'settings.json'), JSON.stringify(settings));
}

function runHook(fixture: Fixture, options: { env?: Record<string, string>; path?: string } = {}): string {
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ['OMC_SECURITY', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PROJECT_DIR', 'OMC_HOOK_BACKGROUND_CHILD', 'OMC_STATE_DIR', 'DISABLE_OMC', 'OMC_SKIP_HOOKS']) {
    delete base[key];
  }
  return execFileSync(process.execPath, [HOOK], {
    input: JSON.stringify({ cwd: fixture.project, session_id: 'session-silent-update', source: 'startup' }),
    encoding: 'utf-8',
    env: {
      ...base,
      HOME: fixture.home,
      USERPROFILE: fixture.home,
      CLAUDE_CONFIG_DIR: fixture.configDir,
      XDG_CONFIG_HOME: fixture.xdg,
      OMC_TEST_LOG: fixture.log,
      PATH: options.path ?? [BIN, process.env.PATH ?? ''].join(delimiter),
      NODE_OPTIONS: [process.env.NODE_OPTIONS ?? '', `--import=${pathToFileURL(NETWORK_BLOCK).href}`].join(' ').trim(),
      ...options.env,
    },
    timeout: HOOK_TIMEOUT_MS,
  });
}

// The detached omc stub starts a moment after the hook exits, so give it time to log before reading.
async function startedCalls(fixture: Fixture): Promise<string[]> {
  await new Promise((resolveWait) => setTimeout(resolveWait, SETTLE_MS));
  return existsSync(fixture.log) ? readFileSync(fixture.log, 'utf-8').split('\n').filter(Boolean) : [];
}

describeUnix('standalone install layout for the SessionStart hook', () => {
  it('installs every helper of STANDALONE_HOOK_LIB_FILES into hooks/lib', () => {
    for (const filename of installer.STANDALONE_HOOK_LIB_FILES) {
      expect(existsSync(join(HOOKS_DIR, 'lib', filename)), filename).toBe(true);
    }
  });

  it('resolves every relative import of the installed hook templates, direct or indirect', () => {
    expect(unresolvedImports(HOOKS_DIR)).toEqual([]);
  });

  it('reports a listed-but-missing helper that a template imports', () => {
    const copy = join(ROOT, 'missing-helper');
    cpSync(HOOKS_DIR, copy, { recursive: true });
    rmSync(join(copy, 'lib', 'agent-model-config.mjs'));
    expect(unresolvedImports(copy)).toContain('session-start.mjs -> ./lib/agent-model-config.mjs');
  });
});

describeUnix('standalone SessionStart hook: silentAutoUpdate', () => {
  afterEach(() => {
    for (const fixture of started.splice(0)) {
      const pidFile = `${fixture.log}.pid`;
      if (!existsSync(pidFile)) continue;
      try {
        process.kill(Number(readFileSync(pidFile, 'utf-8')), 'SIGTERM');
      } catch {
        // The stub already exited.
      }
    }
  });

  it('starts omc update --background once when silentAutoUpdate is true', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });

    // The omc stub sleeps 30 s; the hook returning inside HOOK_TIMEOUT_MS shows it does not wait for the update.
    const stdout = runHook(fixture);

    expect(stdout).toContain('"continue":true');
    expect(await startedCalls(fixture)).toEqual(['omc update --background']);
  }, CASE_TIMEOUT_MS);

  it('starts nothing without the key, and the hook answers as before', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, {});

    expect(runHook(fixture)).toContain('"continue":true');
    expect(await startedCalls(fixture)).toEqual([]);
  }, CASE_TIMEOUT_MS);

  it('starts nothing when silentAutoUpdate is false', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: false });

    runHook(fixture);
    expect(await startedCalls(fixture)).toEqual([]);
  }, CASE_TIMEOUT_MS);

  it('starts nothing when .omc-config.json cannot be read', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, '{ "silentAutoUpdate": true,');

    expect(runHook(fixture)).toContain('"continue":true');
    expect(await startedCalls(fixture)).toEqual([]);
  }, CASE_TIMEOUT_MS);

  it('starts nothing under OMC_SECURITY=strict', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });

    runHook(fixture, { env: { OMC_SECURITY: 'strict' } });
    expect(await startedCalls(fixture)).toEqual([]);
  }, CASE_TIMEOUT_MS);

  it('starts nothing when the user config sets security.disableAutoUpdate', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });
    mkdirSync(join(fixture.xdg, 'claude-omc'), { recursive: true });
    writeFileSync(join(fixture.xdg, 'claude-omc', 'config.jsonc'), '{ // user choice\n  "security": { "disableAutoUpdate": true }\n}\n');

    runHook(fixture);
    expect(await startedCalls(fixture)).toEqual([]);
  }, CASE_TIMEOUT_MS);

  it('starts nothing when the project config sets security.disableAutoUpdate', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });
    mkdirSync(join(fixture.project, '.claude'), { recursive: true });
    writeFileSync(join(fixture.project, '.claude', 'omc.jsonc'), '{ "security": { "disableAutoUpdate": true } }\n');

    runHook(fixture);
    expect(await startedCalls(fixture)).toEqual([]);
  }, CASE_TIMEOUT_MS);

  // U8: a security file that exists and cannot be parsed blocks the update, because its disableAutoUpdate cannot be read.
  it('starts nothing when an existing project omc.jsonc cannot be parsed', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });
    mkdirSync(join(fixture.project, '.claude'), { recursive: true });
    writeFileSync(join(fixture.project, '.claude', 'omc.jsonc'), '{ "security": { "disableAutoUpdate": true, ');

    expect(runHook(fixture)).toContain('"continue":true');
    expect(await startedCalls(fixture)).toEqual([]);
  }, CASE_TIMEOUT_MS);

  it('starts nothing when an existing user config cannot be parsed', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });
    mkdirSync(join(fixture.xdg, 'claude-omc'), { recursive: true });
    writeFileSync(join(fixture.xdg, 'claude-omc', 'config.jsonc'), '{ "security": ');

    runHook(fixture);
    expect(await startedCalls(fixture)).toEqual([]);
  }, CASE_TIMEOUT_MS);

  it('still answers the hook when omc is not on PATH', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });
    const gitOnlyBin = join(fixture.home, 'git-only');
    mkdirSync(gitOnlyBin, { recursive: true });
    symlinkSync(findGit(), join(gitOnlyBin, 'git'));

    const stdout = runHook(fixture, { path: gitOnlyBin });

    expect(stdout).toContain('"continue":true');
    expect(await startedCalls(fixture)).toEqual([]);
  }, CASE_TIMEOUT_MS);

  // U2: DISABLE_OMC and OMC_SKIP_HOOKS=session-start switch the update off, as they switch the other OMC hooks off.
  it.each([
    ['DISABLE_OMC=1', { DISABLE_OMC: '1' }],
    ['DISABLE_OMC=true', { DISABLE_OMC: 'true' }],
    ['OMC_SKIP_HOOKS=session-start', { OMC_SKIP_HOOKS: 'session-start' }],
    ['OMC_SKIP_HOOKS listing session-start among others', { OMC_SKIP_HOOKS: 'post-tool-use, session-start' }],
  ])('starts nothing with %s', async (_name, env) => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });

    runHook(fixture, { env });
    expect(await startedCalls(fixture)).toEqual([]);
  }, CASE_TIMEOUT_MS);

  it('starts the update when OMC_SKIP_HOOKS names other hooks only', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });

    runHook(fixture, { env: { OMC_SKIP_HOOKS: 'post-tool-use', DISABLE_OMC: '0' } });
    expect(await startedCalls(fixture)).toEqual(['omc update --background']);
  }, CASE_TIMEOUT_MS);

  // U5: with the OMC plugin enabled, the plugin updates OMC, so the standalone hook starts nothing.
  it('starts nothing while the OMC plugin is enabled in settings.json', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });
    writeSettings(fixture, { enabledPlugins: { 'oh-my-claudecode@omc': true } });

    runHook(fixture);
    expect(await startedCalls(fixture)).toEqual([]);
  }, CASE_TIMEOUT_MS);

  it('starts nothing when CLAUDE_PLUGIN_ROOT is set', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });

    runHook(fixture, { env: { CLAUDE_PLUGIN_ROOT: join(ROOT, 'plugin-root') } });
    expect(await startedCalls(fixture)).toEqual([]);
  }, CASE_TIMEOUT_MS);

  it('starts the update when the OMC plugin entry is explicitly disabled', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });
    writeSettings(fixture, { enabledPlugins: { 'oh-my-claudecode@omc': false } });

    runHook(fixture);
    expect(await startedCalls(fixture)).toEqual(['omc update --background']);
  }, CASE_TIMEOUT_MS);

  // U6: a check within the last 24 h means the hook starts no process at all.
  it('starts nothing when lastCheckAt is less than 24 h old', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });
    writeVersionFile(fixture, new Date(Date.now() - 60 * 60 * 1000).toISOString());

    runHook(fixture);
    expect(await startedCalls(fixture)).toEqual([]);
  }, CASE_TIMEOUT_MS);

  it('starts the update when lastCheckAt is more than 24 h old', async () => {
    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });
    writeVersionFile(fixture, new Date(Date.now() - DAY_MS - 60 * 60 * 1000).toISOString());

    runHook(fixture);
    expect(await startedCalls(fixture)).toEqual(['omc update --background']);
  }, CASE_TIMEOUT_MS);
});

// Windows relay: the flag runs `omc update --background` through PATH and waits for it. The detached node process that starts the flag on
// Windows is not checked by this suite; only the flag itself runs here.
describeUnix('--run-silent-update relay', () => {
  it('runs omc update --background through PATH and exits when omc exits', () => {
    const fixture = newFixture();
    const relayBin = join(fixture.home, 'relay-bin');
    mkdirSync(relayBin, { recursive: true });
    writeStub(relayBin, 'omc', 'echo "omc $*" >> "$OMC_TEST_LOG"\nexit 0\n');

    execFileSync(process.execPath, [HOOK, '--run-silent-update'], {
      input: '',
      encoding: 'utf-8',
      env: { ...process.env, PATH: [relayBin, process.env.PATH ?? ''].join(delimiter), OMC_TEST_LOG: fixture.log },
      timeout: HOOK_TIMEOUT_MS,
    });

    expect(readFileSync(fixture.log, 'utf-8')).toBe('omc update --background\n');
  }, CASE_TIMEOUT_MS);
});

// The hook's omcPluginEnabled() mirrors hasEnabledOmcPlugin() in src/installer/index.ts. The installer reads its SETTINGS_FILE, which is
// this layout's CLAUDE_DIR/settings.json. Each case writes the same settings to that file and to the hook's config dir, asks the
// installer, and checks that the real hook starts the update exactly when the installer finds no enabled OMC plugin.
describeUnix('omcPluginEnabled in the hook agrees with hasEnabledOmcPlugin in the installer', () => {
  const SETTINGS_PATH = join(CLAUDE_DIR, 'settings.json');
  const PLUGIN_ID = 'oh-my-claudecode@omc';
  const cases: Array<[string, string | undefined, boolean]> = [
    ['plugin enabled', JSON.stringify({ enabledPlugins: { [PLUGIN_ID]: true } }), true],
    ['plugin disabled', JSON.stringify({ enabledPlugins: { [PLUGIN_ID]: false } }), false],
    ['plugin listed as an array', JSON.stringify({ enabledPlugins: [PLUGIN_ID] }), true],
    ['legacy plugins field enabled', JSON.stringify({ plugins: { [PLUGIN_ID]: true } }), true],
    ['no settings file', undefined, false],
    ['malformed settings file', '{ "enabledPlugins": ', false],
  ];
  let originalSettings: string | undefined;

  beforeAll(() => {
    originalSettings = existsSync(SETTINGS_PATH) ? readFileSync(SETTINGS_PATH, 'utf-8') : undefined;
  });

  afterAll(() => {
    if (originalSettings === undefined) rmSync(SETTINGS_PATH, { force: true });
    else writeFileSync(SETTINGS_PATH, originalSettings);
  });

  it.each(cases)('%s: hook and installer agree', async (_name, settingsText, pluginEnabled) => {
    if (settingsText === undefined) rmSync(SETTINGS_PATH, { force: true });
    else writeFileSync(SETTINGS_PATH, settingsText);
    const installerSaysEnabled = installer.hasEnabledOmcPlugin();
    expect(installerSaysEnabled).toBe(pluginEnabled);

    const fixture = newFixture();
    writeOmcConfig(fixture, { silentAutoUpdate: true });
    if (settingsText !== undefined) writeFileSync(join(fixture.configDir, 'settings.json'), settingsText);

    runHook(fixture);

    expect(await startedCalls(fixture)).toEqual(installerSaysEnabled ? [] : ['omc update --background']);
  }, CASE_TIMEOUT_MS);
});

describe('plugin session-start message on silentAutoUpdate', () => {
  it('says the Claude Code marketplace updates the plugin, with two separate commands', () => {
    const source = readFileSync(join(TEST_DIR, '..', '..', 'scripts', 'session-start.mjs'), 'utf-8');
    expect(source).toContain('updates the plugin through its marketplace');
    expect(source).not.toContain('marketplace update omc && /omc-setup');
  });
});
