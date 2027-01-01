/**
 * The program start scripts/service-launch.mjs: which code it runs, how it counts failures, how it restarts, and what its
 * state file holds. Each child is a fixture bridge/cli.cjs that does what its plan file says, so no OMC install is needed.
 * The waits between restarts are recorded through an injected sleep, so the tests do not wait for them.
 */

import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const LAUNCHER = fileURLToPath(new URL('../../../../scripts/service-launch.mjs', import.meta.url));

/** A code root's bridge/cli.cjs. It logs each run, reads its next step from the plan file and exits with that step's code. */
const FIXTURE = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const log = process.env.LAUNCH_TEST_LOG;
const args = process.argv.slice(2);
if (args[0] === 'service' && args[1] === 'notify-gave-up') {
  fs.appendFileSync(log, 'notify ' + args[2] + '\n');
  process.exit(0);
}
fs.appendFileSync(log, JSON.stringify({
  root: path.join(__dirname, '..'),
  args,
  example: process.env.LAUNCH_TEST_EXAMPLE ?? null,
  service: process.env.OMC_SERVICE ?? null,
  name: process.env.OMC_SERVICE_NAME ?? null,
  launcher: process.env.OMC_SERVICE_LAUNCHER ?? null,
  telegram: process.env.OMC_TELEGRAM ?? null,
  quotaWait: process.env.OMC_PANEL_QUOTA_WAIT ?? null,
  proxy: process.env.HTTPS_PROXY ?? null,
  anthropic: process.env.ANTHROPIC_API_KEY ?? null,
  stateDir: process.env.OMC_STATE_DIR ?? null,
}) + '\n');
const planFile = process.env.LAUNCH_TEST_PLAN;
const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
const step = plan.length > 0 ? plan.shift() : { exit: 0 };
fs.writeFileSync(planFile, JSON.stringify(plan));
if (step.bumpTo) {
  const root = path.join(process.env.CLAUDE_CONFIG_DIR, 'plugins', 'cache', 'omc', 'oh-my-claudecode', step.bumpTo);
  fs.mkdirSync(path.join(root, 'bridge'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: step.bumpTo }));
  fs.copyFileSync(__filename, path.join(root, 'bridge', 'cli.cjs'));
}
if (step.settings !== undefined) fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), step.settings);
if (step.wait) {
  process.on('SIGTERM', () => { fs.appendFileSync(log, 'term\n'); process.exit(0); });
  fs.appendFileSync(log, 'ready\n');
  setInterval(() => {}, 1000);
} else if (step.bytes) {
  process.stdout.write('x'.repeat(step.bytes), () => process.exit(step.exit));
} else {
  process.exit(step.exit);
}
`;

interface LaunchDeps {
  env: NodeJS.ProcessEnv;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  out: (text: string) => void;
  err: (text: string) => void;
  platform?: NodeJS.Platform;
}

interface ChildRun {
  root: string;
  args: string[];
  example: string | null;
  service: string | null;
  name: string | null;
  launcher: string | null;
  telegram: string | null;
  quotaWait: string | null;
  proxy: string | null;
  anthropic: string | null;
  stateDir: string | null;
}

interface ServiceRecord {
  pid: number | null;
  start_identity: string | null;
  started_at: string | null;
  version: string | null;
  failures: string[];
  last_exit: number | null;
  last_exit_at: string | null;
  stopped_at: string | null;
  gave_up_at: string | null;
  reason: string | null;
}

type RunLaunch = (argv: string[], deps: LaunchDeps) => Promise<number>;

let runLaunch: RunLaunch;

beforeAll(async () => {
  const launch = (await import(pathToFileURL(LAUNCHER).href)) as { runLaunch: RunLaunch };
  runLaunch = launch.runLaunch;
});

let tmp: string;
let env: NodeJS.ProcessEnv;
let stateDir: string;
let servicesDir: string;
let configDir: string;
let planFile: string;
let logFile: string;
let sleeps: number[];
let stdout: string;
let stderr: string;

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-service-launch-')));
  stateDir = join(tmp, 'state');
  servicesDir = join(tmp, '.omc', 'services');
  configDir = join(tmp, 'claude');
  planFile = join(tmp, 'plan.json');
  logFile = join(tmp, 'runs.log');
  sleeps = [];
  stdout = '';
  stderr = '';
  env = {
    ...process.env,
    HOME: tmp,
    USERPROFILE: tmp,
    OMC_STATE_DIR: stateDir,
    OMC_HOME: join(tmp, 'omc-home'),
    CLAUDE_CONFIG_DIR: configDir,
    LAUNCH_TEST_LOG: logFile,
    LAUNCH_TEST_PLAN: planFile,
  };
  delete env.OMC_SERVICE;
  delete env.OMC_SERVICE_NAME;
  delete env.OMC_SERVICE_LAUNCHER;
  delete env.OMC_CLAUDE_CONFIG_DIR;
  delete env.OMC_TELEGRAM;
  delete env.OMC_PANEL_QUOTA_WAIT;
  delete env.OMC_RECOVER;
  delete env.HTTPS_PROXY;
  delete env.ANTHROPIC_API_KEY;
  delete env.OMC_EVENT_WATCH;
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function deps(): LaunchDeps {
  return {
    env,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    out: (text) => {
      stdout += text;
    },
    err: (text) => {
      stderr += text;
    },
  };
}

/** Writes a usable code root: a package.json with the version and the fixture as bridge/cli.cjs. */
function codeAt(root: string, version: string): string {
  mkdirSync(join(root, 'bridge'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }));
  writeFileSync(join(root, 'bridge', 'cli.cjs'), FIXTURE);
  return root;
}

function pluginRoot(version: string): string {
  return codeAt(join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', version), version);
}

/** Announces `root` in the daemon-code record, where the daemons keep it under the OMC state root. */
function announce(root: string, version: string): void {
  const file = join(tmp, 'omc-home', 'state', 'daemon-code.json');
  mkdirSync(join(tmp, 'omc-home', 'state'), { recursive: true });
  writeFileSync(file, JSON.stringify({ version, root, source: 'test', announcedAt: new Date().toISOString() }));
}

function recordNpm(root: string, name = 'wait'): void {
  mkdirSync(servicesDir, { recursive: true });
  writeFileSync(join(servicesDir, `${name}.install.json`), JSON.stringify({ npmRoot: root }));
}

function setPlan(steps: object[]): void {
  writeFileSync(planFile, JSON.stringify(steps));
}

/** Turns the event-watch switch on in settings.json, where the service reads it. */
function enableEventWatch(): void {
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_EVENT_WATCH: '1' } }));
}

/** A sleep that records the pause and then ends the run by rejecting, so a launcher that keeps pausing cannot loop forever. */
function endAtPause(): (ms: number) => Promise<void> {
  return async (ms: number): Promise<void> => {
    sleeps.push(ms);
    throw new Error('paused');
  };
}

function childRuns(): ChildRun[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as ChildRun);
}

function notifications(): string[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('notify '));
}

function statePath(name = 'wait'): string {
  return join(servicesDir, `${name}.json`);
}

function record(name = 'wait'): ServiceRecord {
  return JSON.parse(readFileSync(statePath(name), 'utf8')) as ServiceRecord;
}

describe('which code the program start runs', () => {
  it('runs the announced 5.32.0 code, and --which reports it without writing the state', async () => {
    const plugin = pluginRoot('5.32.0');
    recordNpm(codeAt(join(tmp, 'npm'), '5.31.1'));
    announce(plugin, '5.32.0');
    setPlan([{ exit: 0 }]);

    expect(await runLaunch(['wait', '--which'], deps())).toBe(0);
    expect(stdout).toBe(`${JSON.stringify({ version: '5.32.0', root: plugin })}\n`);
    expect(existsSync(statePath())).toBe(false);

    expect(await runLaunch(['wait'], deps())).toBe(0);
    expect(childRuns().map((run) => run.root)).toEqual([plugin]);
    expect(record().version).toBe('5.32.0');

    const before = readFileSync(statePath(), 'utf8');
    stdout = '';
    expect(await runLaunch(['wait', '--which'], deps())).toBe(0);
    expect(stdout).toBe(`${JSON.stringify({ version: '5.32.0', root: plugin })}\n`);
    expect(readFileSync(statePath(), 'utf8')).toBe(before);
  });

  it('runs the npm code when nothing is announced, even with a newer plugin version present', async () => {
    const npm = codeAt(join(tmp, 'npm'), '5.31.1');
    pluginRoot('5.32.0');
    recordNpm(npm);
    setPlan([{ exit: 0 }]);

    expect(await runLaunch(['wait'], deps())).toBe(0);
    expect(childRuns().map((run) => run.root)).toEqual([npm]);
    expect(record().version).toBe('5.31.1');
  });

  it('prints nothing and exits 1 with --which when there is no usable code', async () => {
    expect(await runLaunch(['wait', '--which'], deps())).toBe(1);
    expect(stdout).toBe('');
    expect(existsSync(statePath())).toBe(false);
  });
});

describe('the environment file and the way the program start is run', () => {
  it('finds the code from the environment file alone, and keeps the service file in the home', async () => {
    const plugin = pluginRoot('5.32.0');
    const envFile = join(tmp, 'wait.env.json');
    writeFileSync(envFile, JSON.stringify({ CLAUDE_CONFIG_DIR: configDir, OMC_STATE_DIR: stateDir }));
    setPlan([{ exit: 0 }]);
    const bareEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: tmp,
      USERPROFILE: tmp,
      LAUNCH_TEST_LOG: logFile,
      LAUNCH_TEST_PLAN: planFile,
    };
    for (const key of ['CLAUDE_CONFIG_DIR', 'OMC_CLAUDE_CONFIG_DIR', 'OMC_STATE_DIR', 'OMC_HOME', 'XDG_STATE_HOME']) {
      delete bareEnv[key];
    }
    const bare = { ...deps(), env: bareEnv };

    expect(await runLaunch(['wait', '--which', '--env-file', envFile], bare)).toBe(0);
    expect(stdout).toBe(`${JSON.stringify({ version: '5.32.0', root: plugin })}\n`);

    expect(await runLaunch(['wait', '--env-file', envFile], bare)).toBe(0);
    expect(childRuns()[0].root).toBe(plugin);
    expect(record().version).toBe('5.32.0');
  });

  it('runs --which through a symlinked directory, as when the state directory is a link', () => {
    const plugin = pluginRoot('5.32.0');
    const real = join(tmp, 'real');
    mkdirSync(real);
    copyFileSync(LAUNCHER, join(real, 'launch.mjs'));
    const link = join(tmp, 'link');
    symlinkSync(real, link, 'junction');

    const result = spawnSync(process.execPath, [join(link, 'launch.mjs'), 'wait', '--which'], { env, encoding: 'utf8' });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${JSON.stringify({ version: '5.32.0', root: plugin })}\n`);
  });
});

describe('the arguments after the name', () => {
  it('passes every argument through when there is no environment file, with --restart-self first', async () => {
    pluginRoot('5.32.0');
    enableEventWatch();
    setPlan([{ exit: 0 }]);

    expect(await runLaunch(['event-watch', '--restart-self', '--git', '/repo', '--rules-only'], deps())).toBe(0);
    expect(childRuns()[0].args).toEqual(['event-watch', '--foreground', '--git', '/repo', '--rules-only']);
    expect(sleeps).toEqual([]);
  });

  it('keeps --which when it comes first and there is no environment file, and starts nothing', async () => {
    const plugin = pluginRoot('5.32.0');

    expect(await runLaunch(['event-watch', '--which', '--rules-only'], deps())).toBe(0);
    expect(stdout).toBe(`${JSON.stringify({ version: '5.32.0', root: plugin })}\n`);
    expect(childRuns()).toEqual([]);
    expect(existsSync(statePath('event-watch'))).toBe(false);
  });

  it('takes the environment file and --restart-self in either order, and passes the rest in order', async () => {
    pluginRoot('5.32.0');
    const envFile = join(tmp, 'watch.env.json');
    writeFileSync(envFile, JSON.stringify({ LAUNCH_TEST_EXAMPLE: 'from-file' }));
    enableEventWatch();
    setPlan([{ exit: 2 }, { exit: 0 }]);

    expect(await runLaunch(['event-watch', '--env-file', envFile, '--restart-self', '--rules-only'], deps())).toBe(0);
    expect(sleeps).toEqual([10_000]);
    expect(childRuns().map((run) => [run.example, run.args])).toEqual([
      ['from-file', ['event-watch', '--foreground', '--rules-only']],
      ['from-file', ['event-watch', '--foreground', '--rules-only']],
    ]);
  });

  it('keeps the arguments on both sides of the environment file, and drops only the file and its path', async () => {
    pluginRoot('5.32.0');
    const envFile = join(tmp, 'watch.env.json');
    writeFileSync(envFile, JSON.stringify({ LAUNCH_TEST_EXAMPLE: 'from-file' }));
    enableEventWatch();
    setPlan([{ exit: 0 }]);

    expect(await runLaunch(['event-watch', '--rules-only', '--env-file', envFile, '--git', '/repo'], deps())).toBe(0);
    expect(childRuns()[0]).toMatchObject({
      example: 'from-file',
      args: ['event-watch', '--foreground', '--rules-only', '--git', '/repo'],
    });
  });
});

describe('settings.json and the program start', () => {
  it('gives the child the OMC_* values of settings.json, and settings.json wins over the shell', async () => {
    pluginRoot('5.32.0');
    writeFileSync(
      join(configDir, 'settings.json'),
      JSON.stringify({ env: { OMC_TELEGRAM: '1', OMC_PANEL_QUOTA_WAIT: '0', LAUNCH_TEST_EXAMPLE: 'not-omc' } }),
    );
    env.OMC_PANEL_QUOTA_WAIT = '1';
    setPlan([{ exit: 0 }]);

    expect(await runLaunch(['wait'], deps())).toBe(0);
    expect(childRuns()[0]).toMatchObject({ telegram: '1', quotaWait: '0', example: null });
  });

  it('reads the state directory from settings.json when the shell does not set it', async () => {
    pluginRoot('5.32.0');
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_STATE_DIR: stateDir } }));
    delete env.OMC_STATE_DIR;
    setPlan([{ exit: 0 }]);

    expect(await runLaunch(['wait'], deps())).toBe(0);
    expect(record().version).toBe('5.32.0');
    expect(childRuns()[0].stateDir).toBe(stateDir);
    expect(existsSync(join(servicesDir, 'wait.json'))).toBe(true);
  });

  it('gives the child the OMC_STATE_DIR of settings.json over the shell, and keeps the service file in the home', async () => {
    pluginRoot('5.32.0');
    const otherState = join(tmp, 'other-state');
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_STATE_DIR: otherState } }));
    setPlan([{ exit: 0 }]);

    expect(await runLaunch(['wait'], deps())).toBe(0);
    expect(childRuns()[0].stateDir).toBe(otherState);
    expect(record().version).toBe('5.32.0');
    expect(existsSync(join(stateDir, 'services', 'wait.json'))).toBe(false);
  });

  it('lets settings.json win over --env-file, and uses the file value when settings.json has no entry', async () => {
    pluginRoot('5.32.0');
    const envFile = join(tmp, 'wait.env.json');
    writeFileSync(envFile, JSON.stringify({ OMC_TELEGRAM: '1' }));
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_TELEGRAM: '0' } }));
    setPlan([{ exit: 0 }, { exit: 0 }]);

    expect(await runLaunch(['wait', '--env-file', envFile], deps())).toBe(0);
    expect(childRuns()[0].telegram).toBe('0');

    rmSync(join(configDir, 'settings.json'));
    expect(await runLaunch(['wait', '--env-file', envFile], deps())).toBe(0);
    expect(childRuns()[1].telegram).toBe('1');
  });

  it('starts the child again at once with the new settings after it exits 75 on the same version, with no failure', async () => {
    pluginRoot('5.32.0');
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_TELEGRAM: '1' } }));
    setPlan([{ exit: 75, settings: JSON.stringify({ env: { OMC_TELEGRAM: '0' } }) }, { exit: 0 }]);

    expect(await runLaunch(['wait'], deps())).toBe(0);
    expect(childRuns().map((run) => run.telegram)).toEqual(['1', '0']);
    expect(sleeps).toEqual([]);
    expect(record().failures).toEqual([]);
  });

  it('keeps the last good settings while settings.json is broken between children, and reports it once', async () => {
    pluginRoot('5.32.0');
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_TELEGRAM: '1' } }));
    setPlan([{ exit: 75, settings: '{ "env": ' }, { exit: 75 }, { exit: 0 }]);

    expect(await runLaunch(['wait'], deps())).toBe(0);
    expect(childRuns().map((run) => run.telegram)).toEqual(['1', '1', '1']);
    expect(sleeps).toEqual([10_000, 10_000]);
    expect(stderr.split('\n').filter((line) => line.includes('settings.json'))).toHaveLength(1);
  });

  it('starts without settings.json values when it is broken from the first start, and reports it once', async () => {
    pluginRoot('5.32.0');
    writeFileSync(join(configDir, 'settings.json'), '{ "env": ');
    const envFile = join(tmp, 'wait.env.json');
    writeFileSync(envFile, JSON.stringify({ OMC_TELEGRAM: '1' }));
    setPlan([{ exit: 0 }]);

    expect(await runLaunch(['wait', '--env-file', envFile], deps())).toBe(0);
    expect(childRuns()[0].telegram).toBe('1');
    expect(stderr.split('\n').filter((line) => line.includes('settings.json'))).toHaveLength(1);
  });

  it('does not run event-watch while settings.json has no OMC_EVENT_WATCH=1, and starts it when settings.json turns it on', async () => {
    pluginRoot('5.32.0');
    setPlan([{ exit: 0 }]);
    const turnOn = async (ms: number): Promise<void> => {
      sleeps.push(ms);
      writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_EVENT_WATCH: '1' } }));
    };

    expect(await runLaunch(['event-watch'], { ...deps(), sleep: turnOn })).toBe(0);
    expect(sleeps).toEqual([30_000]);
    expect(childRuns().map((run) => run.args)).toEqual([['event-watch', '--foreground']]);
  });

  it('does not run event-watch when only the unit says OMC_EVENT_WATCH=1 and settings.json has no switch', async () => {
    pluginRoot('5.32.0');
    env.OMC_EVENT_WATCH = '1';
    setPlan([{ exit: 0 }]);

    await expect(runLaunch(['event-watch'], { ...deps(), sleep: endAtPause() })).rejects.toThrow('paused');
    expect(sleeps).toEqual([30_000]);
    expect(childRuns()).toEqual([]);
  });

  it('does not start event-watch again after 75 once settings.json no longer sets its switch', async () => {
    pluginRoot('5.32.0');
    env.OMC_EVENT_WATCH = '1';
    enableEventWatch();
    setPlan([{ exit: 75, settings: JSON.stringify({ env: {} }) }, { exit: 0 }]);

    await expect(runLaunch(['event-watch'], { ...deps(), sleep: endAtPause() })).rejects.toThrow('paused');
    expect(childRuns()).toHaveLength(1);
    expect(sleeps).toEqual([30_000]);
  });

  it('runs no recover child when only the unit says OMC_RECOVER=1', async () => {
    pluginRoot('5.32.0');
    env.OMC_RECOVER = '1';
    setPlan([{ exit: 0 }]);

    expect(await runLaunch(['recover'], deps())).toBe(0);
    expect(childRuns()).toEqual([]);
  });

  it('runs no recover child while settings.json sets OMC_RECOVER to 0, and exits 0', async () => {
    pluginRoot('5.32.0');
    env.OMC_RECOVER = '1';
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_RECOVER: '0' } }));
    setPlan([{ exit: 0 }]);

    expect(await runLaunch(['recover'], deps())).toBe(0);
    expect(childRuns()).toEqual([]);
    expect(sleeps).toEqual([]);
    expect(record('recover').last_exit).toBe(0);
  });

  it('gives the proxy to event-watch and reply-listener but not to recover, and the API key to reply-listener only', async () => {
    pluginRoot('5.32.0');
    writeFileSync(
      join(configDir, 'settings.json'),
      JSON.stringify({
        env: {
          OMC_RECOVER: '1',
          OMC_EVENT_WATCH: '1',
          HTTPS_PROXY: 'http://user:pass@proxy:3128',
          ANTHROPIC_API_KEY: 'key-from-settings',
        },
      }),
    );
    for (const name of ['recover', 'event-watch', 'reply-listener']) {
      setPlan([{ exit: 0 }]);
      expect(await runLaunch([name], deps())).toBe(0);
    }

    expect(childRuns().map((run) => [run.args[0], run.proxy, run.anthropic])).toEqual([
      ['recover', null, null],
      ['event-watch', 'http://user:pass@proxy:3128', null],
      ['service', 'http://user:pass@proxy:3128', 'key-from-settings'],
    ]);
  });
});

describe('failures, restarts and the give-up rule', () => {
  it('counts an announced root that has no usable code: six starts, the sixth gives up with exit 0', async () => {
    const broken = join(tmp, 'broken');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'package.json'), JSON.stringify({ version: '5.32.0' }));
    announce(broken, '5.32.0');

    const codes: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) codes.push(await runLaunch(['wait'], deps()));

    expect(codes).toEqual([1, 1, 1, 1, 1, 0]);
    expect(sleeps).toEqual([]);
    const state = record();
    expect(state.failures).toHaveLength(6);
    expect(state.gave_up_at).not.toBeNull();
    expect(state.reason).toBe('no usable code');
    expect(childRuns()).toEqual([]);
  });

  it('starts the newer version at once after 75 ten times, and records no failure', async () => {
    pluginRoot('5.32.0');
    const steps: object[] = Array.from({ length: 10 }, (_, index) => ({ exit: 75, bumpTo: `5.32.${index + 1}` }));
    setPlan([...steps, { exit: 0 }]);

    expect(await runLaunch(['wait'], deps())).toBe(0);
    expect(childRuns()).toHaveLength(11);
    expect(record().failures).toEqual([]);
    expect(record().version).toBe('5.32.10');
    expect(sleeps).toEqual([]);
  });

  it('counts 75 with the same version as a failure, waits 10 s each time, and gives up at the sixth', async () => {
    const plugin = pluginRoot('5.32.0');
    setPlan(Array.from({ length: 6 }, () => ({ exit: 75 })));

    expect(await runLaunch(['wait'], deps())).toBe(0);
    expect(childRuns()).toHaveLength(6);
    expect(sleeps).toEqual([10_000, 10_000, 10_000, 10_000, 10_000]);
    const state = record();
    expect(state.failures).toHaveLength(6);
    expect(state.gave_up_at).not.toBeNull();
    expect(state.reason).toContain('5.32.0');
    expect(notifications()).toEqual(['notify wait']);
    expect(childRuns()[0].root).toBe(plugin);
  });

  it('counts 75 on the same version while settings.json is unchanged, and gives up at the sixth', async () => {
    pluginRoot('5.32.0');
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_TELEGRAM: '1' } }));
    setPlan(Array.from({ length: 6 }, () => ({ exit: 75 })));

    expect(await runLaunch(['wait'], deps())).toBe(0);
    expect(childRuns()).toHaveLength(6);
    expect(sleeps).toEqual([10_000, 10_000, 10_000, 10_000, 10_000]);
    expect(record().failures).toHaveLength(6);
    expect(record().gave_up_at).not.toBeNull();
  });

  it('waits 30 s on 76 and records no failure', async () => {
    pluginRoot('5.32.0');
    setPlan([{ exit: 76 }, { exit: 0 }]);

    expect(await runLaunch(['wait'], deps())).toBe(0);
    expect(sleeps).toEqual([30_000]);
    expect(record().failures).toEqual([]);
    expect(childRuns()).toHaveLength(2);
  });

  it('returns the child exit code after a failure, unless --restart-self keeps the program alive', async () => {
    pluginRoot('5.32.0');
    setPlan([{ exit: 2 }]);
    expect(await runLaunch(['wait'], deps())).toBe(2);
    expect(sleeps).toEqual([]);
    expect(record().failures).toHaveLength(1);

    setPlan([{ exit: 2 }, { exit: 0 }]);
    expect(await runLaunch(['wait', '--restart-self'], deps())).toBe(0);
    expect(sleeps).toEqual([10_000]);
    expect(childRuns()).toHaveLength(3);
    expect(record().last_exit).toBe(0);
  });
});

describe('what the child gets', () => {
  it('runs the service command with the service variables and the values of the environment file', async () => {
    const plugin = pluginRoot('5.32.0');
    const envFile = join(tmp, 'wait.env.json');
    writeFileSync(envFile, JSON.stringify({ LAUNCH_TEST_EXAMPLE: 'from-file' }));
    setPlan([{ exit: 0 }]);

    expect(await runLaunch(['wait', '--env-file', envFile], deps())).toBe(0);
    expect(childRuns()).toEqual([
      {
        root: plugin,
        args: ['wait', 'daemon', 'start', '-f'],
        example: 'from-file',
        service: '1',
        name: 'wait',
        launcher: LAUNCHER,
        telegram: null,
        quotaWait: null,
        proxy: null,
        anthropic: null,
        stateDir,
      },
    ]);
  });

  it('keeps the child output in wait.log on Windows, and moves the log aside at 1 MiB', async () => {
    pluginRoot('5.32.0');
    setPlan([{ bytes: 2 * 1024 * 1024, exit: 0 }]);

    expect(await runLaunch(['wait'], { ...deps(), platform: 'win32' })).toBe(0);
    const log = join(servicesDir, 'wait.log');
    expect(statSync(log).size).toBeLessThanOrEqual(1024 * 1024);
    expect(statSync(`${log}.1`).size).toBeGreaterThan(0);
  });

  it('writes the child output to wait.log on Windows, in full', async () => {
    pluginRoot('5.32.0');
    setPlan([{ bytes: 5, exit: 0 }]);

    expect(await runLaunch(['wait'], { ...deps(), platform: 'win32' })).toBe(0);
    expect(readFileSync(join(servicesDir, 'wait.log'), 'utf8')).toBe('xxxxx');
    expect(existsSync(join(servicesDir, 'wait.log.1'))).toBe(false);
  });

  it('leaves the child output on the inherited streams outside Windows, and writes no log', async () => {
    pluginRoot('5.32.0');
    setPlan([{ bytes: 5, exit: 0 }]);

    expect(await runLaunch(['wait'], deps())).toBe(0);
    expect(existsSync(join(servicesDir, 'wait.log'))).toBe(false);
  });

  it('passes the arguments given after event-watch to its foreground command', async () => {
    pluginRoot('5.32.0');
    enableEventWatch();
    setPlan([{ exit: 0 }]);

    expect(await runLaunch(['event-watch', '--rules-only'], deps())).toBe(0);
    expect(childRuns()[0].args).toEqual(['event-watch', '--foreground', '--rules-only']);
    expect(record('event-watch').version).toBe('5.32.0');
  });

  it('refuses an unknown service and arguments that a service does not take', async () => {
    expect(await runLaunch(['nope'], deps())).toBe(2);
    expect(stderr).toContain('usage');
    expect(await runLaunch(['recover', 'extra'], deps())).toBe(2);
    expect(childRuns()).toEqual([]);
  });
});

describe('SIGTERM', () => {
  const onPosix = process.platform === 'win32' ? it.skip : it;

  onPosix('reaches the child, which stops, and the stop is recorded', async () => {
    pluginRoot('5.32.0');
    setPlan([{ wait: true }]);
    const child = spawn(process.execPath, [LAUNCHER, 'wait'], { env, stdio: 'ignore' });
    try {
      await until(() => logLines().includes('ready'));

      expect(await terminate(child)).toBe(0);
      expect(logLines()).toContain('term');
      expect(record().stopped_at).not.toBeNull();
    } finally {
      killIfAlive(child);
    }
  }, 30_000);

  onPosix('ends at once when SIGTERM arrives during the 30 s pause after code 76', async () => {
    pluginRoot('5.32.0');
    setPlan([{ exit: 76 }]);
    const child = spawn(process.execPath, [LAUNCHER, 'wait'], { env, stdio: 'ignore' });
    try {
      await until(() => existsSync(statePath()) && record().last_exit === 76);

      expect(await terminate(child)).toBe(0);
    } finally {
      killIfAlive(child);
    }
  }, 30_000);
});

/** Sends SIGTERM and resolves with the exit code, or 'hung' when the process is still alive 10 s later. */
function terminate(child: ChildProcess): Promise<number | null | 'hung'> {
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
  });
  const hung = new Promise<'hung'>((resolve) => {
    const timer = setTimeout(() => resolve('hung'), 10_000);
    void exited.then(() => clearTimeout(timer));
  });
  child.kill('SIGTERM');
  return Promise.race([exited, hung]);
}

/** Kills the process when it is still running, so a failed check does not leave it behind. */
function killIfAlive(child: ChildProcess): void {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

/** The lines of the fixture log. Checks compare whole lines, so a word inside a path does not match. */
function logLines(): string[] {
  return existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n') : [];
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('the condition was not reached in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
