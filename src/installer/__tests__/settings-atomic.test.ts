import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const atomicState = vi.hoisted(() => ({
  settingsPath: null as string | null,
  failSettingsRename: false,
  beforeReplace: null as (() => void) | null,
}));

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');

  return {
    ...actual,
    renameSync: (from: Parameters<typeof actual.renameSync>[0], to: Parameters<typeof actual.renameSync>[1]) => {
      if (atomicState.failSettingsRename && String(to) === atomicState.settingsPath) {
        const error = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException;
        error.code = 'EBUSY';
        throw error;
      }
      return actual.renameSync(from, to);
    },
  };
});

vi.mock('../../lib/atomic-write.js', async () => {
  const actual = await vi.importActual<typeof import('../../lib/atomic-write.js')>('../../lib/atomic-write.js');

  return {
    ...actual,
    atomicReplaceUserFileSync: (...args: Parameters<typeof actual.atomicReplaceUserFileSync>) => {
      const beforeReplace = atomicState.beforeReplace;
      atomicState.beforeReplace = null;
      beforeReplace?.();
      return actual.atomicReplaceUserFileSync(...args);
    },
  };
});

const originalEnv = { ...process.env };

let tempRoot: string;
let homeDir: string;
let claudeConfigDir: string;
let codexHome: string;
let omcHome: string;
let settingsPath: string;

async function loadInstaller() {
  vi.resetModules();
  process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
  process.env.HOME = homeDir;
  process.env.CODEX_HOME = codexHome;
  process.env.OMC_HOME = omcHome;
  delete process.env.CLAUDE_PLUGIN_ROOT;
  delete process.env.OMC_PLUGIN_ROOT;
  return import('../index.js');
}

describe('install() settings.json atomic write with backup', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'omc-settings-atomic-'));
    homeDir = join(tempRoot, 'home');
    claudeConfigDir = join(homeDir, '.claude');
    codexHome = join(tempRoot, '.codex');
    omcHome = join(tempRoot, '.omc');

    mkdirSync(claudeConfigDir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(omcHome, { recursive: true });

    settingsPath = join(claudeConfigDir, 'settings.json');
    atomicState.settingsPath = settingsPath;
    atomicState.failSettingsRename = false;
    atomicState.beforeReplace = null;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    atomicState.settingsPath = null;
    atomicState.failSettingsRename = false;
    atomicState.beforeReplace = null;
    rmSync(tempRoot, { recursive: true, force: true });
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it('keeps the previous bytes in settings.json.bak and keeps the file mode', async () => {
    const original = JSON.stringify({ theme: 'dark' }, null, 2);
    writeFileSync(settingsPath, original);
    chmodSync(settingsPath, 0o644);

    const installer = await loadInstaller();
    const result = installer.install({ skipClaudeCheck: true, skipHud: true });

    expect(result.success).toBe(true);
    expect(readFileSync(`${settingsPath}.bak`, 'utf-8')).toBe(original);
    expect(statSync(settingsPath).mode & 0o777).toBe(0o644);
    expect(JSON.parse(readFileSync(settingsPath, 'utf-8'))).toHaveProperty('theme', 'dark');
    expect(readdirSync(claudeConfigDir).filter((name) => name.startsWith('.settings.json.tmp.'))).toEqual([]);
  });

  it('leaves settings.json unchanged and warns with the reason when the rename is refused', async () => {
    const original = JSON.stringify({ theme: 'dark' }, null, 2);
    writeFileSync(settingsPath, original);
    atomicState.failSettingsRename = true;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const installer = await loadInstaller();
    const result = installer.install({ skipClaudeCheck: true, skipHud: true });

    const warned = warnSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
    expect(readFileSync(settingsPath, 'utf-8')).toBe(original);
    expect(warned).toContain('Could not configure settings.json');
    expect(warned).toContain('EBUSY: resource busy or locked');
    expect(result.hooksConfigured).toBe(false);
  });

  it('refuses to replace settings.json that has a second hard link and warns with the reason', async () => {
    const original = JSON.stringify({ theme: 'dark' }, null, 2);
    writeFileSync(settingsPath, original);
    linkSync(settingsPath, join(homeDir, 'settings-alias.json'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const installer = await loadInstaller();
    const result = installer.install({ skipClaudeCheck: true, skipHud: true });

    const warned = warnSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
    expect(readFileSync(settingsPath, 'utf-8')).toBe(original);
    expect(warned).toContain('Could not configure settings.json');
    expect(warned).toContain('hard links');
    expect(result.hooksConfigured).toBe(false);
  });

  it('re-reads and configures again when settings.json is replaced after it was read', async () => {
    writeFileSync(settingsPath, JSON.stringify({ theme: 'dark' }, null, 2));
    atomicState.beforeReplace = () => {
      const current = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
      const replacement = join(claudeConfigDir, 'concurrent-settings.tmp');
      writeFileSync(replacement, JSON.stringify({ ...current, concurrentKey: 'kept' }, null, 2));
      renameSync(replacement, settingsPath);
    };

    const installer = await loadInstaller();
    const result = installer.install({ skipClaudeCheck: true, skipHud: true });

    const written = JSON.parse(readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>;
    expect(result.success).toBe(true);
    expect(atomicState.beforeReplace).toBeNull();
    expect(written.theme).toBe('dark');
    expect(written.concurrentKey).toBe('kept');
    expect(written).toHaveProperty('hooks');
  });

  it.skipIf(process.platform === 'win32')('creates the file behind a dangling symlinked settings.json and keeps the link', async () => {
    const target = join(homeDir, 'dotfiles', 'settings.json');
    mkdirSync(join(homeDir, 'dotfiles'));
    symlinkSync(target, settingsPath);

    const installer = await loadInstaller();
    const result = installer.install({ skipClaudeCheck: true, skipHud: true });

    expect(result.success).toBe(true);
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf-8'))).toHaveProperty('hooks');
  });

  it('updates the file behind a symlinked settings.json and keeps the link', async () => {
    const target = join(homeDir, 'dotfiles-settings.json');
    writeFileSync(target, JSON.stringify({ theme: 'dark' }, null, 2));
    symlinkSync(target, settingsPath);

    const installer = await loadInstaller();
    const result = installer.install({ skipClaudeCheck: true, skipHud: true });

    expect(result.success).toBe(true);
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf-8'))).toHaveProperty('theme', 'dark');
  });
});
