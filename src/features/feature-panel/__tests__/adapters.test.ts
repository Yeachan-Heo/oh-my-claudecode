import { createRequire } from 'node:module';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { failureText, runProgram, type RunOutcome, type Site } from '../adapters/command.js';
import { createAdapters } from '../adapters/index.js';

// The commands run the source CLI through tsx, so the test does not depend on the built bundle (bridge/cli.cjs).
const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'index.ts');
const TSX_LOADER = pathToFileURL(createRequire(join(REPO_ROOT, 'package.json')).resolve('tsx/esm')).href;

const GUARD_RULE = 'infra-terraform-destroy';
const POLICY = 'block-rm-rf';
const WINDOWS = process.platform === 'win32';

// Every path the adapters can touch lives under one temporary root; the real home is never used.
const KEYS = ['HOME', 'CLAUDE_CONFIG_DIR', 'OMC_HOME', 'CODEX_HOME', 'OMC_DISABLE_TELEMETRY', 'OMC_COMPUTER'] as const;

let root: string;
let home: string;
let claude: string;
let project: string;
let omcHome: string;
let codex: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-adapters-'));
  home = join(root, 'home');
  claude = join(root, 'claude');
  omcHome = join(root, 'omc');
  codex = join(root, 'codex');
  project = join(root, 'project');
  for (const dir of [home, claude, omcHome, codex, join(project, '.git')]) mkdirSync(dir, { recursive: true });
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  Object.assign(process.env, { HOME: home, CLAUDE_CONFIG_DIR: claude, OMC_HOME: omcHome, CODEX_HOME: codex });
  delete process.env.OMC_DISABLE_TELEMETRY;
  delete process.env.OMC_COMPUTER;
});

afterEach(() => {
  for (const key of KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
});

const siteOf = (): Site => ({ cwd: project, home, omc: [process.execPath, '--import', TSX_LOADER, CLI_ENTRY] });
const adapters = () => createAdapters(siteOf);

// What the panel passes to a command: this test's paths and no setting of the developer.
function commandEnv(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: claude, OMC_HOME: omcHome, CODEX_HOME: codex };
}

// `omc mobile enable` refuses unless adb is on the PATH of the command (missingToolReason), so the command gets a stand-in adb first.
function mobileEnv(): NodeJS.ProcessEnv {
  const bin = join(root, 'mobile-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'adb'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(bin, 'adb'), 0o755);
  return { ...commandEnv(), PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` };
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

describe('command runner', () => {
  it('reports a non-zero exit with its code, and no output comes back', async () => {
    const script = join(root, 'noisy.mjs');
    writeFileSync(script, "process.stdout.write('token-abc-123'); process.stderr.write('token-abc-123'); process.exit(3);\n");
    const outcome = await runProgram([process.execPath, script], { env: commandEnv() });
    expect(outcome).toEqual({ status: 'failed', code: 3 });
    expect(JSON.stringify(outcome)).not.toContain('token-abc-123');
    expect(failureText(outcome as Exclude<RunOutcome, { status: 'ok' }>, 'omc gui install')).toBe('`omc gui install` failed (exit 3). Run it in a terminal to see why.');
  });

  it('reports a program past its time limit as a timeout', async () => {
    const script = join(root, 'slow.mjs');
    writeFileSync(script, 'setTimeout(() => {}, 60000);\n');
    const outcome = await runProgram([process.execPath, script], { env: commandEnv(), timeoutMs: 300 });
    expect(outcome).toEqual({ status: 'timeout' });
    expect(failureText(outcome as Exclude<RunOutcome, { status: 'ok' }>, 'omc wait daemon start')).toBe('`omc wait daemon start` did not finish in time.');
  });

  it('reports a program that does not exist as unstarted', async () => {
    const outcome = await runProgram([join(root, 'no-such-program')], { env: commandEnv() });
    expect(outcome).toEqual({ status: 'unstarted' });
  });
});

describe.skipIf(WINDOWS)('guard-set adapter', () => {
  it('is on in observe mode after enabling', async () => {
    const guard = adapters()['guard-set'];
    expect(guard.read()).toEqual({ state: 'off' });

    const result = await guard.apply('on', { env: commandEnv() });
    expect(result.ok).toBe(true);
    expect(guard.read()).toEqual({ state: 'on', mode: 'observe', note: 'Logs matches, does not block them.' });
  }, 120_000);

  it('refuses a disable with the cause while a project file still enables a rule, and changes nothing', async () => {
    const guard = adapters()['guard-set'];
    expect((await guard.apply('on', { env: commandEnv() })).ok).toBe(true);
    const userFile = join(home, '.omc', 'tool-policies.json');
    const userBefore = readFileSync(userFile, 'utf8');
    writeJson(join(project, '.omc', 'tool-policies.json'), { enabledPolicies: [GUARD_RULE] });

    const result = await guard.apply('off', { env: commandEnv() });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('project or local switch file');
    expect(result.message).not.toContain(project);
    expect(readFileSync(userFile, 'utf8')).toBe(userBefore);
  }, 120_000);

  it('turns off again when no project file enables a rule', async () => {
    const guard = adapters()['guard-set'];
    await guard.apply('on', { env: commandEnv() });
    const result = await guard.apply('off', { env: commandEnv() });
    expect(result.ok).toBe(true);
    expect(guard.read()).toEqual({ state: 'off' });
  }, 120_000);
});

describe.skipIf(WINDOWS)('policy adapter', () => {
  it('enables one policy in the user file, and the read follows', async () => {
    const policy = adapters().policy;
    const result = await policy.apply('on', { env: commandEnv(), item: POLICY });
    expect(result.ok).toBe(true);
    expect(policy.read(POLICY)).toEqual({ state: 'on', mode: 'enforce' });
  }, 120_000);

  it('refuses a disable while a project file enables the policy', async () => {
    const policy = adapters().policy;
    expect((await policy.apply('on', { env: commandEnv(), item: POLICY })).ok).toBe(true);
    writeJson(join(project, '.omc', 'tool-policies.json'), { enabledPolicies: [POLICY] });
    const result = await policy.apply('off', { env: commandEnv(), item: POLICY });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('project or local switch file');
  }, 120_000);

  it('disables a policy of the user file when the working directory is the home directory', async () => {
    const atHome = createAdapters((): Site => ({ cwd: home, home, omc: [process.execPath, '--import', TSX_LOADER, CLI_ENTRY] })).policy;
    expect((await atHome.apply('on', { env: commandEnv(), item: POLICY })).ok).toBe(true);
    const result = await atHome.apply('off', { env: commandEnv(), item: POLICY });
    expect(result).toEqual({ ok: true, message: 'Disabled in your user switch file.' });
    expect(atHome.read(POLICY)).toEqual({ state: 'off' });
  }, 120_000);

  it('refuses a name that is not in the catalog without running a command', async () => {
    const result = await adapters().policy.apply('on', { env: commandEnv(), item: 'no-such-policy' });
    expect(result).toEqual({ ok: false, message: 'Unknown policy; nothing was changed.' });
  });
});

describe.skipIf(WINDOWS)('mobile adapter', () => {
  it('adds the server to the user scope and never changes the project .mcp.json', async () => {
    const mobile = adapters().mobile;
    const mcp = join(project, '.mcp.json');
    const before = '{\n  "mcpServers": {}\n}\n';
    writeFileSync(mcp, before);

    const result = await mobile.apply('on', { env: mobileEnv() });
    expect(result.ok).toBe(true);
    expect(readFileSync(mcp, 'utf8')).toBe(before);
    expect(mobile.read()).toEqual({ state: 'on' });
  }, 120_000);

  it('removes the server again', async () => {
    const mobile = adapters().mobile;
    expect((await mobile.apply('on', { env: mobileEnv() })).ok).toBe(true);
    const result = await mobile.apply('off', { env: commandEnv() });
    expect(result.ok).toBe(true);
    expect(mobile.read()).toEqual({ state: 'off' });
  }, 120_000);
});

describe.skipIf(WINDOWS)('gui adapter', () => {
  it('installs the driver, and turning it off says that the server entry stays', async () => {
    const gui = adapters().gui;
    expect((await gui.apply('on', { env: commandEnv() })).ok).toBe(true);
    expect(gui.read()).toMatchObject({ state: 'on' });

    const off = await gui.apply('off', { env: commandEnv() });
    expect(off.ok).toBe(true);
    expect(off.message).toContain('stays');
    expect(gui.read()).toMatchObject({ state: 'on' });
  }, 120_000);
});

describe('telemetry adapter', () => {
  it('writes telemetry.enabled into the OMC config and keeps the other keys', async () => {
    const file = join(claude, '.omc-config.json');
    writeJson(file, { silentAutoUpdate: false, telemetry: { other: 'kept' } });

    const telemetry = adapters().telemetry;
    expect((await telemetry.apply('on', { env: commandEnv() })).ok).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      silentAutoUpdate: false,
      telemetry: { other: 'kept', enabled: true },
    });
    expect(telemetry.read()).toEqual({ state: 'on' });
  });

  it('names the key in the message when a repeated key blocks the write, and writes nothing', async () => {
    const file = join(claude, '.omc-config.json');
    const broken = '{ "telemetry": { "enabled": false }, "telemetry": { "other": "kept" } }\n';
    writeFileSync(file, broken);

    const result = await adapters().telemetry.apply('on', { env: commandEnv() });
    expect(result).toEqual({ ok: false, message: expect.stringContaining('telemetry.enabled in omc-config') });
    expect(readFileSync(file, 'utf8')).toBe(broken);
  });

  it('says it is off while OMC_DISABLE_TELEMETRY=1 is set', () => {
    process.env.OMC_DISABLE_TELEMETRY = '1';
    expect(adapters().telemetry.read()).toEqual({
      state: 'off',
      note: 'OMC_DISABLE_TELEMETRY=1 keeps it off in this environment.',
    });
  });

  it('does not overwrite a config file that is not valid JSON', async () => {
    const file = join(claude, '.omc-config.json');
    const broken = '{ "telemetry": { "token": "secret-value-not-printed"';
    writeFileSync(file, broken);

    const telemetry = adapters().telemetry;
    const result = await telemetry.apply('on', { env: commandEnv() });
    expect(result.ok).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(broken);
    expect(telemetry.read()).toMatchObject({ state: 'custom' });
    expect(JSON.stringify(result)).not.toContain('secret-value-not-printed');
  });
});

describe.skipIf(WINDOWS)('hud adapter', () => {
  const settingsFile = () => join(claude, 'settings.json');
  const readSettings = () => JSON.parse(readFileSync(settingsFile(), 'utf8')) as Record<string, unknown>;

  it('installs the HUD through the setup script, and the read says on', async () => {
    const hud = adapters().hud;
    const result = await hud.apply('on', { env: commandEnv() });
    expect(result.ok).toBe(true);
    expect(hud.read()).toEqual({ state: 'on' });
    expect(JSON.stringify(readSettings().statusLine)).toContain('omc-hud');
  }, 120_000);

  it('leaves a foreign statusLine untouched on enable and on disable', async () => {
    const before = `${JSON.stringify({ statusLine: { type: 'command', command: 'my-line --fast' } }, null, 2)}\n`;
    writeFileSync(settingsFile(), before);
    const hud = adapters().hud;

    const on = await hud.apply('on', { env: commandEnv() });
    expect(on.ok).toBe(false);
    expect(readFileSync(settingsFile(), 'utf8')).toBe(before);

    const off = await hud.apply('off', { env: commandEnv() });
    expect(off.ok).toBe(true);
    expect(readFileSync(settingsFile(), 'utf8')).toBe(before);
    expect(hud.read()).toMatchObject({ state: 'custom' });
  });

  it('removes only the OMC statusLine and keeps the other keys', async () => {
    writeJson(settingsFile(), {
      theme: 'dark',
      statusLine: { type: 'command', command: 'node "/x/hud/omc-hud.mjs"' },
    });
    const hud = adapters().hud;
    expect((await hud.apply('off', { env: commandEnv() })).ok).toBe(true);
    expect(readSettings()).toEqual({ theme: 'dark' });
    expect(hud.read()).toEqual({ state: 'off' });
  }, 120_000);
});

describe('wait adapter', () => {
  it('reads off without a daemon, and stopping then changes nothing', async () => {
    const wait = adapters().wait;
    expect(wait.read()).toEqual({ state: 'off' });
    expect(await wait.apply('off', { env: commandEnv() })).toEqual({
      ok: true,
      message: 'The auto-resume daemon is not running.',
    });
  });
});

describe('createAdapters', () => {
  it('has one adapter for each adapter name a switch can use', () => {
    expect(Object.keys(createAdapters(siteOf)).sort()).toEqual(
      ['browser', 'guard-set', 'gui', 'hud', 'mobile', 'policy', 'telemetry', 'wait'],
    );
  });
});
