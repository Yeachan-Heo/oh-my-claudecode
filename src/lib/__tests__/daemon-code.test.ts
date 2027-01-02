import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { runningDaemon, startBackground } from '../../features/event-watch/daemon.js';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
import { startPrWatchDaemon, stopPrWatchDaemon } from '../../features/pr-watch/daemon.js';
import { getPackageDir } from '../../utils/package-dir.js';

type DaemonCodeModule = typeof import('../daemon-code.js');

const PAST_REJECT_WINDOW_MS = 10 * 60_000 + 1;
const ONE_MINUTE_MS = 60_000;
const RATE_LIMIT = 'omc wait runs code whose version cannot be determined. Check that omc on PATH is the updated one and that OMC_DAEMON_HANDOFF=1 is set in this shell, then restart it once: omc wait --stop, then omc wait --start';
const EVENT_WATCH = 'omc event-watch runs code whose version cannot be determined. Check that omc on PATH is the updated one and that OMC_DAEMON_HANDOFF=1 is set in this shell, then restart it once: OMC_EVENT_WATCH=1 omc event-watch stop, then OMC_EVENT_WATCH=1 omc event-watch start with the same options';
const EVENT_WATCH_RULES_ONLY = 'omc event-watch runs code whose version cannot be determined. Check that omc on PATH is the updated one and that OMC_DAEMON_HANDOFF=1 is set in this shell, then restart it once: OMC_EVENT_WATCH=1 omc event-watch stop, then OMC_EVENT_WATCH=1 omc event-watch start --rules-only';
const EVENT_WATCH_RULES_ONLY_WIN32 = 'omc event-watch runs code whose version cannot be determined. Check that omc on PATH is the updated one and that OMC_DAEMON_HANDOFF=1 is set in this shell, then restart it once: in cmd: set "OMC_EVENT_WATCH=1" && omc event-watch stop, then set "OMC_EVENT_WATCH=1" && omc event-watch start --rules-only; in PowerShell: $env:OMC_EVENT_WATCH=\'1\'; omc event-watch stop, then $env:OMC_EVENT_WATCH=\'1\'; omc event-watch start --rules-only';
const PR_WATCH = 'omc pr-watch daemon runs code whose version cannot be determined. Check that omc on PATH is the updated one and that OMC_DAEMON_HANDOFF=1 is set in this shell, then restart it once: omc pr-watch daemon stop, then omc pr-watch daemon start';
const OTHER_VERSION = '0.0.0-other';

let home = '';
let savedEnv: NodeJS.ProcessEnv = {};
let mod: DaemonCodeModule;

beforeEach(async () => {
  savedEnv = { ...process.env };
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-daemon-code-')));
  process.env.OMC_HOME = join(home, 'omc');
  process.env.OMC_DAEMON_HANDOFF = '1';
  vi.resetModules();
  mod = await import('../daemon-code.js');
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
  rmSync(home, { recursive: true, force: true });
});

function stateFile(...segments: string[]): string {
  return join(home, 'omc', 'state', ...segments);
}

function writeFile(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** A directory holding a package.json with the given version. */
function packageRoot(dir: string, version: string): string {
  writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'oh-my-claudecode', version }));
  return dir;
}

/** A plugin cache root: <plugins>/cache/<marketplace>/<plugin>/<version>. */
function pluginRoot(pluginsDir: string, version: string): string {
  return packageRoot(join(pluginsDir, 'cache', 'omc', 'oh-my-claudecode', version), version);
}

/** Installed-plugins registry listing oh-my-claudecode@omc at each given root. */
function registry(pluginsDir: string, roots: Array<{ root: string; version: string }>): void {
  writeFile(
    join(pluginsDir, 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'oh-my-claudecode@omc': roots.map(({ root, version }) => ({ scope: 'user', installPath: root, version })),
      },
    }),
  );
}

function savedRecord(): Record<string, unknown> {
  return JSON.parse(readFileSync(stateFile('daemon-code.json'), 'utf8')) as Record<string, unknown>;
}

function running(version: string, root: string, startedAgoMs: number = ONE_MINUTE_MS) {
  return { version, root, startedAtMs: Date.now() - startedAgoMs };
}

describe('handoff switch', () => {
  it('is off when OMC_DAEMON_HANDOFF is unset', () => {
    delete process.env.OMC_DAEMON_HANDOFF;
    const npm = packageRoot(join(home, 'npm'), '5.33.0');
    expect(mod.announceDaemonCode(npm)).toBe('skipped');
    expect(existsSync(stateFile('daemon-code.json'))).toBe(false);
  });

  it.each(['0', 'true', 'yes', ''])('treats OMC_DAEMON_HANDOFF=%j as off', (value) => {
    process.env.OMC_DAEMON_HANDOFF = value;
    const npm = packageRoot(join(home, 'npm'), '5.33.0');
    expect(mod.announceDaemonCode(npm)).toBe('skipped');
    expect(existsSync(stateFile('daemon-code.json'))).toBe(false);
  });

  it('reads the switch from the env argument of announceDaemonCode', () => {
    delete process.env.OMC_DAEMON_HANDOFF;
    const npm = packageRoot(join(home, 'npm'), '5.33.0');
    expect(mod.announceDaemonCode(npm, { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    expect(mod.announceDaemonCode(npm, { OMC_DAEMON_HANDOFF: '0' })).toBe('skipped');
  });

  it('gives nextDaemonCode null with the switch off even when a higher version is recorded', () => {
    const npm = packageRoot(join(home, 'npm'), '5.34.0');
    expect(mod.announceDaemonCode(npm)).toBe('written');
    process.env.OMC_DAEMON_HANDOFF = '0';
    expect(mod.nextDaemonCode(running('5.33.0', join(home, 'old')))).toBeNull();
  });

  it('gives unversionedDaemons an empty list with the switch off, even for a live daemon without a version', () => {
    delete process.env.OMC_DAEMON_HANDOFF;
    writeFile(stateFile('rate-limit-daemon.json'), JSON.stringify({ pid: process.pid }));
    expect(mod.unversionedDaemons()).toEqual([]);
  });
});

describe('codeSource', () => {
  it('names the plugin registry for a plugin cache root', () => {
    const plugins = join(home, 'plugins');
    const root = pluginRoot(plugins, '5.32.0');
    expect(mod.codeSource(root)).toBe(`plugin:${join(plugins, 'installed_plugins.json')}`);
  });

  it('names the package by its real path for any other root', () => {
    const npm = packageRoot(join(home, 'npm', 'lib'), '5.33.0');
    expect(mod.codeSource(npm)).toBe(`package:${npm}`);
  });
});

describe('announceDaemonCode', () => {
  it('writes the record once and then reports unchanged, keeping announcedAt', () => {
    const npm = packageRoot(join(home, 'npm'), '5.33.0');
    expect(mod.announceDaemonCode(npm)).toBe('written');
    const first = savedRecord();
    expect(mod.announceDaemonCode(npm)).toBe('unchanged');
    expect(savedRecord()).toEqual(first);
    expect(first).toMatchObject({ version: '5.33.0', root: npm, source: `package:${npm}` });
  });

  it('keeps the record private', () => {
    if (process.platform === 'win32') return;
    mod.announceDaemonCode(packageRoot(join(home, 'npm'), '5.33.0'));
    expect(statSync(stateFile('daemon-code.json')).mode & 0o777).toBe(0o600);
  });

  it('skips a directory without a package.json version', () => {
    expect(mod.announceDaemonCode(join(home, 'missing'))).toBe('skipped');
    expect(existsSync(stateFile('daemon-code.json'))).toBe(false);
  });

  it('skips a plugin root that the registry does not list', () => {
    const plugins = join(home, 'plugins');
    const listed = pluginRoot(plugins, '5.32.0');
    const other = pluginRoot(join(home, 'other'), '5.32.0');
    registry(plugins, [{ root: listed, version: '5.32.0' }]);
    expect(mod.announceDaemonCode(other)).toBe('skipped');
    expect(existsSync(stateFile('daemon-code.json'))).toBe(false);
  });

  it('skips a plugin root that is not the newest entry of its registry', () => {
    const plugins = join(home, 'plugins');
    const older = pluginRoot(plugins, '5.32.0');
    const newer = pluginRoot(plugins, '5.33.0');
    registry(plugins, [
      { root: older, version: '5.32.0' },
      { root: newer, version: '5.33.0' },
    ]);
    expect(mod.announceDaemonCode(older)).toBe('skipped');
    expect(mod.announceDaemonCode(newer)).toBe('written');
  });

  it('keeps an npm 5.33 announcement against a later plugin 5.32 one, and leaves the file unchanged', () => {
    const npm = packageRoot(join(home, 'npm'), '5.33.0');
    expect(mod.announceDaemonCode(npm)).toBe('written');
    const before = readFileSync(stateFile('daemon-code.json'), 'utf8');
    const plugins = join(home, 'plugins');
    const plugin = pluginRoot(plugins, '5.32.0');
    registry(plugins, [{ root: plugin, version: '5.32.0' }]);
    expect(mod.announceDaemonCode(plugin)).toBe('skipped');
    expect(readFileSync(stateFile('daemon-code.json'), 'utf8')).toBe(before);
  });

  it('replaces a record from the same source in both directions', () => {
    const plugins = join(home, 'plugins');
    const higher = pluginRoot(plugins, '5.33.0');
    registry(plugins, [{ root: higher, version: '5.33.0' }]);
    expect(mod.announceDaemonCode(higher)).toBe('written');
    const lower = pluginRoot(plugins, '5.32.0');
    registry(plugins, [{ root: lower, version: '5.32.0' }]);
    expect(mod.announceDaemonCode(lower)).toBe('written');
    expect(savedRecord()).toMatchObject({ version: '5.32.0', root: lower });
  });

  it('replaces a record from another source when its own root lost the recorded version', () => {
    const npm = packageRoot(join(home, 'npm'), '5.33.0');
    expect(mod.announceDaemonCode(npm)).toBe('written');
    writeFile(join(npm, 'package.json'), JSON.stringify({ name: 'oh-my-claudecode', version: '5.31.0' }));
    const plugins = join(home, 'plugins');
    const plugin = pluginRoot(plugins, '5.32.0');
    registry(plugins, [{ root: plugin, version: '5.32.0' }]);
    expect(mod.announceDaemonCode(plugin)).toBe('written');
  });

  it('uses the env argument, not process.env, for the switch', () => {
    process.env.OMC_DAEMON_HANDOFF = '0';
    expect(mod.announceDaemonCode(packageRoot(join(home, 'npm'), '5.33.0'), { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
  });
});

describe('handoff between two registries', () => {
  it('gives a 5.33 process nothing and a 5.32 process the 5.33 code across four alternating announcements', () => {
    const pluginsA = join(home, 'plugins-a');
    const pluginsB = join(home, 'plugins-b');
    const rootA = pluginRoot(pluginsA, '5.32.0');
    const rootB = pluginRoot(pluginsB, '5.33.0');
    registry(pluginsA, [{ root: rootA, version: '5.32.0' }]);
    registry(pluginsB, [{ root: rootB, version: '5.33.0' }]);
    const outcomes = [
      mod.announceDaemonCode(rootA),
      mod.announceDaemonCode(rootB),
      mod.announceDaemonCode(rootA),
      mod.announceDaemonCode(rootB),
    ];
    expect(outcomes).toEqual(['written', 'written', 'skipped', 'unchanged']);
    expect(mod.nextDaemonCode(running('5.33.0', rootB))).toBeNull();
    expect(mod.nextDaemonCode(running('5.32.0', rootA))).toMatchObject({ version: '5.33.0', root: rootB });
  });

  it('moves a 5.33 process down when its registry is rolled back to 5.32 after it started', () => {
    const plugins = join(home, 'plugins');
    const higher = pluginRoot(plugins, '5.33.0');
    registry(plugins, [{ root: higher, version: '5.33.0' }]);
    mod.announceDaemonCode(higher);
    const lower = pluginRoot(plugins, '5.32.0');
    registry(plugins, [{ root: lower, version: '5.32.0' }]);
    expect(mod.announceDaemonCode(lower)).toBe('written');
    expect(mod.nextDaemonCode(running('5.33.0', higher))).toMatchObject({ version: '5.32.0', root: lower });
  });

  it('gives null to a process started after the downgrade was announced', () => {
    const plugins = join(home, 'plugins');
    const higher = pluginRoot(plugins, '5.33.0');
    const lower = pluginRoot(plugins, '5.32.0');
    registry(plugins, [{ root: lower, version: '5.32.0' }]);
    expect(mod.announceDaemonCode(lower)).toBe('written');
    expect(mod.nextDaemonCode(running('5.33.0', higher, -ONE_MINUTE_MS))).toBeNull();
  });
});

describe('nextDaemonCode', () => {
  it('takes a higher version from any source, whatever the running root', () => {
    const npm = packageRoot(join(home, 'npm'), '5.34.0');
    expect(mod.announceDaemonCode(npm)).toBe('written');
    expect(mod.nextDaemonCode(running('5.33.0', join(home, 'elsewhere')))).toMatchObject({ version: '5.34.0', root: npm });
  });

  it('gives null for an equal version', () => {
    const npm = packageRoot(join(home, 'npm'), '5.33.0');
    mod.announceDaemonCode(npm);
    expect(mod.nextDaemonCode(running('5.33.0', npm))).toBeNull();
  });

  it('gives null when the running version is unknown', () => {
    mod.announceDaemonCode(packageRoot(join(home, 'npm'), '5.34.0'));
    expect(mod.nextDaemonCode(running('unknown', join(home, 'elsewhere')))).toBeNull();
  });

  it('gives null for a recorded root that is not absolute', () => {
    writeFile(stateFile('daemon-code.json'), JSON.stringify({ version: '5.34.0', root: 'relative/omc', source: 'package:relative/omc', announcedAt: new Date().toISOString() }));
    expect(mod.nextDaemonCode(running('5.33.0', join(home, 'elsewhere')))).toBeNull();
  });

  it('gives null when the recorded root package.json has another version', () => {
    const npm = packageRoot(join(home, 'npm'), '5.33.0');
    writeFile(stateFile('daemon-code.json'), JSON.stringify({ version: '5.34.0', root: npm, source: `package:${npm}`, announcedAt: new Date().toISOString() }));
    expect(mod.nextDaemonCode(running('5.32.0', join(home, 'elsewhere')))).toBeNull();
  });

  it('gives null when there is no record', () => {
    expect(mod.nextDaemonCode(running('5.33.0', join(home, 'elsewhere')))).toBeNull();
  });

  it('hides a rejected version for 10 minutes, then offers it again', () => {
    const npm = packageRoot(join(home, 'npm'), '5.34.0');
    mod.announceDaemonCode(npm);
    const current = running('5.33.0', join(home, 'elsewhere'));
    expect(mod.nextDaemonCode(current)).not.toBeNull();
    mod.rejectDaemonCode('5.34.0');
    expect(mod.nextDaemonCode(current)).toBeNull();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + PAST_REJECT_WINDOW_MS);
    expect(mod.nextDaemonCode(current)).toMatchObject({ version: '5.34.0' });
  });
});

describe('serviceUpdate', () => {
  const counter = (): string => join(home, 'launches.txt');
  const launches = (): number => (existsSync(counter()) ? readFileSync(counter(), 'utf8').split('\n').filter(Boolean).length : 0);

  /** Points the service at a launcher whose body is `script`; each run appends a line to launches.txt. */
  function useLauncher(script: string): void {
    const file = join(home, 'launcher.cjs');
    writeFileSync(file, `require('fs').appendFileSync(${JSON.stringify(counter())}, 'run\\n');\n${script}\n`);
    process.env.OMC_SERVICE = '1';
    process.env.OMC_SERVICE_NAME = 'omc';
    process.env.OMC_SERVICE_LAUNCHER = file;
  }

  /** A launcher that prints `payload` as its one JSON line. */
  function printing(payload: unknown): string {
    return `console.log(${JSON.stringify(JSON.stringify(payload))});`;
  }

  it('gives null without OMC_SERVICE=1 and never runs the launcher', async () => {
    useLauncher(printing({ version: '9.9.9', root: '/srv/omc' }));
    delete process.env.OMC_SERVICE;
    expect(await mod.serviceUpdate()).toBeNull();
    expect(launches()).toBe(0);
  });

  it('gives null with OMC_DAEMON_HANDOFF=0 and never runs the launcher', async () => {
    useLauncher(printing({ version: '9.9.9', root: '/srv/omc' }));
    process.env.OMC_DAEMON_HANDOFF = '0';
    expect(await mod.serviceUpdate()).toBeNull();
    expect(launches()).toBe(0);
  });

  it('gives null when the launcher prints the running version', async () => {
    useLauncher(printing({ version: mod.RUNNING_VERSION, root: '/srv/omc' }));
    expect(await mod.serviceUpdate()).toBeNull();
  });

  it('gives the printed version and root when it differs, lower or higher', async () => {
    useLauncher(printing({ version: '9.9.9', root: '/srv/omc' }));
    expect(await mod.serviceUpdate()).toEqual({ version: '9.9.9', root: '/srv/omc' });
  });

  it('gives null for an unknown version', async () => {
    useLauncher(printing({ version: 'unknown', root: '/srv/omc' }));
    expect(await mod.serviceUpdate()).toBeNull();
  });

  it('gives null when the launcher exits with code 1', async () => {
    useLauncher('process.exit(1);');
    expect(await mod.serviceUpdate()).toBeNull();
  });

  it('gives null when the launcher prints something that is not JSON', async () => {
    useLauncher("console.log('not json');");
    expect(await mod.serviceUpdate()).toBeNull();
  });

  it('gives null when the launcher does not answer within 5 seconds', async () => {
    useLauncher('setTimeout(() => {}, 60000);');
    expect(await mod.serviceUpdate()).toBeNull();
  }, 20_000);

  it('runs the launcher once for two calls within 60 seconds, and both give the same result', async () => {
    useLauncher(printing({ version: '9.9.9', root: '/srv/omc' }));
    const first = await mod.serviceUpdate();
    const second = await mod.serviceUpdate();
    expect(first).toEqual({ version: '9.9.9', root: '/srv/omc' });
    expect(second).toEqual(first);
    expect(launches()).toBe(1);
  });

  it('runs the launcher again after 60 seconds', async () => {
    useLauncher(printing({ version: '9.9.9', root: '/srv/omc' }));
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    await mod.serviceUpdate();
    clock.mockReturnValue(now + 60_000);
    await mod.serviceUpdate();
    expect(launches()).toBe(2);
  }, 20_000);

  it('gives null for a version rejected between two calls', async () => {
    useLauncher(printing({ version: '9.9.9', root: '/srv/omc' }));
    expect(await mod.serviceUpdate()).not.toBeNull();
    mod.rejectDaemonCode('9.9.9');
    expect(await mod.serviceUpdate()).toBeNull();
    expect(launches()).toBe(1);
  });

  /**
   * Loads the module as a service run while settings.json holds `settings`, with a launcher that prints `payload`. The
   * module reads settings.json when it loads, so the file is written first.
   */
  async function serviceModule(settings: string, payload: unknown = { version: '9.9.9', root: '/srv/omc' }): Promise<DaemonCodeModule> {
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude');
    writeFile(join(home, 'claude', 'settings.json'), settings);
    useLauncher(printing(payload));
    vi.resetModules();
    return import('../daemon-code.js');
  }

  it('gives its own version and root after settings.json changes an OMC_* value, without OMC_DAEMON_HANDOFF', async () => {
    delete process.env.OMC_DAEMON_HANDOFF;
    const fresh = await serviceModule(JSON.stringify({ env: { OMC_RELAY: '0' } }));
    writeFile(join(home, 'claude', 'settings.json'), JSON.stringify({ env: { OMC_RELAY: '1' } }));
    expect(await fresh.serviceUpdate()).toEqual({ version: fresh.RUNNING_VERSION, root: getPackageDir() });
    expect(launches()).toBe(0);
  });

  it('ignores a change of a non-OMC key in the env block', async () => {
    const fresh = await serviceModule(JSON.stringify({ env: { OMC_RELAY: '0', ANTHROPIC_MODEL: 'a' } }), {
      version: mod.RUNNING_VERSION,
      root: '/srv/omc',
    });
    writeFile(join(home, 'claude', 'settings.json'), JSON.stringify({ env: { OMC_RELAY: '0', ANTHROPIC_MODEL: 'b' } }));
    expect(await fresh.serviceUpdate()).toBeNull();
    expect(launches()).toBe(1);
  });

  it('ignores a reordered OMC_* block, since the same values are the same block', async () => {
    const fresh = await serviceModule(JSON.stringify({ env: { OMC_RELAY: '0', OMC_TELEGRAM: '1' } }), {
      version: mod.RUNNING_VERSION,
      root: '/srv/omc',
    });
    writeFile(join(home, 'claude', 'settings.json'), JSON.stringify({ env: { OMC_TELEGRAM: '1', OMC_RELAY: '0' } }));
    expect(await fresh.serviceUpdate()).toBeNull();
    expect(launches()).toBe(1);
  });

  it('ignores a readable settings.json that has no OMC_* text values after an unreadable start', async () => {
    const fresh = await serviceModule('{ not json', { version: mod.RUNNING_VERSION, root: '/srv/omc' });
    writeFile(join(home, 'claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_MODEL: 'b' } }));
    expect(await fresh.serviceUpdate()).toBeNull();
    expect(launches()).toBe(1);
  });

  it('ignores a change of an OMC_* value that is not text, as service-launch.mjs does', async () => {
    const fresh = await serviceModule(JSON.stringify({ env: { OMC_RELAY: '0', OMC_TELEGRAM: 1 } }), {
      version: mod.RUNNING_VERSION,
      root: '/srv/omc',
    });
    writeFile(join(home, 'claude', 'settings.json'), JSON.stringify({ env: { OMC_RELAY: '0', OMC_TELEGRAM: 2 } }));
    expect(await fresh.serviceUpdate()).toBeNull();
    expect(launches()).toBe(1);
  });

  it('gives null when settings.json cannot be read after the service run started', async () => {
    const fresh = await serviceModule(JSON.stringify({ env: { OMC_RELAY: '0' } }), {
      version: mod.RUNNING_VERSION,
      root: '/srv/omc',
    });
    writeFile(join(home, 'claude', 'settings.json'), '{ not json');
    expect(await fresh.serviceUpdate()).toBeNull();
    expect(launches()).toBe(1);
  });
});

describe('loadsInChild', () => {
  const counter = (): string => join(home, 'loads.txt');
  const loads = (): string[] => (existsSync(counter()) ? readFileSync(counter(), 'utf8').split('\n').filter(Boolean) : []);
  const pkg = (): string => join(home, 'pkg');

  beforeEach(() => {
    writeFile(join(pkg(), 'package.json'), JSON.stringify({ name: 'oh-my-claudecode', version: '5.33.0', type: 'module' }));
    process.env.LOADS_COUNTER = counter();
  });

  it('gives true for a module that imports, and the child runs with OMC_CLI_SKIP_PARSE=1', async () => {
    const file = join(pkg(), 'dist', 'features', 'rate-limit-wait', 'daemon.js');
    writeFile(file, "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.LOADS_COUNTER, `${process.env.OMC_CLI_SKIP_PARSE}\\n`);\n");
    expect(await mod.loadsInChild(file)).toBe(true);
    expect(loads()).toEqual(['1']);
  });

  it('starts one process for two checks of the same directory', async () => {
    const file = join(pkg(), 'dist', 'daemon.js');
    writeFile(file, "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.LOADS_COUNTER, 'x\\n');\n");
    expect(await mod.loadsInChild(file)).toBe(true);
    expect(await mod.loadsInChild(file)).toBe(true);
    expect(loads()).toHaveLength(1);
  });

  it('gives false for a module that throws on import', async () => {
    const file = join(pkg(), 'dist', 'broken.js');
    writeFile(file, "throw new Error('broken');\n");
    expect(await mod.loadsInChild(file)).toBe(false);
  });

  it('gives false for a missing module', async () => {
    expect(await mod.loadsInChild(join(pkg(), 'dist', 'missing.js'))).toBe(false);
  });

  it('gives false for a module that is still running at the time limit', async () => {
    const file = join(pkg(), 'dist', 'hangs.js');
    writeFile(file, 'setInterval(() => {}, 1000);\nawait new Promise(() => {});\n');
    expect(await mod.loadsInChild(file, 500)).toBe(false);
  }, 20_000);

  it('checks a module again after a failure, so a fixed module passes', async () => {
    const file = join(pkg(), 'dist', 'flaky.js');
    writeFile(file, "throw new Error('broken');\n");
    expect(await mod.loadsInChild(file)).toBe(false);
    writeFile(file, "import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.LOADS_COUNTER, 'fixed\\n');\n");
    expect(await mod.loadsInChild(file)).toBe(true);
    expect(loads()).toEqual(['fixed']);
  });
});

describe('watchSuccessor', () => {
  const node = (code: string) => spawn(process.execPath, ['-e', code], { stdio: 'ignore' });

  it('reports failed for an exit code other than 0', async () => {
    expect(await mod.watchSuccessor(node('process.exit(1)'), 10_000)).toBe('failed');
  });

  it('reports stopped for exit code 0', async () => {
    expect(await mod.watchSuccessor(node('process.exit(0)'), 10_000)).toBe('stopped');
  });

  it.skipIf(process.platform === 'win32')('reports stopped when the successor is terminated with SIGTERM', async () => {
    const child = node('setInterval(() => {}, 1000)');
    const outcome = mod.watchSuccessor(child, 10_000);
    child.kill('SIGTERM');
    expect(await outcome).toBe('stopped');
  });

  it.skipIf(process.platform === 'win32')('reports failed when the successor is killed with SIGKILL', async () => {
    const child = node('setInterval(() => {}, 1000)');
    const outcome = mod.watchSuccessor(child, 10_000);
    child.kill('SIGKILL');
    expect(await outcome).toBe('failed');
  });

  it('reports up for a successor still running after the wait', async () => {
    const child = node('setInterval(() => {}, 1000)');
    try {
      expect(await mod.watchSuccessor(child, 300)).toBe('up');
    } finally {
      child.kill();
    }
  });

  it('judges a successor that exited before the call without waiting for an event', async () => {
    const child = node('process.exit(0)');
    await new Promise((done) => child.once('exit', done));
    expect(await mod.watchSuccessor(child, 10_000)).toBe('stopped');
  });

  it('reports failed when the successor cannot be started', async () => {
    const child = spawn(join(home, 'no-such-binary'), [], { stdio: 'ignore' });
    expect(await mod.watchSuccessor(child, 10_000)).toBe('failed');
  });
});

describe('unversionedDaemons', () => {
  const ownIdentity = getProcessStartIdentitySync(process.pid);

  it('names each live daemon whose record has no version field', () => {
    writeFile(stateFile('rate-limit-daemon.json'), JSON.stringify({ pid: process.pid, isRunning: true }));
    writeFile(stateFile('event-watch', 'daemon.json'), JSON.stringify({ pid: process.pid }));
    writeFile(stateFile('pr-watch', 'daemon.pid'), JSON.stringify({ pid: process.pid, startToken: 'token' }));
    expect(mod.unversionedDaemons()).toEqual([RATE_LIMIT, EVENT_WATCH, PR_WATCH]);
  });

  it('leaves out a daemon whose record has a version', () => {
    writeFile(stateFile('rate-limit-daemon.json'), JSON.stringify({ pid: process.pid, version: '5.33.0' }));
    writeFile(stateFile('event-watch', 'daemon.json'), JSON.stringify({ pid: process.pid }));
    expect(mod.unversionedDaemons()).toEqual([EVENT_WATCH]);
  });

  it('leaves out event-watch and pr-watch records that name the installed version', () => {
    writeFile(stateFile('event-watch', 'daemon.json'), JSON.stringify({ pid: process.pid, version: mod.RUNNING_VERSION }));
    writeFile(stateFile('pr-watch', 'daemon.pid'), JSON.stringify({ pid: process.pid, startToken: 'token', version: mod.RUNNING_VERSION }));
    expect(mod.unversionedDaemons()).toEqual([]);
  });

  it('leaves out event-watch and pr-watch records that name another version while the switch is on, because they move themselves', () => {
    writeFile(stateFile('event-watch', 'daemon.json'), JSON.stringify({ pid: process.pid, version: OTHER_VERSION }));
    writeFile(stateFile('pr-watch', 'daemon.pid'), JSON.stringify({ pid: process.pid, startToken: 'token', version: OTHER_VERSION }));
    expect(mod.unversionedDaemons()).toEqual([]);
  });

  it('leaves out a daemon that names another version while the switch is on, even when a newer package is announced', () => {
    const npm = packageRoot(join(home, 'npm'), '999.0.0');
    expect(mod.announceDaemonCode(npm)).toBe('written');
    writeFile(stateFile('event-watch', 'daemon.json'), JSON.stringify({ pid: process.pid, version: mod.RUNNING_VERSION }));
    expect(mod.unversionedDaemons()).toEqual([]);
  });

  it('leaves out an omc wait record that names another version while the switch is on, because omc wait moves itself', () => {
    writeFile(stateFile('rate-limit-daemon.json'), JSON.stringify({ pid: process.pid, version: OTHER_VERSION }));
    expect(mod.unversionedDaemons()).toEqual([]);
  });

  it('names a rules-only event-watch with its own restart flag and the switch, in the platform syntax', () => {
    writeFile(stateFile('event-watch', 'daemon.json'), JSON.stringify({ pid: process.pid, rules: 'only' }));
    const expected = process.platform === 'win32' ? EVENT_WATCH_RULES_ONLY_WIN32 : EVENT_WATCH_RULES_ONLY;
    expect(mod.unversionedDaemons()).toEqual([expected]);
  });

  it('writes the rules-only restart in cmd and PowerShell syntax on Windows', () => {
    writeFile(stateFile('event-watch', 'daemon.json'), JSON.stringify({ pid: process.pid, rules: 'only' }));
    const real = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(mod.unversionedDaemons()).toEqual([EVENT_WATCH_RULES_ONLY_WIN32]);
    } finally {
      if (real !== undefined) Object.defineProperty(process, 'platform', real);
    }
  });
  it.skipIf(ownIdentity === null)('leaves out an omc wait record whose PID file names another start identity, because the PID was reused', () => {
    writeFile(stateFile('rate-limit-daemon.json'), JSON.stringify({ pid: process.pid, isRunning: true }));
    writeFile(stateFile('rate-limit-daemon.pid'), `${process.pid}\nstart-identity-of-another-process`);
    expect(mod.unversionedDaemons()).toEqual([]);
  });

  it.skipIf(ownIdentity === null)('names an omc wait record whose PID file names the start identity of the live process', () => {
    writeFile(stateFile('rate-limit-daemon.json'), JSON.stringify({ pid: process.pid, isRunning: true }));
    writeFile(stateFile('rate-limit-daemon.pid'), `${process.pid}\n${ownIdentity}`);
    expect(mod.unversionedDaemons()).toEqual([RATE_LIMIT]);
  });

  it.skipIf(ownIdentity === null)('leaves out an event-watch record whose start identity belongs to another process', () => {
    writeFile(stateFile('event-watch', 'daemon.json'), JSON.stringify({ pid: process.pid, processStartIdentity: 'start-identity-of-another-process' }));
    expect(mod.unversionedDaemons()).toEqual([]);
  });

  it('leaves out a recorded process that is no longer alive', () => {
    writeFile(stateFile('rate-limit-daemon.json'), JSON.stringify({ pid: 2_000_000_000 }));
    expect(mod.unversionedDaemons()).toEqual([]);
  });

  it('leaves out a stopped daemon whose pid is null', () => {
    writeFile(stateFile('rate-limit-daemon.json'), JSON.stringify({ pid: null, isRunning: false }));
    expect(mod.unversionedDaemons()).toEqual([]);
  });

  it('gives an empty list when no daemon has state', () => {
    expect(mod.unversionedDaemons()).toEqual([]);
  });
});

describe('running version', () => {
  it('is read from this package when the module loads', () => {
    expect(mod.RUNNING_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('lets nextDaemonCode default to this package for a higher recorded version', () => {
    const npm = packageRoot(join(home, 'npm'), '999.0.0');
    expect(mod.announceDaemonCode(npm)).toBe('written');
    expect(mod.nextDaemonCode()).toMatchObject({ version: '999.0.0', root: npm });
  });
});

describe('version in the event-watch and pr-watch records', () => {
  const eventWatchRecord = () => stateFile('event-watch', 'daemon.json');
  const prWatchPidFile = () => stateFile('pr-watch', 'daemon.pid');
  const readJson = (file: string): Record<string, unknown> => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

  /** A module the pr-watch child imports; it stays alive until the daemon is stopped. */
  function prWatchFixture(): string {
    const file = join(home, 'pr-watch-fixture.mjs');
    writeFile(file, 'export function runDaemonProcess() { setInterval(() => {}, 1000); }\n');
    return file;
  }

  it('event-watch records its version while OMC_DAEMON_HANDOFF=1', () => {
    expect(startBackground(['event-watch'], () => process.pid).status).toBe('started');
    expect(readJson(eventWatchRecord()).version).toBe(mod.RUNNING_VERSION);
  });

  it('event-watch records no version while OMC_DAEMON_HANDOFF is unset', () => {
    delete process.env.OMC_DAEMON_HANDOFF;
    expect(startBackground(['event-watch'], () => process.pid).status).toBe('started');
    expect(readJson(eventWatchRecord())).not.toHaveProperty('version');
  });

  it('event-watch reads its running daemon from a record with or without the version', () => {
    startBackground(['event-watch'], () => process.pid);
    expect(runningDaemon()?.pid).toBe(process.pid);
    writeFile(eventWatchRecord(), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    expect(runningDaemon()?.pid).toBe(process.pid);
  });

  it('does not name an event-watch daemon whose record was written with the switch on', () => {
    startBackground(['event-watch'], () => process.pid);
    expect(mod.unversionedDaemons()).toEqual([]);
  });

  it('names an event-watch daemon started with the switch off once the switch is on', () => {
    delete process.env.OMC_DAEMON_HANDOFF;
    startBackground(['event-watch'], () => process.pid);
    process.env.OMC_DAEMON_HANDOFF = '1';
    expect(mod.unversionedDaemons()).toEqual([EVENT_WATCH]);
  });

  it.skipIf(process.platform === 'win32')('pr-watch writes its version into the pid file while OMC_DAEMON_HANDOFF=1', () => {
    const root = stateFile('pr-watch');
    try {
      expect(startPrWatchDaemon(root, { ...process.env, OMC_DAEMON_HANDOFF: '1' }, { modulePath: prWatchFixture() }).success).toBe(true);
      expect(readJson(prWatchPidFile()).version).toBe(mod.RUNNING_VERSION);
      expect(mod.unversionedDaemons()).toEqual([]);
    } finally {
      stopPrWatchDaemon(root);
    }
  });

  it.skipIf(process.platform === 'win32')('names a pr-watch daemon started with the switch off once the switch is on', () => {
    const root = stateFile('pr-watch');
    const env = { ...process.env };
    delete env.OMC_DAEMON_HANDOFF;
    try {
      expect(startPrWatchDaemon(root, env, { modulePath: prWatchFixture() }).success).toBe(true);
      expect(readJson(prWatchPidFile())).not.toHaveProperty('version');
      // beforeEach sets the switch on for process.env, so the note applies here.
      expect(mod.unversionedDaemons()).toEqual([PR_WATCH]);
    } finally {
      stopPrWatchDaemon(root);
    }
  });
});
