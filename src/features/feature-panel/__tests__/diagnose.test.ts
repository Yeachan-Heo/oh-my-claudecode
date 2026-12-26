import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultRequirementMet } from '../../whats-new/index.js';
import { diagnoseFeature, diagnoseFeatureWith } from '../diagnose.js';
import { defaultDeps, type PanelDeps } from '../panel.js';
import { FEATURE_REGISTRY } from '../registry.js';
import type { FeatureEntry, Finding, Registry, SettingEntry } from '../types.js';

const SAVED_KEYS = [
  'CLAUDE_CONFIG_DIR',
  'OMC_CLAUDE_CONFIG_DIR',
  'HOME',
  'OMC_TELEGRAM_BOT_TOKEN',
  'OMC_TELEGRAM_CHAT_ID',
] as const;

let root: string;
let project: string;
let configDir: string;
let bin: string;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-diagnose-'));
  project = join(root, 'project');
  configDir = join(root, 'claude-config');
  bin = join(root, 'bin');
  mkdirSync(project, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  for (const key of SAVED_KEYS) saved.set(key, process.env[key]);
  process.env.CLAUDE_CONFIG_DIR = configDir;
  process.env.HOME = root;
  delete process.env.OMC_CLAUDE_CONFIG_DIR;
  delete process.env.OMC_TELEGRAM_BOT_TOKEN;
  delete process.env.OMC_TELEGRAM_CHAT_ID;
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

function depsWith(overrides: Partial<PanelDeps> = {}): PanelDeps {
  return { ...defaultDeps(), env: { PATH: process.env.PATH ?? '' }, cwd: project, home: root, ...overrides };
}

function ctxWith(loaded: Record<string, string> = {}): { loadedFromSettings: ReadonlyMap<string, string> } {
  return { loadedFromSettings: new Map(Object.entries(loaded)) };
}

function problems(findings: Finding[]): Finding[] {
  return findings.filter((finding) => finding.status === 'problem');
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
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

  it('gives unknown for a program that does not answer, and kills it after 3 seconds', async () => {
    if (process.platform === 'win32') return;
    const pidFile = join(root, 'slow.pid');
    const program = join(bin, 'omc-test-slow');
    writeFileSync(program, `#!/bin/sh\necho $$ > "${pidFile}"\nsleep 30\n`);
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

    expect(findings.find((finding) => finding.message.includes('omc-test-slow'))?.status).toBe('unknown');
    expect(elapsed).toBeGreaterThanOrEqual(2_500);
    expect(elapsed).toBeLessThan(10_000);

    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    const deadline = Date.now() + 2_000;
    while (isAlive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(isAlive(pid)).toBe(false);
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

  it('gives the same missing Telegram token as whats-new', async () => {
    expect(defaultRequirementMet('telegram-token')).toBe(false);
    const reply = feature({ id: 'reply', needs: [{ kind: 'check', name: 'telegram-token' }] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([reply]) }), 'reply', ctxWith());
    const missing = problems(findings);
    expect(missing).toEqual([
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

  it('says a running omc loaded another value from settings.json, and not the values', async () => {
    userSettings({ env: { OMC_TEST_SWITCH: '1' } });
    const findings = await diagnoseFeatureWith(
      depsWith({ registry: registryOf([feature({ id: 'loaded' })]) }),
      'loaded',
      ctxWith({ OMC_TEST_SWITCH: '0' }),
    );
    const stale = problems(findings).find((finding) => finding.message.includes('loaded OMC_TEST_SWITCH'));
    expect(stale?.nextStep).toBe('Start Claude Code again so omc loads settings.json.');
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

  it('names the hooks that DISABLE_OMC switches off', async () => {
    const hooked = feature({ id: 'hooked', hooks: ['code-pointers', 'top-of-mind'] });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', DISABLE_OMC: '1' }, registry: registryOf([hooked]) }),
      'hooked',
      ctxWith(),
    );
    const disabled = problems(findings).find((finding) => finding.message.includes('DISABLE_OMC'));
    expect(disabled?.message).toContain('code-pointers, top-of-mind');
    expect(disabled?.nextStep).toContain('DISABLE_OMC');
  });

  it('names only the hooks that OMC_SKIP_HOOKS switches off', async () => {
    const hooked = feature({ id: 'skipped', hooks: ['code-pointers', 'top-of-mind'] });
    const findings = await diagnoseFeatureWith(
      depsWith({ env: { PATH: '', OMC_SKIP_HOOKS: 'top-of-mind,unrelated' }, registry: registryOf([hooked]) }),
      'skipped',
      ctxWith(),
    );
    const skipped = problems(findings).find((finding) => finding.message.includes('OMC_SKIP_HOOKS'));
    expect(skipped?.message).toBe('OMC_SKIP_HOOKS turns off these hooks of this feature: top-of-mind.');
    expect(JSON.stringify(findings)).not.toContain('unrelated');
  });

  it('names the hooks that disableAllHooks switches off in settings.json', async () => {
    userSettings({ disableAllHooks: true });
    const hooked = feature({ id: 'all', hooks: ['code-pointers'] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([hooked]) }), 'all', ctxWith());
    const all = problems(findings).find((finding) => finding.message.includes('disableAllHooks'));
    expect(all?.message).toBe('disableAllHooks is true in settings.json, so these hooks do not run: code-pointers.');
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

describe('hook file', () => {
  it('is present in this install, so no hook finding names it', async () => {
    expect(existsSync(fileURLToPath(new URL('../../../../hooks/hooks.json', import.meta.url)))).toBe(true);
    const hooked = feature({ id: 'present', hooks: ['code-pointers'] });
    const findings = await diagnoseFeatureWith(depsWith({ registry: registryOf([hooked]) }), 'present', ctxWith());
    expect(findings.some((finding) => finding.message.includes('hooks/hooks.json'))).toBe(false);
  });
});
