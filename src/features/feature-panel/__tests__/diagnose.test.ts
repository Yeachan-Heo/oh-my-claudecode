import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRuntimePackageRoot } from '../../../utils/package-dir.js';
import { diagnoseDeps, diagnoseFeature, diagnoseFeatureWith, type DiagnoseDeps } from '../diagnose.js';
import { defaultDeps, loadPanelWith } from '../panel.js';
import { FEATURE_REGISTRY } from '../registry.js';
import type { FeatureEntry, Finding, Registry, SettingEntry } from '../types.js';

const SAVED_KEYS = ['CLAUDE_CONFIG_DIR', 'OMC_CLAUDE_CONFIG_DIR', 'HOME'] as const;

let root: string;
let project: string;
let configDir: string;
let bin: string;
let pluginRoot: string;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-diagnose-'));
  project = join(root, 'project');
  configDir = join(root, 'claude-config');
  bin = join(root, 'bin');
  pluginRoot = join(root, 'plugin');
  for (const dir of [project, configDir, bin, join(pluginRoot, 'hooks')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(pluginRoot, 'hooks', 'hooks.json'), '{}\n');
  for (const key of SAVED_KEYS) saved.set(key, process.env[key]);
  process.env.CLAUDE_CONFIG_DIR = configDir;
  process.env.HOME = root;
  delete process.env.OMC_CLAUDE_CONFIG_DIR;
});

afterEach(() => {
  for (const key of SAVED_KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  rmSync(root, { recursive: true, force: true });
});

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function userSettings(value: unknown): void {
  writeJson(join(configDir, 'settings.json'), value);
}

function projectSettings(name: 'settings.json' | 'settings.local.json', value: unknown): void {
  writeJson(join(project, '.claude', name), value);
}

function feature(overrides: Partial<FeatureEntry> & { id: string }): FeatureEntry {
  return {
    title: overrides.id,
    summary: 'A feature for the diagnosis tests.',
    group: 'code',
    switch: { kind: 'env', env: 'OMC_TEST_SWITCH', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
    ...overrides,
  };
}

function registryOf(features: FeatureEntry[], settings: SettingEntry[] = []): Registry {
  return { features, settings, internal: [] };
}

function depsWith(overrides: Partial<DiagnoseDeps> = {}): DiagnoseDeps {
  return {
    ...defaultDeps(),
    env: { PATH: process.env.PATH ?? '' },
    cwd: project,
    home: root,
    pluginRoot,
    platform: process.platform,
    spawnProgram: spawn,
    ...overrides,
  };
}

function ctxWith(loaded: Record<string, string> = {}): { loadedFromSettings: ReadonlyMap<string, string> } {
  return { loadedFromSettings: new Map(Object.entries(loaded)) };
}

function problems(findings: Finding[]): Finding[] {
  return findings.filter((finding) => finding.status === 'problem');
}

/** Whether a process runs. A killed process that nothing has reaped yet is a zombie, and counts as gone. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return true;
  }
}

describe('diagnoseFeature', () => {
  it('answers an unknown id with a problem and the way to list the features', async () => {
    const findings = await diagnoseFeature('omc-no-such-feature', ctxWith());
    expect(findings).toHaveLength(1);
    expect(findings[0].status).toBe('problem');
    expect(findings[0].message).toContain('omc-no-such-feature');
    expect(findings[0].nextStep).toContain('omc features list');
  });

  it('answers an unknown id the same way through the injected registry', async () => {
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([feature({ id: 'known' })]) }), 'unknown', ctxWith());
    expect(findings).toEqual([expect.objectContaining({ status: 'problem', message: 'unknown feature: unknown' })]);
  });

  it('uses the package root of the running install for the hook file', () => {
    expect(existsSync(join(diagnoseDeps().pluginRoot, 'hooks', 'hooks.json'))).toBe(true);
    expect(diagnoseDeps().pluginRoot).toBe(getRuntimePackageRoot());
  });
});

describe('diagnoseFeatureWith', () => {
  it('tells a browser registered with an old script path to enable it again, and says the profile stays', async () => {
    writeJson(join(configDir, '.claude.json'), {
      mcpServers: {
        'omc-browser': {
          type: 'stdio',
          command: 'node',
          args: ['/old-plugin/scripts/browser-mcp.mjs', 'run', '--profile', 'profil-tajny-42'],
          env: {},
        },
      },
    });
    const findings = await diagnoseFeatureWith(depsWith(), 'browser', ctxWith());
    const stale = problems(findings).find((finding) => finding.message.includes('enable'));
    expect(stale?.nextStep).toContain('omc features enable browser --force');
    expect(stale?.nextStep).toContain('profile stays');
    expect(JSON.stringify(findings)).not.toContain('/old-plugin');
    expect(JSON.stringify(findings)).not.toContain('profil-tajny-42');
  });

  it('gives unknown for a program that does not answer in 3 seconds, and kills it and the child it started', async () => {
    if (process.platform === 'win32') return;
    const shellPid = join(root, 'shell.pid');
    const sleepPid = join(root, 'sleep.pid');
    const program = join(bin, 'omc-test-slow');
    // The program starts a child that sleeps and waits for it. Absolute paths: the probe runs with PATH set to the test bin only.
    writeFileSync(program, `#!/bin/sh\necho $$ > "${shellPid}"\n/bin/sleep 30 &\necho $! > "${sleepPid}"\nwait\n`);
    chmodSync(program, 0o755);
    const slow = feature({
      id: 'slow',
      switch: { kind: 'manual', howTo: 'Set it by hand.' },
      needs: [{ kind: 'program', anyOf: ['omc-test-slow'], minVersion: '1.0.0' }],
    });

    const started = Date.now();
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: bin }, registry: registryOf([slow]) }),
      'slow',
      ctxWith(),
    );
    const elapsed = Date.now() - started;
    const pids = [shellPid, sleepPid].map((file) => Number(readFileSync(file, 'utf8').trim()));

    try {
      expect(findings.find((finding) => finding.message.includes('omc-test-slow'))?.status).toBe('unknown');
      // The limit is 3 s: the answer comes after the limit, not at once, and well before a hang.
      expect(elapsed).toBeGreaterThanOrEqual(2_900);
      expect(elapsed).toBeLessThan(8_000);
      const deadline = Date.now() + 2_000;
      while (pids.some(isAlive) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(pids.map(isAlive)).toEqual([false, false]);
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
  }, 20_000);

  it('reports a version older than the minimum as a problem, with a step', async () => {
    if (process.platform === 'win32') return;
    const program = join(bin, 'omc-test-old');
    writeFileSync(program, '#!/bin/sh\necho "omc-test-old 0.1.0"\n');
    chmodSync(program, 0o755);
    const old = feature({ id: 'old', needs: [{ kind: 'program', anyOf: ['omc-test-old'], minVersion: '0.25.0' }] });
    const findings = await diagnoseFeatureWith(depsWith({ env: { PATH: bin }, registry: registryOf([old]) }), 'old', ctxWith());
    const older = problems(findings).find((finding) => finding.message.includes('older than'));
    expect(older?.message).toBe('omc-test-old 0.1.0 is older than 0.25.0.');
    expect(older?.nextStep).toBe('Update omc-test-old to 0.25.0 or newer.');
  });

  it('names a program that is not on PATH', async () => {
    const needy = feature({ id: 'needy', needs: [{ kind: 'program', anyOf: ['omc-test-absent'] }] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([needy]) }), 'needy', ctxWith());
    expect(problems(findings)).toEqual([
      expect.objectContaining({
        message: 'omc-test-absent is not on PATH.',
        nextStep: 'Install omc-test-absent and put it on PATH.',
      }),
    ]);
  });

  it('finds a program on a Windows PATH whose key is Path, as a copy of the environment keeps it', async () => {
    const exe = join(bin, 'omc-test-win.EXE');
    writeFileSync(exe, '');
    chmodSync(exe, 0o755);
    const winPath = feature({ id: 'win-path', needs: [{ kind: 'program', anyOf: ['omc-test-win'] }] });
    const findings = await diagnoseFeatureWith(
      depsWith({ platform: 'win32', env: { Path: bin }, registry: registryOf([winPath]) }),
      'win-path',
      ctxWith(),
    );
    expect(findings).toContainEqual(expect.objectContaining({ status: 'ok', message: 'omc-test-win is on PATH.' }));
    expect(problems(findings)).toEqual([]);
  });

  it('gives unknown when a .cmd program cannot be started, through cmd.exe, and the report still reaches its end', async () => {
    const cmd = join(bin, 'omc-test-batch.CMD');
    writeFileSync(cmd, '@echo off\r\n');
    chmodSync(cmd, 0o755);
    const batch = feature({
      id: 'batch',
      needs: [
        { kind: 'program', anyOf: ['omc-test-batch'], minVersion: '1.0.0' },
        { kind: 'env', anyOf: ['OMC_TEST_KEY'] },
      ],
    });
    const started: { file: string; args: string[] }[] = [];
    // spawn throws at once, the way Node does for a .cmd file it cannot start without a shell (EINVAL).
    const refusing = ((file: string, args: string[]) => {
      started.push({ file, args });
      throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' });
    }) as DiagnoseDeps['spawnProgram'];
    const findings = await diagnoseFeatureWith(
      depsWith({ platform: 'win32', env: { Path: bin }, spawnProgram: refusing, registry: registryOf([batch]) }),
      'batch',
      ctxWith(),
    );
    expect(started).toHaveLength(1);
    expect(started[0].file).toBe(process.env.ComSpec || 'cmd.exe');
    expect(started[0].args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(findings).toContainEqual(
      expect.objectContaining({
        status: 'unknown',
        message: 'The version of omc-test-batch could not be started.',
        nextStep: 'Run `omc-test-batch --version` in a terminal.',
      }),
    );
    // The report does not stop at the failed start: a need after the program is still answered.
    expect(findings).toContainEqual(expect.objectContaining({ status: 'problem', message: 'Set OMC_TEST_KEY.' }));
  });

  it('reports a missing Telegram token as a problem with a step, and does not throw', async () => {
    const reply = feature({ id: 'reply', needs: [{ kind: 'check', name: 'telegram-token' }] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([reply]) }), 'reply', ctxWith());
    expect(problems(findings)).toEqual([
      expect.objectContaining({
        message: 'Add a Telegram bot token to the notification settings.',
        nextStep: 'Add a Telegram bot token to the notification settings.',
      }),
    ]);
  });

  it('names the project file that overrides a switch that differs from settings.json', async () => {
    userSettings({ env: { OMC_TEST_SWITCH: '0' } });
    projectSettings('settings.local.json', { env: { OMC_TEST_SWITCH: '1' } });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([feature({ id: 'switched' })]) }), 'switched', ctxWith());
    const override = problems(findings).find((finding) => finding.message.includes('overrides'));
    expect(override?.message).toContain('.claude/settings.local.json');
    expect(findings[0].message).toContain('.claude/settings.local.json');
  });

  it('does not report an override when the project file holds the same value', async () => {
    userSettings({ env: { OMC_TEST_SWITCH: '1' } });
    projectSettings('settings.json', { env: { OMC_TEST_SWITCH: '1' } });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([feature({ id: 'same' })]) }), 'same', ctxWith());
    expect(findings.some((finding) => finding.message.includes('overrides'))).toBe(false);
  });

  it('reads a value that omc loaded from settings.json as settings.json, not as the shell', async () => {
    userSettings({ env: { OMC_TEST_SWITCH: '1' } });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_TEST_SWITCH: '1' }, registry: registryOf([feature({ id: 'loaded-same' })]) }),
      'loaded-same',
      ctxWith({ OMC_TEST_SWITCH: '1' }),
    );
    expect(findings[0].message).toContain('settings.json');
    expect(JSON.stringify(findings)).not.toContain('the shell');
  });

  it('says a running omc loaded another value from settings.json, and not the values', async () => {
    userSettings({ env: { OMC_TEST_SWITCH: '1' } });
    const findings = await diagnoseFeatureWith(
      depsWith({ registry: registryOf([feature({ id: 'loaded' })]) }),
      'loaded',
      ctxWith({ OMC_TEST_SWITCH: '0' }),
    );
    const stale = problems(findings).find((finding) => finding.message.includes('loaded OMC_TEST_SWITCH'));
    expect(stale?.nextStep).toBe('Run the command again; omc reads settings.json only when it starts.');
    expect(JSON.stringify(findings)).not.toContain('"0"');
  });

  it('is quiet about a loaded value that still matches settings.json', async () => {
    userSettings({ env: { OMC_TEST_SWITCH: '1' } });
    const findings = await diagnoseFeatureWith(
      depsWith({ registry: registryOf([feature({ id: 'current' })]) }),
      'current',
      ctxWith({ OMC_TEST_SWITCH: '1' }),
    );
    expect(findings.some((finding) => finding.message.includes('loaded'))).toBe(false);
  });

  it('names a shell value that a project file holds too as the project file', async () => {
    projectSettings('settings.json', { env: { OMC_TEST_SWITCH: '1' } });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_TEST_SWITCH: '1' }, registry: registryOf([feature({ id: 'proj' })]) }),
      'proj',
      ctxWith(),
    );
    expect(findings[0].message).toContain('.claude/settings.json');
    expect(JSON.stringify(findings)).not.toContain('the shell');
  });

  it('tells a shell value that overrides settings.json to start a new session, and names the shell', async () => {
    userSettings({ env: { OMC_TEST_SWITCH: '0' } });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_TEST_SWITCH: '1' }, registry: registryOf([feature({ id: 'shell-over' })]) }),
      'shell-over',
      ctxWith(),
    );
    const override = problems(findings).find((finding) => finding.message.includes('overrides'));
    expect(override?.message).toBe('OMC_TEST_SWITCH is set in the shell and overrides a different value in settings.json.');
    expect(override?.nextStep).toContain('Remove OMC_TEST_SWITCH from the shell');
    expect(override?.nextStep).toContain('start a new terminal');
  });

  it('does not read a project file for a command-line feature', async () => {
    userSettings({ env: { OMC_TEST_SWITCH: '0' } });
    projectSettings('settings.local.json', { env: { OMC_TEST_SWITCH: '1' } });
    const findings = await diagnoseFeatureWith(
      depsWith({ registry: registryOf([feature({ id: 'cli-switch', surface: 'cli' })]) }),
      'cli-switch',
      ctxWith(),
    );
    expect(findings.some((finding) => finding.message.includes('overrides'))).toBe(false);
  });

  it('reads the hook file from the plugin root it is given, and names it when it is missing', async () => {
    const hooked = feature({ id: 'hooked-file', hooks: ['code-pointers'] });
    const empty = join(root, 'empty-plugin');
    mkdirSync(empty, { recursive: true });
    const missing = await diagnoseFeatureWith(depsWith({ pluginRoot: empty, registry: registryOf([hooked]) }), 'hooked-file', ctxWith());
    expect(problems(missing)).toEqual([
      expect.objectContaining({ message: 'The hook file hooks/hooks.json is missing, so code-pointers do not run.' }),
    ]);
    const present = await diagnoseFeatureWith(depsWith({ registry: registryOf([hooked]) }), 'hooked-file', ctxWith());
    expect(present.some((finding) => finding.message.includes('hooks/hooks.json'))).toBe(false);
  });

  it('says the hooks of a feature do not run under DISABLE_OMC, as unknown with the step to undo it', async () => {
    const session = feature({ id: 'session-disabled' });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', DISABLE_OMC: '1' }, registry: registryOf([session]) }),
      'session-disabled',
      ctxWith(),
    );
    const off = findings.find((finding) => finding.message.includes('DISABLE_OMC'));
    expect(off?.status).toBe('unknown');
    expect(off?.message).toContain('its hooks do not run');
    expect(off?.message).toContain('will not work');
    expect(off?.nextStep).toBe('Unset DISABLE_OMC in the shell.');
  });

  it('names only the hooks that DISABLE_OMC switches off, and keeps git-guardrails', async () => {
    const hooked = feature({ id: 'kept', hooks: ['git-guardrails', 'code-pointers'] });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', DISABLE_OMC: '1' }, registry: registryOf([hooked]) }),
      'kept',
      ctxWith(),
    );
    const off = findings.find((finding) => finding.message.includes('DISABLE_OMC'));
    expect(off?.message).toContain('the hooks code-pointers do not run');
    expect(off?.message).not.toContain('git-guardrails');
  });

  it('gives no hook finding for a command-line feature', async () => {
    const cli = feature({ id: 'cli-tools', surface: 'cli', hooks: ['code-pointers'] });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', DISABLE_OMC: '1' }, registry: registryOf([cli]) }),
      'cli-tools',
      ctxWith(),
    );
    expect(findings.some((finding) => finding.message.includes('do not run'))).toBe(false);
  });

  it('names the hooks that disableAllHooks switches off in settings.json', async () => {
    userSettings({ disableAllHooks: true });
    const hooked = feature({ id: 'all', hooks: ['code-pointers'] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([hooked]) }), 'all', ctxWith());
    const all = findings.find((finding) => finding.message.includes('disableAllHooks'));
    expect(all?.status).toBe('unknown');
    expect(all?.message).toBe(
      'disableAllHooks is true in settings.json, so the hooks code-pointers do not run. The part of all that runs in hooks will not work.',
    );
    expect(all?.nextStep).toBe('Set disableAllHooks to false, or remove it, in settings.json.');
  });

  it('names the hooks that OMC_SKIP_HOOKS switches off, and no other', async () => {
    const hooked = feature({ id: 'skipped', hooks: ['code-pointers', 'top-of-mind'] });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_SKIP_HOOKS: 'top-of-mind,unrelated' }, registry: registryOf([hooked]) }),
      'skipped',
      ctxWith(),
    );
    const skipped = findings.find((finding) => finding.message.includes('OMC_SKIP_HOOKS'));
    expect(skipped?.status).toBe('unknown');
    expect(skipped?.message).toContain('the hooks top-of-mind do not run');
    expect(skipped?.nextStep).toBe('Remove top-of-mind from OMC_SKIP_HOOKS in the shell.');
    expect(JSON.stringify(findings)).not.toContain('unrelated');
  });

  it('names a tool group that OMC_DISABLE_TOOLS turns off', async () => {
    const group = feature({
      id: 'group',
      switch: { kind: 'list', env: 'OMC_ENABLE_TOOLS', item: 'git' },
    });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_DISABLE_TOOLS: 'git' }, registry: registryOf([group]) }),
      'group',
      ctxWith(),
    );
    expect(problems(findings)).toEqual([
      expect.objectContaining({
        message: 'git is turned off by OMC_DISABLE_TOOLS in the shell.',
        nextStep: 'Remove git from OMC_DISABLE_TOOLS in the shell.',
      }),
    ]);
  });

  it('gives unknown for a command the panel cannot see running', async () => {
    const commanded = feature({ id: 'commanded', needs: [{ kind: 'command', run: 'omc test-run' }] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([commanded]) }), 'commanded', ctxWith());
    expect(findings).toContainEqual(expect.objectContaining({ status: 'unknown', message: expect.stringContaining('omc test-run') }));
  });

  it('names a feature that needs a variable that only a project file sets, for a command-line feature', async () => {
    projectSettings('settings.local.json', { env: { OMC_TEST_KEY: 'secret-value-project-11' } });
    const cli = feature({ id: 'cli-needs', surface: 'cli', needs: [{ kind: 'env', anyOf: ['OMC_TEST_KEY'] }] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([cli]) }), 'cli-needs', ctxWith());
    expect(problems(findings)).toEqual([
      expect.objectContaining({ message: 'Set OMC_TEST_KEY.', nextStep: 'Set OMC_TEST_KEY in your shell, for example in your shell profile.' }),
    ]);
  });

  it('does not count a variable that only settings.json sets, for a command-line feature with a need', async () => {
    userSettings({ env: { OMC_TEST_KEY: 'secret-value-user-22' } });
    const cli = feature({ id: 'cli-user', surface: 'cli', needs: [{ kind: 'env', anyOf: ['OMC_TEST_KEY'] }] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([cli]) }), 'cli-user', ctxWith());
    expect(problems(findings)).toEqual([expect.objectContaining({ message: 'Set OMC_TEST_KEY.' })]);
  });

  it('counts a variable of settings.json for a session feature', async () => {
    userSettings({ env: { OMC_TEST_KEY: 'secret-value-user-33' } });
    const session = feature({ id: 'session-needs', needs: [{ kind: 'env', anyOf: ['OMC_TEST_KEY'] }] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([session]) }), 'session-needs', ctxWith());
    expect(problems(findings)).toEqual([]);
  });

  it('gives the same missing variables as the panel for a command-line feature', async () => {
    userSettings({ env: { OMC_TEST_KEY: 'secret-value-parity-61b0', OMC_TEST_LOADED: '1' } });
    const loader = feature({ id: 'loader', surface: 'cli', switch: { kind: 'env', env: 'OMC_TEST_LOADED', on: '1', off: '0' } });
    const cli = feature({
      id: 'cli-parity',
      surface: 'cli',
      needs: [
        { kind: 'env', anyOf: ['OMC_TEST_KEY'] },
        { kind: 'env', anyOf: ['OMC_TEST_LOADED'] },
        { kind: 'env', anyOf: ['OMC_TEST_UNSET'] },
      ],
    });
    const deps = depsWith({ registry: registryOf([loader, cli]) });
    const missing = loadPanelWith(deps).features.find((view) => view.id === 'cli-parity')?.missing;
    const findings = await diagnoseFeatureWith(deps, 'cli-parity', ctxWith());
    expect(missing).toEqual(['Set OMC_TEST_KEY.', 'Set OMC_TEST_UNSET.']);
    expect(problems(findings).map((finding) => finding.message)).toEqual(missing);
  });

  it('shows the note of a both feature whose need only settings.json meets, as an ok line without the value', async () => {
    userSettings({ env: { OMC_TEST_KEY: 'secret-value-both-9e4d' } });
    const both = feature({ id: 'both-note', surface: 'both', needs: [{ kind: 'env', anyOf: ['OMC_TEST_KEY'] }] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([both]) }), 'both-note', ctxWith());
    expect(problems(findings)).toEqual([]);
    expect(findings).toContainEqual(
      expect.objectContaining({ status: 'ok', message: 'Commands in a plain shell do not see OMC_TEST_KEY; set it in the shell too.' }),
    );
    expect(JSON.stringify(findings)).not.toContain('secret-value-both-9e4d');
  });

  it('does not report a variable that the session reads from settings.json, for a command-line feature', async () => {
    userSettings({ env: { OMC_TEST_SESSION_KEY: 'secret-value-session-8b21' } });
    const cli = feature({
      id: 'cli-session',
      surface: 'cli',
      needs: [{ kind: 'env', anyOf: ['OMC_TEST_SESSION_KEY'], readBy: 'session' }],
    });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([cli]) }), 'cli-session', ctxWith());
    expect(problems(findings)).toEqual([]);
    expect(JSON.stringify(findings)).not.toContain('secret-value-session-8b21');
  });

  it('keeps the unknown-value diagnosis of a both feature, and does not show the plain-shell note in its place', async () => {
    userSettings({ env: { OMC_TEST_BOTH_SWITCH: 'yes', OMC_TEST_BOTH_KEY: '1' } });
    const both = feature({
      id: 'both-custom',
      surface: 'both',
      switch: { kind: 'env', env: 'OMC_TEST_BOTH_SWITCH', on: '1', off: '0' },
      needs: [{ kind: 'env', anyOf: ['OMC_TEST_BOTH_KEY'] }],
    });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([both]) }), 'both-custom', ctxWith());
    expect(problems(findings)).toEqual([expect.objectContaining({ message: expect.stringContaining('holds a value the registry does not know') })]);
    expect(JSON.stringify(findings)).not.toContain('Commands in a plain shell');
  });

  it('does not report a session need that a command-line feature finds only in settings.local.json, and prints no value', async () => {
    projectSettings('settings.local.json', { env: { OMC_TEST_PROJECT_SESSION: 'secret-value-project-2d4f' } });
    const cli = feature({
      id: 'cli-project-session',
      surface: 'cli',
      needs: [{ kind: 'env', anyOf: ['OMC_TEST_PROJECT_SESSION'], readBy: 'session' }],
    });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([cli]) }), 'cli-project-session', ctxWith());
    expect(problems(findings)).toEqual([]);
    expect(JSON.stringify(findings)).not.toContain('secret-value-project-2d4f');
  });

  it('still reports a command-line need without a session read when only settings.local.json sets it', async () => {
    projectSettings('settings.local.json', { env: { OMC_TEST_PROJECT_PLAIN: 'secret-value-project-9b3c' } });
    const cli = feature({
      id: 'cli-project-plain',
      surface: 'cli',
      needs: [{ kind: 'env', anyOf: ['OMC_TEST_PROJECT_PLAIN'] }],
    });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([cli]) }), 'cli-project-plain', ctxWith());
    expect(problems(findings)).toEqual([expect.objectContaining({ message: 'Set OMC_TEST_PROJECT_PLAIN.' })]);
    expect(JSON.stringify(findings)).not.toContain('secret-value-project-9b3c');
  });

  it('reports a settings file that is not valid JSON, without its text', async () => {
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(project, '.claude', 'settings.json'), '{"env": SECRET-BROKEN-9c1');
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([feature({ id: 'broken' })]) }), 'broken', ctxWith());
    expect(findings).toHaveLength(1);
    expect(findings[0].status).toBe('problem');
    expect(findings[0].nextStep).toContain('valid JSON');
    expect(JSON.stringify(findings)).not.toContain('SECRET-BROKEN-9c1');
  });

  it('never puts a planted secret value in a finding', async () => {
    const userSecret = 'secret-value-user-7f3a';
    const projectSecret = 'secret-value-project-5b2e';
    const loadedSecret = 'secret-value-loaded-0d9c';
    userSettings({ env: { OMC_TEST_KEY: userSecret } });
    projectSettings('settings.json', { env: { OMC_TEST_SWITCH: projectSecret } });
    const keyed = feature({
      id: 'keyed',
      surface: 'cli',
      needs: [{ kind: 'env', anyOf: ['OMC_TEST_KEY'] }],
    });
    const setting: SettingEntry = { kind: 'value', name: 'OMC_TEST_KEY', feature: 'keyed' };
    const findings = await diagnoseFeatureWith(
      depsWith({ registry: registryOf([keyed], [setting]) }),
      'keyed',
      ctxWith({ OMC_TEST_KEY: loadedSecret }),
    );
    expect(findings.length).toBeGreaterThan(0);
    const text = JSON.stringify(findings);
    expect(text).not.toContain(userSecret);
    expect(text).not.toContain(projectSecret);
    expect(text).not.toContain(loadedSecret);
  });

  it('says a value that settings.json holds for a command-line feature is set in the shell instead', async () => {
    userSettings({ env: { OMC_TEST_KEY: 'secret-value-cli-3a8f' } });
    const cli = feature({ id: 'cli', surface: 'cli' });
    const setting: SettingEntry = { kind: 'value', name: 'OMC_TEST_KEY', feature: 'cli' };
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([cli], [setting]) }), 'cli', ctxWith());
    const only = problems(findings).find((finding) => finding.message.includes('settings.json only'));
    expect(only?.nextStep).toBe('Set OMC_TEST_KEY in your shell, for example in your shell profile.');
    expect(JSON.stringify(findings)).not.toContain('secret-value-cli-3a8f');
  });

  it('gives every problem a next step across the real registry', async () => {
    const ids = new Set<string>();
    for (const entry of FEATURE_REGISTRY) {
      expect(ids.has(entry.id), entry.id).toBe(false);
      ids.add(entry.id);
      const findings = await diagnoseFeatureWith(depsWith(), entry.id, ctxWith());
      expect(findings.length, entry.id).toBeGreaterThan(0);
      for (const finding of findings) {
        if (finding.status === 'problem') expect(finding.nextStep, entry.id).toBeTruthy();
      }
    }
  }, 120_000);
});
