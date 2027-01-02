import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConfigPaths } from '../../../config/loader.js';
import { killProcessTreeSync } from '../../../platform/process-utils.js';
import { getRuntimePackageRoot } from '../../../utils/package-dir.js';
import { planBundle } from '../bundle-plan.js';
import { catalog as repoCatalog } from '../catalog.js';
import { diagnoseDeps, diagnoseFeature, diagnoseFeatureWith, type DiagnoseDeps } from '../diagnose.js';
import { defaultDeps, loadPanelWith } from '../panel.js';
import { FEATURE_REGISTRY, REGISTRY } from '../registry.js';
import { readUserSettingsEnv } from '../../whats-new/record.js';
import type { FeatureEntry, Finding, Registry, SettingEntry } from '../types.js';

vi.mock('../../../platform/process-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../platform/process-utils.js')>()),
  killProcessTreeSync: vi.fn(() => true),
}));

const SAVED_KEYS = ['CLAUDE_CONFIG_DIR', 'OMC_CLAUDE_CONFIG_DIR', 'HOME', 'APPDATA', 'XDG_CONFIG_HOME'] as const;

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
  // The user config file is read and written under the temporary root, never under the real config directory.
  process.env.APPDATA = join(root, 'appdata');
  delete process.env.XDG_CONFIG_HOME;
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
    // No /proc outside Linux. On Linux the process was reaped after the check above.
    return process.platform !== 'linux';
  }
}

/**
 * Writes `{}` to a FIFO again and again. A reader that opens the FIFO gets the text; without a reader the writer waits in open, and the
 * test kills it. So a read of the FIFO ends in the old code too, and a failing test does not hang.
 */
function feedFifo(fifo: string): ChildProcess {
  return spawn('sh', ['-c', `while :; do printf '{}' > "${fifo}"; done`], { stdio: 'ignore' });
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

  it('gives one problem with a step for an unmet any need, and none once one of its members holds', async () => {
    const choice = feature({
      id: 'choice',
      needs: [
        {
          kind: 'any',
          of: [
            { kind: 'env', anyOf: ['OMC_TEST_ANY_A'] },
            { kind: 'env', anyOf: ['OMC_TEST_ANY_B'] },
          ],
        },
      ],
    });
    const unmet = await diagnoseFeatureWith(depsWith({ registry: registryOf([choice]) }), 'choice', ctxWith());
    expect(problems(unmet)).toEqual([
      expect.objectContaining({
        message: 'Set OMC_TEST_ANY_A. Or: Set OMC_TEST_ANY_B.',
        nextStep: 'Set OMC_TEST_ANY_A. Or: Set OMC_TEST_ANY_B.',
      }),
    ]);
    const met = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_TEST_ANY_B: '1' }, registry: registryOf([choice]) }),
      'choice',
      ctxWith(),
    );
    expect(problems(met)).toEqual([]);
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
        message: 'omc-test-batch could not be started, so its version is unknown.',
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
        message: 'Add a Telegram bot token and chat id to the notification settings.',
        nextStep: 'Add a Telegram bot token and chat id to the notification settings.',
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
    const session = feature({ id: 'session-disabled', hooks: ['code-pointers'] });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', DISABLE_OMC: '1' }, registry: registryOf([session]) }),
      'session-disabled',
      ctxWith(),
    );
    const off = findings.find((finding) => finding.message.includes('DISABLE_OMC'));
    expect(off?.status).toBe('unknown');
    expect(off?.message).toContain('the hooks code-pointers do not run');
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
    expect(off?.message).toContain('the hooks code-pointers do not run. Its part in git-guardrails is not affected.');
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

  it('names a browser registered with environment variables, and says to remove that entry first', async () => {
    writeJson(join(configDir, '.claude.json'), {
      mcpServers: {
        'omc-browser': { type: 'stdio', command: 'node', args: ['/plugin/scripts/browser-mcp.mjs', 'run'], env: { OMC_TEST_EXTRA: 'x' } },
      },
    });
    const findings = await diagnoseFeatureWith(depsWith(), 'browser', ctxWith());
    const registered = problems(findings).find((finding) => finding.message === 'Registered with environment variables.');
    expect(registered?.nextStep).toContain('claude mcp remove --scope user omc-browser');
    expect(registered?.nextStep).toContain('first');
    expect(JSON.stringify(findings)).not.toContain('OMC_TEST_EXTRA');
  });

  it('tells a switch with a value the shell holds to change it in the shell, not to run enable --force', async () => {
    const sw = feature({ id: 'shell-value' });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_TEST_SWITCH: 'maybe' }, registry: registryOf([sw]) }),
      'shell-value',
      ctxWith(),
    );
    expect(problems(findings)).toEqual([
      expect.objectContaining({ nextStep: 'Change OMC_TEST_SWITCH in the shell to a value listed in docs/HOOKS.md.' }),
    ]);
  });

  it('names the project settings file that holds a switch value the registry does not know', async () => {
    projectSettings('settings.json', { env: { OMC_TEST_SWITCH: 'maybe' } });
    const sw = feature({ id: 'project-value' });
    const findings = await diagnoseFeatureWith(depsWith({ env: { PATH: '' }, registry: registryOf([sw]) }), 'project-value', ctxWith());
    expect(problems(findings)).toEqual([
      expect.objectContaining({ nextStep: 'Change OMC_TEST_SWITCH in .claude/settings.json to a value listed in docs/HOOKS.md.' }),
    ]);
  });

  it('says a project-file value the registry does not know before the note about the file', async () => {
    projectSettings('settings.json', { env: { OMC_TEST_SWITCH: 'maybe' } });
    const both = feature({ id: 'project-both-value', surface: 'both' });
    const findings = await diagnoseFeatureWith(depsWith({ env: { PATH: '' }, registry: registryOf([both]) }), 'project-both-value', ctxWith());
    expect(problems(findings)).toEqual([
      expect.objectContaining({
        message:
          'project-both-value holds a value the registry does not know; set in .claude/settings.json. omc commands do not read the project settings file; they read settings.json and the shell.',
      }),
    ]);
  });

  it('names the project settings file that holds a value the registry does not know, for a command switch', async () => {
    projectSettings('settings.json', { env: { OMC_TEST_SWITCH: 'maybe' } });
    const command = feature({
      id: 'command-project-value',
      surface: 'both',
      switch: { kind: 'command', adapter: 'gui', env: { env: 'OMC_TEST_SWITCH', on: '1', off: '0' } },
      whenUnset: { state: 'off' },
    });
    const adapters = {
      ...defaultDeps().adapters,
      gui: {
        read: () => ({ state: 'on' as const }),
        apply: async () => ({ ok: true, message: '' }),
      },
    };
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '' }, registry: registryOf([command]), adapters }),
      'command-project-value',
      ctxWith(),
    );
    expect(problems(findings)).toEqual([
      expect.objectContaining({ nextStep: 'Change OMC_TEST_SWITCH in .claude/settings.json to a value listed in docs/HOOKS.md.' }),
    ]);
  });

  it('uses the required value of an env need in its next step', async () => {
    const valued = feature({
      id: 'env-valued',
      needs: [{ kind: 'env', anyOf: ['OMC_TEST_FLAG'], values: { OMC_TEST_FLAG: '1' } }],
    });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_TEST_FLAG: 'yes' }, registry: registryOf([valued]) }),
      'env-valued',
      ctxWith(),
    );
    expect(problems(findings)).toEqual([
      expect.objectContaining({
        message: 'Set OMC_TEST_FLAG=1.',
        nextStep: 'Set OMC_TEST_FLAG=1 in your shell or in settings.json.',
      }),
    ]);
  });

  it('does not blame a valid command switch variable when the adapter cannot read its file', async () => {
    const command = feature({
      id: 'command-custom',
      switch: { kind: 'command', adapter: 'gui', env: { env: 'OMC_TEST_SWITCH', on: '1', off: '0' } },
      whenUnset: { state: 'off' },
    });
    const adapters = {
      ...defaultDeps().adapters,
      gui: {
        read: () => ({ state: 'custom' as const, note: 'The MCP registry cannot be read.' }),
        apply: async () => ({ ok: true, message: '' }),
      },
    };
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_TEST_SWITCH: '1' }, registry: registryOf([command]), adapters }),
      'command-custom',
      ctxWith(),
    );
    expect(problems(findings)).toEqual([
      expect.objectContaining({
        message: 'The MCP registry cannot be read.',
        nextStep: 'Fix the file or state named above, then run: omc features list.',
      }),
    ]);
  });

  it('kills the process tree of a Windows version probe that is still running when it fails', async () => {
    vi.mocked(killProcessTreeSync).mockClear();
    writeFileSync(join(bin, 'omc-test-win.EXE'), '');
    chmodSync(join(bin, 'omc-test-win.EXE'), 0o755);
    // A probe that is still running (no exit code, no signal) when it fails: its tree is killed.
    const child = Object.assign(new EventEmitter(), {
      pid: 4242,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdout: null,
      stderr: null,
    });
    const spawnProgram = (): ChildProcess => {
      setTimeout(() => child.emit('error', new Error('spawn failed')), 0);
      return child as unknown as ChildProcess;
    };
    const win = feature({ id: 'win', needs: [{ kind: 'program', anyOf: ['omc-test-win'], minVersion: '1.0.0' }] });
    await diagnoseFeatureWith(
      depsWith({ platform: 'win32', env: { PATH: bin, PATHEXT: '.EXE' }, spawnProgram, registry: registryOf([win]) }),
      'win',
      ctxWith(),
    );
    expect(vi.mocked(killProcessTreeSync)).toHaveBeenCalledWith(4242, 'SIGKILL');
  });

  it('does not kill the process tree of a Windows version probe that has already exited', async () => {
    vi.mocked(killProcessTreeSync).mockClear();
    writeFileSync(join(bin, 'omc-test-win.EXE'), '');
    chmodSync(join(bin, 'omc-test-win.EXE'), 0o755);
    // A probe that exits with code 0: its PID may now belong to another process, so it is not killed.
    const child = Object.assign(new EventEmitter(), {
      pid: 4242,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdout: null,
      stderr: null,
    });
    const spawnProgram = (): ChildProcess => {
      setTimeout(() => {
        child.exitCode = 0;
        child.emit('close', 0);
      }, 0);
      return child as unknown as ChildProcess;
    };
    const win = feature({ id: 'win', needs: [{ kind: 'program', anyOf: ['omc-test-win'], minVersion: '1.0.0' }] });
    await diagnoseFeatureWith(
      depsWith({ platform: 'win32', env: { PATH: bin, PATHEXT: '.EXE' }, spawnProgram, registry: registryOf([win]) }),
      'win',
      ctxWith(),
    );
    expect(vi.mocked(killProcessTreeSync)).not.toHaveBeenCalled();
  });

  it('reports a program that exits with an error as a version that cannot be read, not as no answer', async () => {
    if (process.platform === 'win32') return;
    const program = join(bin, 'omc-test-broken');
    writeFileSync(program, '#!/bin/sh\necho "omc-test-broken failed" >&2\nexit 1\n');
    chmodSync(program, 0o755);
    const broken = feature({ id: 'broken', needs: [{ kind: 'program', anyOf: ['omc-test-broken'], minVersion: '1.0.0' }] });
    const findings = await diagnoseFeatureWith(depsWith({ env: { PATH: bin }, registry: registryOf([broken]) }), 'broken', ctxWith());
    expect(findings).toContainEqual(
      expect.objectContaining({ status: 'unknown', message: 'The version of omc-test-broken could not be read.' }),
    );
  });

  it('names a tool group that a feature lists as a need and OMC_DISABLE_TOOLS turns off', async () => {
    const needing = feature({ id: 'needs-group', needs: [{ kind: 'listed', env: 'OMC_ENABLE_TOOLS', item: 'git' }] });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_ENABLE_TOOLS: 'git', OMC_DISABLE_TOOLS: 'git' }, registry: registryOf([needing]) }),
      'needs-group',
      ctxWith(),
    );
    expect(problems(findings)).toEqual([
      expect.objectContaining({
        message: 'git is turned off by OMC_DISABLE_TOOLS in the shell.',
        nextStep: 'Remove git from OMC_DISABLE_TOOLS in the shell.',
      }),
    ]);
  });

  it('matches a tool group that OMC_DISABLE_TOOLS names in another case', async () => {
    const needing = feature({ id: 'needs-cased', needs: [{ kind: 'listed', env: 'OMC_ENABLE_TOOLS', item: 'Git' }] });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_ENABLE_TOOLS: 'Git', OMC_DISABLE_TOOLS: 'GIT' }, registry: registryOf([needing]) }),
      'needs-cased',
      ctxWith(),
    );
    expect(problems(findings)).toEqual([expect.objectContaining({ message: 'git is turned off by OMC_DISABLE_TOOLS in the shell.' })]);
  });

  it('checks the browser profile that OMC_BROWSER_PROFILE names, not the default one', async () => {
    const cache = join(root, 'ms-playwright', 'firefox-1466');
    mkdirSync(cache, { recursive: true });
    writeJson(join(project, '.claude', 'omc.jsonc'), { browser: { profiles: { other: { browser: 'firefox', driver: 'playwright' } } } });
    const env = {
      PATH: '',
      CHROME_PATH: join(root, 'no-browser'),
      OMC_BROWSER_PROFILE: 'other',
      PLAYWRIGHT_BROWSERS_PATH: join(root, 'ms-playwright'),
    };
    const findings = await diagnoseFeatureWith(depsWith({ env }), 'browser', ctxWith());
    expect(findings.some((finding) => finding.message.startsWith('Install Chrome'))).toBe(false);
    // The Playwright cache is what this profile checks: without it the install command is the finding.
    expect(findings.some((finding) => finding.message.includes('install-browser'))).toBe(false);
  });

  it('checks the browser profile that the registered omc-browser entry names, not the default one', async () => {
    const cache = join(root, 'ms-playwright', 'firefox-1466');
    mkdirSync(cache, { recursive: true });
    writeJson(join(project, '.claude', 'omc.jsonc'), { browser: { profiles: { other: { browser: 'firefox', driver: 'playwright' } } } });
    writeJson(join(configDir, '.claude.json'), {
      mcpServers: {
        'omc-browser': { type: 'stdio', command: 'node', args: ['/plugin/scripts/browser-mcp.mjs', 'run', '--profile', 'other'], env: {} },
      },
    });
    const env = { PATH: '', CHROME_PATH: join(root, 'no-browser'), PLAYWRIGHT_BROWSERS_PATH: join(root, 'ms-playwright') };
    const findings = await diagnoseFeatureWith(depsWith({ env }), 'browser', ctxWith());
    expect(findings.some((finding) => finding.message.startsWith('Install Chrome'))).toBe(false);
    // The Playwright cache is what this profile checks: without it the install command is the finding.
    expect(findings.some((finding) => finding.message.includes('install-browser'))).toBe(false);
  });

  it('tells a setting whose config key holds an unknown value to fix the config file', async () => {
    const pol = feature({ id: 'policy-feature' });
    const setting: SettingEntry = {
      kind: 'option',
      name: 'policy:custom-x',
      feature: 'policy-feature',
      title: 'Custom',
      summary: 'A policy the registry does not name.',
      switch: { kind: 'command', adapter: 'policy', item: 'custom-x' },
      whenUnset: { state: 'off' },
      effects: [],
    };
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([pol], [setting]) }), 'policy-feature', ctxWith());
    const custom = problems(findings).find((finding) => finding.message.startsWith('policy:custom-x'));
    expect(custom?.nextStep).toBe('Fix the config file that holds policy:custom-x, to a value listed in docs/HOOKS.md.');
  });

  it('warns that a plain shell does not see a value that only settings.json holds, for a feature with a command need', async () => {
    userSettings({ env: { OMC_TEST_PY: '/usr/bin/python3' } });
    const gateway = feature({ id: 'gateway', needs: [{ kind: 'command', run: 'omc test gateway start' }] });
    const findings = await diagnoseFeatureWith(
      depsWith({ registry: registryOf([gateway], [{ kind: 'value', name: 'OMC_TEST_PY', feature: 'gateway' }]) }),
      'gateway',
      ctxWith(),
    );
    expect(problems(findings)).toEqual([
      expect.objectContaining({ message: 'OMC_TEST_PY is set in settings.json only; commands in a plain shell do not see it.' }),
    ]);
  });

  it('does not warn for a settings-only value when the command need it belongs to is inactive', async () => {
    userSettings({ env: { OMC_TEST_PY: '/usr/bin/python3' } });
    const gateway = feature({
      id: 'gateway-inactive',
      needs: [
        {
          kind: 'any',
          of: [{ kind: 'command', run: 'omc test gateway start' }, { kind: 'env', anyOf: ['OMC_TEST_PY'] }],
          when: { env: 'OMC_TEST_MODE', value: 'active', not: true },
        },
      ],
    });
    const findings = await diagnoseFeatureWith(
      depsWith({
        env: { PATH: process.env.PATH ?? '', OMC_TEST_MODE: 'active' },
        registry: registryOf([gateway], [{ kind: 'value', name: 'OMC_TEST_PY', feature: 'gateway-inactive' }]),
      }),
      'gateway-inactive',
      ctxWith(),
    );
    expect(JSON.stringify(findings)).not.toContain('commands in a plain shell');
  });

  it('warns for a settings-only value when the command need it belongs to is active', async () => {
    userSettings({ env: { OMC_TEST_PY: '/usr/bin/python3' } });
    const gateway = feature({
      id: 'gateway-active',
      needs: [
        {
          kind: 'any',
          of: [{ kind: 'command', run: 'omc test gateway start' }, { kind: 'env', anyOf: ['OMC_TEST_PY'] }],
          when: { env: 'OMC_TEST_MODE', value: 'active', not: true },
        },
      ],
    });
    const findings = await diagnoseFeatureWith(
      depsWith({
        env: { PATH: process.env.PATH ?? '', OMC_TEST_MODE: 'hard' },
        registry: registryOf([gateway], [{ kind: 'value', name: 'OMC_TEST_PY', feature: 'gateway-active' }]),
      }),
      'gateway-active',
      ctxWith(),
    );
    expect(problems(findings)).toContainEqual(
      expect.objectContaining({ message: 'OMC_TEST_PY is set in settings.json only; commands in a plain shell do not see it.' }),
    );
  });

  it('does not warn for OMC_RUN_BUDGET_TOKENS in settings.json when budget enforcement is active', async () => {
    userSettings({ env: { OMC_RUN_BUDGET_TOKENS: '1000' } });
    const findings = await diagnoseFeatureWith(
      depsWith({
        env: { PATH: process.env.PATH ?? '', OMC_BUDGET_ENFORCE: 'active' },
        registry: REGISTRY,
      }),
      'budget-enforce',
      ctxWith(),
    );
    expect(JSON.stringify(findings)).not.toContain('commands in a plain shell');
  });

  it('does not warn for OMC_RUN_BUDGET_TOKENS set only in settings.json when the hard budget is on, since only the hooks read it', async () => {
    userSettings({ env: { OMC_RUN_BUDGET_TOKENS: '1000' } });
    const findings = await diagnoseFeatureWith(
      depsWith({
        env: { PATH: process.env.PATH ?? '', OMC_BUDGET_ENFORCE: 'hard' },
        registry: REGISTRY,
      }),
      'budget-enforce',
      ctxWith(),
    );
    expect(JSON.stringify(findings)).not.toContain('commands in a plain shell');
  });

  it('names the value that an env need with values must hold, in the step that sets it', async () => {
    const mode = feature({ id: 'mode-needs', needs: [{ kind: 'env', anyOf: ['OMC_TEST_MODE'], values: { OMC_TEST_MODE: 'strict' } }] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([mode]) }), 'mode-needs', ctxWith());
    expect(problems(findings)).toContainEqual(
      expect.objectContaining({
        message: 'Set OMC_TEST_MODE=strict.',
        nextStep: 'Set OMC_TEST_MODE=strict in your shell or in settings.json.',
      }),
    );
  });

  it('reports an any need with an unchecked command as unknown, not as a problem', async () => {
    const gate = feature({
      id: 'gate-any',
      needs: [{ kind: 'any', of: [{ kind: 'env', anyOf: ['OMC_TEST_GATE_KEY'] }, { kind: 'command', run: 'omc test gate start' }] }],
    });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([gate]) }), 'gate-any', ctxWith());
    expect(findings).toContainEqual(expect.objectContaining({ status: 'unknown', message: expect.stringContaining('OMC_TEST_GATE_KEY') }));
    expect(problems(findings).filter((finding) => finding.message.includes('OMC_TEST_GATE_KEY'))).toEqual([]);
  });

  it('does not warn a both feature that its hooks alone read, from a value in settings.json, when a command needs it', async () => {
    userSettings({ env: { OMC_TEST_TTL: '30' } });
    const both = feature({ id: 'both-hooks', surface: 'both', needs: [{ kind: 'command', run: 'omc test both start' }] });
    const findings = await diagnoseFeatureWith(
      depsWith({ registry: registryOf([both], [{ kind: 'value', name: 'OMC_TEST_TTL', feature: 'both-hooks' }]) }),
      'both-hooks',
      ctxWith(),
    );
    expect(JSON.stringify(findings)).not.toContain('commands in a plain shell');
  });

  it('warns for OMC_COPILOT_PYTHON in settings.json when a command of the feature runs in a plain shell', async () => {
    userSettings({ env: { OMC_COPILOT_PYTHON: '/usr/bin/python3' } });
    const gateway = feature({ id: 'gateway-py', needs: [{ kind: 'command', run: 'node scripts/provider/provider-copilot.mjs start' }] });
    const findings = await diagnoseFeatureWith(
      depsWith({ registry: registryOf([gateway], [{ kind: 'value', name: 'OMC_COPILOT_PYTHON', feature: 'gateway-py' }]) }),
      'gateway-py',
      ctxWith(),
    );
    expect(problems(findings)).toEqual([
      expect.objectContaining({ message: 'OMC_COPILOT_PYTHON is set in settings.json only; commands in a plain shell do not see it.' }),
    ]);
  });

  it('does not warn for OMC_AGENT_TYPE_DENY, which only the hook reads, when a command of the feature runs in a plain shell', async () => {
    userSettings({ env: { OMC_AGENT_TYPE_DENY: 'executor' } });
    const delegate = feature({ id: 'delegate-hook', needs: [{ kind: 'command', run: 'omc test delegate init' }] });
    const findings = await diagnoseFeatureWith(
      depsWith({ registry: registryOf([delegate], [{ kind: 'value', name: 'OMC_AGENT_TYPE_DENY', feature: 'delegate-hook' }]) }),
      'delegate-hook',
      ctxWith(),
    );
    expect(problems(findings)).toEqual([]);
    expect(JSON.stringify(findings)).not.toContain('commands in a plain shell');
    expect(findings).toContainEqual(expect.objectContaining({ status: 'ok', message: 'OMC_AGENT_TYPE_DENY: set in settings.json.' }));
  });

  it('reports a feature need on a feature the panel cannot see as unknown, not as a problem', async () => {
    const helper = feature({ id: 'hand-helper', switch: { kind: 'manual', howTo: 'Start it yourself.' } });
    const dependent = feature({ id: 'hand-dependent', needs: [{ kind: 'feature', anyOf: ['hand-helper'] }] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([dependent, helper]) }), 'hand-dependent', ctxWith());
    expect(problems(findings)).toEqual([]);
    expect(findings).toContainEqual(
      expect.objectContaining({ status: 'unknown', message: 'Turn on hand-helper first; the panel cannot see whether it is on.' }),
    );
  });

  describe('OMC_RUN_BUDGET_USD in settings.json only, by the mode of budget-enforce', () => {
    const settingsOnly = (mode: string) => {
      userSettings({ env: { OMC_RUN_BUDGET_USD: '5' } });
      return diagnoseFeatureWith(depsWith({ env: { PATH: '', OMC_BUDGET_ENFORCE: mode } }), 'budget-enforce', ctxWith());
    };

    it.each(['off', 'shadow'])('gives no shell warning in mode %s, which blocks nothing', async (mode) => {
      expect(JSON.stringify(await settingsOnly(mode))).not.toContain('commands in a plain shell');
    });

    it('warns in mode hard, which blocks, that a plain shell does not see the value', async () => {
      expect(problems(await settingsOnly('hard'))).toContainEqual(
        expect.objectContaining({ message: 'OMC_RUN_BUDGET_USD is set in settings.json only; commands in a plain shell do not see it.' }),
      );
    });
  });

  it.each([['unset', undefined], ['off', 'off'], ['shadow', 'shadow']])(
    'names no budget limit while OMC_BUDGET_ENFORCE is %s and no limit is set',
    async (_label, mode) => {
      const env = mode === undefined ? { PATH: '' } : { PATH: '', OMC_BUDGET_ENFORCE: mode };
      const findings = await diagnoseFeatureWith(depsWith({ env }), 'budget-enforce', ctxWith());
      expect(JSON.stringify(findings)).not.toMatch(/Set OMC_RUN_BUDGET|omc budget usd/);
    },
  );

  describe('a manual switch with a variable (OMC_STATE_DIR)', () => {
    const stateDir = feature({
      id: 'state-dir',
      title: 'State directory',
      switch: { kind: 'manual', env: 'OMC_STATE_DIR', howTo: 'Set OMC_STATE_DIR to a directory in the shell.' },
      whenUnset: { state: 'off' },
    });
    const diagnoseWith = (env: Record<string, string>) =>
      diagnoseFeatureWith(depsWith({ env: { PATH: process.env.PATH ?? '', ...env }, registry: registryOf([stateDir]) }), 'state-dir', ctxWith());

    it('is ok when the variable is set to a directory: the switch is on', async () => {
      const findings = await diagnoseWith({ OMC_STATE_DIR: '/var/omc-state' });
      expect(problems(findings)).toEqual([]);
      expect(findings).toContainEqual(expect.objectContaining({ status: 'ok', message: 'State directory is on; set in the shell.' }));
    });

    it('is unknown, not a problem, when the variable is set to an empty value the panel cannot read', async () => {
      const findings = await diagnoseWith({ OMC_STATE_DIR: '' });
      expect(problems(findings)).toEqual([]);
      expect(findings).toContainEqual(
        expect.objectContaining({
          status: 'unknown',
          message: 'State directory: The variable is set to a value the panel cannot read, so its state is unknown.',
        }),
      );
    });

    it('is unchanged when the variable is not set: the switch is off by the code default', async () => {
      const findings = await diagnoseWith({});
      expect(problems(findings)).toEqual([]);
      expect(findings).toContainEqual(expect.objectContaining({ status: 'ok', message: 'State directory is off; the code default applies.' }));
    });
  });

  it('names a tool group that OMC_DISABLE_TOOLS turns off in capitals, as the tool registry reads it', async () => {
    const group = feature({
      id: 'group-ssh',
      switch: { kind: 'list', env: 'OMC_ENABLE_TOOLS', item: 'ssh' },
    });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_DISABLE_TOOLS: 'SSH' }, registry: registryOf([group]) }),
      'group-ssh',
      ctxWith(),
    );
    expect(problems(findings)).toEqual([
      expect.objectContaining({
        message: 'ssh is turned off by OMC_DISABLE_TOOLS in the shell.',
        nextStep: 'Remove ssh from OMC_DISABLE_TOOLS in the shell.',
      }),
    ]);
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

  it('shows the plain-shell note for an env need inside an any', async () => {
    userSettings({ env: { OMC_TEST_ANY_KEY: 'secret-value-any-6f3a' } });
    const both = feature({
      id: 'both-any-note',
      surface: 'both',
      needs: [{ kind: 'any', of: [{ kind: 'env', anyOf: ['OMC_TEST_ANY_KEY'] }] }],
    });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([both]) }), 'both-any-note', ctxWith());
    expect(problems(findings)).toEqual([]);
    expect(findings).toContainEqual(
      expect.objectContaining({ status: 'ok', message: 'Commands in a plain shell do not see OMC_TEST_ANY_KEY; set it in the shell too.' }),
    );
    expect(JSON.stringify(findings)).not.toContain('secret-value-any-6f3a');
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
    expect(findings[0].nextStep).toContain('each hold a JSON object');
    expect(JSON.stringify(findings)).not.toContain('SECRET-BROKEN-9c1');
  });

  it('says a project settings file that is JSON but not an object holds no settings, and does not call it broken', async () => {
    for (const text of ['[]', 'null']) {
      mkdirSync(join(project, '.claude'), { recursive: true });
      writeFileSync(join(project, '.claude', 'settings.json'), text);
      const findings = await diagnoseFeatureWith(
        depsWith({ registry: registryOf([feature({ id: 'not-object' })]) }),
        'not-object',
        ctxWith(),
      );
      expect(findings).toContainEqual(
        expect.objectContaining({
          status: 'problem',
          message: '.claude/settings.json does not contain a settings object, so it sets no values.',
        }),
      );
      expect(JSON.stringify(findings)).not.toContain('each hold a JSON object');
    }
  });

  it('reports a settings file that is not valid JSON for a command-line feature that a session need reads', async () => {
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(project, '.claude', 'settings.json'), '{"env": SECRET-BROKEN-4d2a');
    const session = feature({
      id: 'cli-session-broken',
      surface: 'cli',
      needs: [{ kind: 'env', anyOf: ['OMC_TEST_SESSION_KEY'], readBy: 'session' }],
    });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([session]) }), 'cli-session-broken', ctxWith());
    expect(findings).toHaveLength(1);
    expect(findings[0].nextStep).toContain('each hold a JSON object');
    expect(JSON.stringify(findings)).not.toContain('SECRET-BROKEN-4d2a');

    const plain = feature({ id: 'cli-plain-broken', surface: 'cli' });
    const plainFindings = await diagnoseFeatureWith(depsWith({ registry: registryOf([plain]) }), 'cli-plain-broken', ctxWith());
    expect(JSON.stringify(plainFindings)).not.toContain('each hold a JSON object');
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

  it('names the feature that a need on another feature lacks, and how to turn it on', async () => {
    const other = feature({ id: 'needed-on', switch: { kind: 'env', env: 'OMC_TEST_NEEDED', on: '1', off: '0' } });
    const needy = feature({ id: 'needy-feature', needs: [{ kind: 'feature', anyOf: ['needed-on'] }] });
    const missing = await diagnoseFeatureWith(depsWith({ registry: registryOf([needy, other]) }), 'needy-feature', ctxWith());
    expect(problems(missing)).toEqual([
      expect.objectContaining({ message: 'Turn on needed-on first.', nextStep: 'Turn on needed-on first: omc features enable needed-on.' }),
    ]);
    const present = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_TEST_NEEDED: '1' }, registry: registryOf([needy, other]) }),
      'needy-feature',
      ctxWith(),
    );
    expect(problems(present)).toEqual([]);
  });

  it('names the config key that a need lacks, and reads the key from the config file once it is set', async () => {
    const configured = feature({ id: 'config-need', needs: [{ kind: 'config', file: 'omc-config', path: 'panelTest.enabled' }] });
    const missing = await diagnoseFeatureWith(depsWith({ registry: registryOf([configured]) }), 'config-need', ctxWith());
    expect(problems(missing)).toEqual([
      expect.objectContaining({ message: 'Set panelTest.enabled in the config file.', nextStep: 'Check the config file, then set panelTest.enabled.' }),
    ]);
    writeJson(join(configDir, '.omc-config.json'), { panelTest: { enabled: true } });
    const present = await diagnoseFeatureWith(depsWith({ registry: registryOf([configured]) }), 'config-need', ctxWith());
    expect(problems(present)).toEqual([]);
  });

  it('names a platform and a Node version that a feature needs and this machine does not meet', async () => {
    const other: NodeJS.Platform = process.platform === 'win32' ? 'linux' : 'win32';
    const needy = feature({ id: 'platform-need', needs: [{ kind: 'platform', os: [other] }, { kind: 'node', major: 999 }] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([needy]) }), 'platform-need', ctxWith());
    expect(problems(findings)).toEqual([
      expect.objectContaining({ message: `Works only on ${other}.`, nextStep: `Use this feature only on ${other}.` }),
      expect.objectContaining({ message: 'Needs Node.js 999 or newer.', nextStep: 'Install Node.js 999 or newer.' }),
    ]);
  });

  it('sees a Telegram token and chat id that only settings.json holds, for a session feature', async () => {
    userSettings({ env: { OMC_TELEGRAM_BOT_TOKEN: 'telegram-test-token', OMC_TELEGRAM_CHAT_ID: 'telegram-test-chat' } });
    const reply = feature({ id: 'reply-telegram', needs: [{ kind: 'check', name: 'telegram-token' }] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([reply]) }), 'reply-telegram', ctxWith());
    expect(problems(findings)).toEqual([]);
    expect(JSON.stringify(findings)).not.toContain('telegram-test-token');
  });

  it('sees the Letta credentials that only settings.json holds, for a video provider check', async () => {
    userSettings({
      env: { OMC_VIDEO_PROVIDER: 'letta', LETTA_BASE_URL: 'https://letta.test.invalid', LETTA_API_KEY: 'letta-test-placeholder' },
    });
    const video = feature({ id: 'video-letta', needs: [{ kind: 'check', name: 'media-provider' }] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([video]) }), 'video-letta', ctxWith());
    expect(problems(findings)).toEqual([]);
    expect(JSON.stringify(findings)).not.toContain('letta-test-placeholder');
  });

  it('gives git-guardrails its own hook, so DISABLE_OMC does not report it', async () => {
    const findings = await diagnoseFeatureWith(depsWith({ env: { PATH: '', DISABLE_OMC: '1' } }), 'git-guardrails', ctxWith());
    expect(findings.some((finding) => finding.message.includes('DISABLE_OMC'))).toBe(false);
  });

  it.each([{ DISABLE_OMC: '1' }, { OMC_SKIP_HOOKS: 'pre-tool-use' }])('says for preserve-dirty that the copies before programs stop with %j', async (off) => {
    const findings = await diagnoseFeatureWith(depsWith({ env: { PATH: '', ...off } }), 'preserve-dirty', ctxWith());
    expect(findings.map((finding) => finding.message).join('\n')).toContain('the hooks pre-tool-use do not run. Its part in git-guardrails is not affected.');
  });

  it('does not report git-guardrails as switched off by OMC_SKIP_HOOKS, which its script does not read', async () => {
    const guarded = feature({ id: 'guarded', hooks: ['git-guardrails', 'code-pointers'] });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_SKIP_HOOKS: 'git-guardrails,code-pointers' }, registry: registryOf([guarded]) }),
      'guarded',
      ctxWith(),
    );
    const off = findings.find((finding) => finding.message.includes('OMC_SKIP_HOOKS in'));
    expect(off?.message).toContain('the hooks code-pointers do not run');
    expect(off?.message).toContain('the hooks code-pointers do not run. Its part in git-guardrails is not affected.');
  });

  it('tells a session that holds an old settings value to start a new session, when the host names the session', async () => {
    userSettings({ env: { OMC_TEST_SWITCH: '0' } });
    const findings = await diagnoseFeatureWith(
      depsWith({
        env: { PATH: '', OMC_TEST_SWITCH: '1', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'session-1' },
        registry: registryOf([feature({ id: 'session-old' })]),
      }),
      'session-old',
      ctxWith(),
    );
    const override = problems(findings).find((finding) => finding.message.includes('overrides'));
    expect(override?.nextStep).toBe('This session still holds the old value; start a new session. If the old value is still there after a restart, remove it from the shell that starts Claude Code.');
  });

  it('keeps the note neutral for an inherited CLAUDECODE, which does not name a session', async () => {
    userSettings({ env: { OMC_TEST_SWITCH: '0' } });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_TEST_SWITCH: '1', CLAUDECODE: '1' }, registry: registryOf([feature({ id: 'session-inherited' })]) }),
      'session-inherited',
      ctxWith(),
    );
    const override = problems(findings).find((finding) => finding.message.includes('overrides'));
    expect(override?.nextStep).toBe(
      'Remove OMC_TEST_SWITCH from the shell, then start a new terminal and Claude Code session. A session that is already running keeps the value it started with.',
    );
  });

  it('says the panel does not know the hooks of a feature without hooks, when OMC_SKIP_HOOKS is set', async () => {
    const plain = feature({ id: 'plain-skip' });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_SKIP_HOOKS: 'code-pointers' }, registry: registryOf([plain]) }),
      'plain-skip',
      ctxWith(),
    );
    expect(findings).toContainEqual({
      status: 'unknown',
      message: 'OMC_SKIP_HOOKS is set; the panel does not know which hooks belong to this feature.',
    });
  });

  it('says DISABLE_OMC stops the hooks of a feature without hooks only as a condition, when it is set', async () => {
    const plain = feature({ id: 'plain-off' });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', DISABLE_OMC: '1' }, registry: registryOf([plain]) }),
      'plain-off',
      ctxWith(),
    );
    expect(findings).toContainEqual({
      status: 'unknown',
      message: 'DISABLE_OMC is set in the shell. If plain-off uses hooks, that part will not run.',
      nextStep: 'Unset DISABLE_OMC in the shell.',
    });
  });

  it('gives the origin of the state, not of a variable that another layer decided', async () => {
    userSettings({ env: { OMC_ENABLE_TOOLS: 'git' } });
    const listed = feature({ id: 'listed-off', switch: { kind: 'list', env: 'OMC_ENABLE_TOOLS', item: 'git' } });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_DISABLE_TOOLS: 'git' }, registry: registryOf([listed]) }),
      'listed-off',
      ctxWith(),
    );
    expect(findings[0]).toEqual(expect.objectContaining({ status: 'ok', message: 'listed-off is off; set in the shell.' }));
  });

  it('does not read settings.json of the home directory as a project file', async () => {
    const home = join(root, 'home');
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
    writeJson(join(home, '.claude', 'settings.json'), { env: { OMC_TEST_SWITCH: '1' } });
    const findings = await diagnoseFeatureWith(
      depsWith({ cwd: home, registry: registryOf([feature({ id: 'home-user' })]) }),
      'home-user',
      ctxWith({ OMC_TEST_SWITCH: '0' }),
    );
    expect(problems(findings).find((finding) => finding.message.includes('loaded OMC_TEST_SWITCH'))).toBeDefined();
    expect(JSON.stringify(findings)).not.toContain('.claude/settings.json');
  });

  it.skipIf(process.platform === 'win32')('does not read settings.json of a linked home directory as a project file', async () => {
    const home = join(root, 'home');
    const link = join(root, 'home-link');
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
    writeJson(join(home, '.claude', 'settings.json'), { env: { OMC_TEST_SWITCH: '1' } });
    symlinkSync(home, link);
    const findings = await diagnoseFeatureWith(
      depsWith({ cwd: link, registry: registryOf([feature({ id: 'linked-home' })]) }),
      'linked-home',
      ctxWith({ OMC_TEST_SWITCH: '0' }),
    );
    expect(problems(findings).find((finding) => finding.message.includes('loaded OMC_TEST_SWITCH'))).toBeDefined();
    expect(JSON.stringify(findings)).not.toContain('.claude/settings.json');
  });

  it.skipIf(process.platform === 'win32')('does not read settings.json of a home directory as a project file through a linked config directory', async () => {
    const home = join(root, 'home');
    const link = join(root, 'config-link');
    mkdirSync(home, { recursive: true });
    writeJson(join(home, '.claude', 'settings.json'), { env: { OMC_TEST_SWITCH: '1' } });
    symlinkSync(join(home, '.claude'), link);
    process.env.CLAUDE_CONFIG_DIR = link;
    const findings = await diagnoseFeatureWith(
      depsWith({ cwd: home, registry: registryOf([feature({ id: 'linked-config' })]) }),
      'linked-config',
      ctxWith({ OMC_TEST_SWITCH: '0' }),
    );
    expect(problems(findings).find((finding) => finding.message.includes('loaded OMC_TEST_SWITCH'))).toBeDefined();
    expect(JSON.stringify(findings)).not.toContain('.claude/settings.json');
  });

  it('does not judge a vision model of a profile that extends a catalog and has no model id, which loadProfile rejects', async () => {
    const file = join(root, 'providers.jsonc');
    writeJson(file, {
      defaultProfile: 'acme',
      profiles: {
        acme: {
          extends: 'catalog:acme',
          models: { sonnet: { id: 'acme-large' } },
          extraModels: { v: { id: 'acme-text', vision: false } },
        },
      },
    });
    const vision = feature({ id: 'vision-profile', needs: [{ kind: 'check', name: 'vision-model' }] });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_PROVIDER_PROFILES_FILE: file }, registry: registryOf([vision]) }),
      'vision-profile',
      ctxWith(),
    );
    expect(problems(findings)).toEqual([]);
    expect(findings).toContainEqual(
      expect.objectContaining({ status: 'unknown', message: 'Not checked by the panel: Fix the provider profiles file.' }),
    );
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

describe('diagnosis of settings and config files', () => {
  it('takes an empty project value over the user value, as the loader merges it', async () => {
    writeJson(getConfigPaths().user, { companyContext: { name: 'Acme' } });
    writeJson(join(project, '.claude', 'omc.jsonc'), { companyContext: { name: '' } });
    const needy = feature({ id: 'company', needs: [{ kind: 'config', file: 'omc-jsonc', path: 'companyContext.name' }] });
    const findings = await diagnoseFeatureWith(depsWith({ env: { PATH: '' }, registry: registryOf([needy]) }), 'company', ctxWith());
    expect(problems(findings)).toEqual([expect.objectContaining({ message: 'Set companyContext.name in the config file.' })]);
  });

  it('reads .claude/omc.jsonc of the directory the command runs in, not of the git top-level', async () => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    writeJson(join(root, '.claude', 'omc.jsonc'), { companyContext: { name: '' } });
    writeJson(join(project, '.claude', 'omc.jsonc'), { companyContext: { name: 'Acme' } });
    const needy = feature({ id: 'company-sub', needs: [{ kind: 'config', file: 'omc-jsonc', path: 'companyContext.name' }] });
    const findings = await diagnoseFeatureWith(depsWith({ env: { PATH: '' }, registry: registryOf([needy]) }), 'company-sub', ctxWith());
    expect(problems(findings)).toEqual([]);
  });

  it('gives a doctor value of omc-jsonc the project file first, as the panel does', async () => {
    writeJson(join(project, '.claude', 'omc.jsonc'), { companyContext: { name: 'Acme' } });
    const valued = feature({ id: 'valued' });
    const setting: SettingEntry = { kind: 'value', name: 'omc-jsonc:companyContext.name', feature: 'valued' };
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '' }, registry: registryOf([valued], [setting]) }),
      'valued',
      ctxWith(),
    );
    expect(findings).toContainEqual({ status: 'ok', message: 'omc-jsonc:companyContext.name: set.' });
  });

  it('reads finalize.commands of omc-jsonc from the project file only, as omc finalize does', async () => {
    const setting: SettingEntry = { kind: 'value', name: 'omc-jsonc:finalize.commands', feature: 'finalizing' };
    const registry = registryOf([feature({ id: 'finalizing' })], [setting]);
    const finalizing = () => diagnoseFeatureWith(depsWith({ env: { PATH: '' }, registry }), 'finalizing', ctxWith());

    writeJson(getConfigPaths().user, { finalize: { commands: ['npm test'] } });
    expect(await finalizing()).toContainEqual({ status: 'ok', message: 'omc-jsonc:finalize.commands: not set.' });

    writeJson(join(project, '.claude', 'omc.jsonc'), { finalize: { commands: ['npm test'] } });
    expect(await finalizing()).toContainEqual({ status: 'ok', message: 'omc-jsonc:finalize.commands: set.' });
  });

  it('does not judge the home settings file as a project file, even when it is not an object', async () => {
    const home = join(root, 'home');
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
    writeJson(join(home, '.claude', 'settings.json'), []);
    const findings = await diagnoseFeatureWith(
      depsWith({ cwd: home, registry: registryOf([feature({ id: 'home-list' })]) }),
      'home-list',
      ctxWith(),
    );
    expect(JSON.stringify(findings)).not.toContain('does not contain a settings object');
  });

  it.skipIf(process.platform === 'win32')('refuses a project settings file that is a FIFO, without waiting for a writer', async () => {
    const fifo = join(project, '.claude', 'settings.json');
    mkdirSync(dirname(fifo), { recursive: true });
    execFileSync('mkfifo', [fifo]);
    // A writer opens the FIFO after a short wait. A read of the FIFO would wait for it and then succeed; the diagnosis must refuse it.
    const writer = spawn('sh', ['-c', `sleep 0.5; printf '{}' > "${fifo}"`], { stdio: 'ignore' });
    try {
      const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([feature({ id: 'fifo' })]) }), 'fifo', ctxWith());
      expect(findings).toEqual([
        expect.objectContaining({
          status: 'problem',
          message: 'Cannot read .claude/settings.json, so the feature cannot be diagnosed yet.',
        }),
      ]);
    } finally {
      writer.kill();
    }
  });

  it('names the project settings file that is not JSON, and diagnoses nothing else', async () => {
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(project, '.claude', 'settings.json'), '{"env": {');
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([feature({ id: 'broken-json' })]) }), 'broken-json', ctxWith());
    expect(findings).toEqual([
      expect.objectContaining({
        status: 'problem',
        message: 'Cannot read .claude/settings.json, so the feature cannot be diagnosed yet.',
      }),
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'kills the version probe and its children when omc gets Ctrl+C',
    async () => {
      const shellPid = join(root, 'shell.pid');
      const sleepPid = join(root, 'sleep.pid');
      const program = join(bin, 'omc-test-ctrlc');
      writeFileSync(program, `#!/bin/sh\necho $$ > "${shellPid}"\n/bin/sleep 30 &\necho $! > "${sleepPid}"\nwait\n`);
      chmodSync(program, 0o755);
      const slow = feature({
        id: 'ctrl-c',
        switch: { kind: 'manual', howTo: 'Set it by hand.' },
        needs: [{ kind: 'program', anyOf: ['omc-test-ctrlc'], minVersion: '1.0.0' }],
      });
      // The signal is delivered to this process only: the test records it instead of ending the test runner.
      const realKill = process.kill.bind(process);
      const selfSignals: string[] = [];
      const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
        if (pid !== process.pid) return realKill(pid, signal);
        selfSignals.push(String(signal));
        return true;
      });
      // The runner's own SIGINT listeners are set aside: the probe's reaction is the only one the default-reaction check sees.
      const otherListeners = process.listeners('SIGINT') as Array<(signal: NodeJS.Signals) => void>;
      process.removeAllListeners('SIGINT');
      try {
        const diagnosis = diagnoseFeatureWith(depsWith({ env: { PATH: bin }, registry: registryOf([slow]) }), 'ctrl-c', ctxWith());
        const deadline = Date.now() + 5_000;
        while (!existsSync(sleepPid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
        // The probe's handler is called directly: emitting SIGINT on the process would also run any other listener of it.
        const [probeSignal] = process.listeners('SIGINT') as Array<(signal: NodeJS.Signals) => void>;
        probeSignal!('SIGINT');
        await diagnosis;

        expect(selfSignals).toEqual(['SIGINT']);
        const pids = [shellPid, sleepPid].map((file) => Number(readFileSync(file, 'utf8').trim()));
        const gone = Date.now() + 2_000;
        while (pids.some(isAlive) && Date.now() < gone) await new Promise((resolve) => setTimeout(resolve, 50));
        expect(pids.map(isAlive)).toEqual([false, false]);
      } finally {
        killSpy.mockRestore();
        process.removeAllListeners('SIGINT');
        for (const listener of otherListeners) process.on('SIGINT', listener);
        for (const file of [shellPid, sleepPid]) {
          if (!existsSync(file)) continue;
          try {
            realKill(Number(readFileSync(file, 'utf8').trim()), 'SIGKILL');
          } catch {
            // Already gone.
          }
        }
      }
    },
    20_000,
  );

  it('takes a config value of 0 as no value, so the need is still reported', async () => {
    writeJson(join(project, '.claude', 'omc.jsonc'), { companyContext: { name: 0 } });
    const needy = feature({ id: 'company-zero', needs: [{ kind: 'config', file: 'omc-jsonc', path: 'companyContext.name' }] });
    const findings = await diagnoseFeatureWith(depsWith({ env: { PATH: '' }, registry: registryOf([needy]) }), 'company-zero', ctxWith());
    expect(problems(findings)).toEqual([expect.objectContaining({ message: 'Set companyContext.name in the config file.' })]);
  });

  it.skipIf(process.platform === 'win32')('does not read a FIFO that is the user settings file', () => {
    const fifo = join(configDir, 'settings.json');
    execFileSync('mkfifo', [fifo]);
    const writer = feedFifo(fifo);
    try {
      expect(() => readUserSettingsEnv('OMC_TEST_FIFO')).toThrow('settings.json is not a regular file');
    } finally {
      writer.kill();
    }
  });

  it.skipIf(process.platform === 'win32')('keeps the panel loading when the user settings file is a FIFO, and names the problem', () => {
    const fifo = join(configDir, 'settings.json');
    execFileSync('mkfifo', [fifo]);
    const writer = feedFifo(fifo);
    try {
      const model = loadPanelWith(depsWith({ registry: registryOf([feature({ id: 'user-fifo' })]) }));
      expect(model.problem).toContain('settings.json is not a regular file');
    } finally {
      writer.kill();
    }
  });

  it.skipIf(process.platform === 'win32')('names a project settings file that is a FIFO as unreadable, without reading it', () => {
    const fifo = join(project, '.claude', 'settings.json');
    mkdirSync(dirname(fifo), { recursive: true });
    execFileSync('mkfifo', [fifo]);
    const writer = feedFifo(fifo);
    try {
      const model = loadPanelWith(depsWith({ registry: registryOf([feature({ id: 'project-fifo' })]) }));
      expect(model.projectProblemFile).toBe('.claude/settings.json');
    } finally {
      writer.kill();
    }
  });

  it('turns a list item off when OMC_DISABLE_TOOLS names it in another case', () => {
    const listed = feature({ id: 'list-cased', switch: { kind: 'list', env: 'OMC_ENABLE_TOOLS', item: 'Git' } });
    const view = loadPanelWith(depsWith({ env: { PATH: '', OMC_DISABLE_TOOLS: 'GIT' }, registry: registryOf([listed]) })).features.find(
      (candidate) => candidate.id === 'list-cased',
    );
    expect(view).toMatchObject({ state: 'off', note: 'Turned off by OMC_DISABLE_TOOLS.' });
  });
});

describe('the session-coordinator plan', () => {
  it('asks removes-protection consent for coordinator, the addon that adds sessions by hand', () => {
    const env = { PATH: '', OMC_COORDINATOR_MCP_MUTATIONS: '1', OMC_COORDINATOR_MCP_ROOTS: '/tmp' };
    const plan = planBundle(loadPanelWith(depsWith({ env })), repoCatalog, 'session-coordinator', 'on');
    expect(plan.consent).toContainEqual(
      expect.objectContaining({ kind: 'removes-protection', items: expect.arrayContaining([expect.objectContaining({ id: 'coordinator' })]) }),
    );
  });
});
