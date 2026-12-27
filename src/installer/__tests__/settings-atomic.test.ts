import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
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
  // Error code that a rename onto settingsPath fails with, or null to let renames through.
  failSettingsRename: null as string | null,
  beforeReplace: null as (() => void) | null,
}));

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');

  return {
    ...actual,
    renameSync: (from: Parameters<typeof actual.renameSync>[0], to: Parameters<typeof actual.renameSync>[1]) => {
      const refusal = atomicState.failSettingsRename;
      if (refusal && String(to) === atomicState.settingsPath) {
        const error = new Error(`${refusal}: rename refused`) as NodeJS.ErrnoException;
        error.code = refusal;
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

/** Install with the rename onto settings.json refused by `code`; the write must still land in place. */
async function expectInPlaceWriteWhenRenameRefused(code: string): Promise<void> {
  const original = JSON.stringify({ theme: 'dark' }, null, 2);
  writeFileSync(settingsPath, original);
  chmodSync(settingsPath, 0o644);
  atomicState.failSettingsRename = code;
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

  const installer = await loadInstaller();
  const result = installer.install({ skipClaudeCheck: true, skipHud: true });

  const warned = warnSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
  expect(result.success).toBe(true);
  expect(warned).not.toContain('Could not configure settings.json');
  expect(lstatSync(settingsPath).isSymbolicLink()).toBe(false);
  expect(readFileSync(`${settingsPath}.bak`, 'utf-8')).toBe(original);
  expect(statSync(settingsPath).mode & 0o777).toBe(0o644);
  expect(JSON.parse(readFileSync(settingsPath, 'utf-8'))).toHaveProperty('hooks');
  expect(readdirSync(claudeConfigDir).filter((name) => name.startsWith('.settings.json.tmp.'))).toEqual([]);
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
    atomicState.failSettingsRename = null;
    atomicState.beforeReplace = null;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    atomicState.settingsPath = null;
    atomicState.failSettingsRename = null;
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
    if (process.platform !== 'win32') {
      expect(statSync(settingsPath).mode & 0o777).toBe(0o644);
    }
    expect(JSON.parse(readFileSync(settingsPath, 'utf-8'))).toHaveProperty('theme', 'dark');
    expect(readdirSync(claudeConfigDir).filter((name) => name.startsWith('.settings.json.tmp.'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('leaves settings.json unchanged and warns with the reason when the rename fails for another reason', async () => {
    const original = JSON.stringify({ theme: 'dark' }, null, 2);
    writeFileSync(settingsPath, original);
    atomicState.failSettingsRename = 'EIO';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const installer = await loadInstaller();
    const result = installer.install({ skipClaudeCheck: true, skipHud: true });

    const warned = warnSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
    expect(readFileSync(settingsPath, 'utf-8')).toBe(original);
    expect(warned).toContain('Could not configure settings.json');
    expect(warned).toContain('EIO: rename refused');
    expect(result.hooksConfigured).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('writes settings.json in place when the rename onto it is refused because it is a mount point', async () => {
    await expectInPlaceWriteWhenRenameRefused('EBUSY');
  });

  it.skipIf(process.platform === 'win32')('writes settings.json in place when the rename onto it crosses filesystems', async () => {
    await expectInPlaceWriteWhenRenameRefused('EXDEV');
  });

  it.skipIf(process.platform === 'win32')('still writes settings.json and warns when the backup cannot be created', async () => {
    const original = JSON.stringify({ theme: 'dark' }, null, 2);
    writeFileSync(settingsPath, original);
    // A directory where the backup file should go makes the backup rename fail.
    mkdirSync(`${settingsPath}.bak`);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const installer = await loadInstaller();
    const result = installer.install({ skipClaudeCheck: true, skipHud: true });

    const warned = warnSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
    expect(result.success).toBe(true);
    expect(warned).toContain('Could not back up settings.json');
    expect(JSON.parse(readFileSync(settingsPath, 'utf-8'))).toHaveProperty('hooks');
  });

  it.skipIf(process.platform === 'win32')('refuses to replace settings.json that has a second hard link and warns with the reason', async () => {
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

  it.skipIf(process.platform === 'win32')('creates the file behind a dangling relative symlink that climbs out of a symlinked config directory', async () => {
    // ~/.claude is a symlink to ~/dotfiles/claude, so "../shared/settings.json" resolves from the real directory.
    const realConfigDir = join(homeDir, 'dotfiles', 'claude');
    const target = join(homeDir, 'dotfiles', 'shared', 'settings.json');
    mkdirSync(realConfigDir, { recursive: true });
    mkdirSync(join(homeDir, 'dotfiles', 'shared'));
    rmSync(claudeConfigDir, { recursive: true, force: true });
    symlinkSync(realConfigDir, claudeConfigDir);
    symlinkSync('../shared/settings.json', settingsPath);

    const installer = await loadInstaller();
    const result = installer.install({ skipClaudeCheck: true, skipHud: true });

    expect(result.success).toBe(true);
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(settingsPath)).toBe('../shared/settings.json');
    expect(JSON.parse(readFileSync(target, 'utf-8'))).toHaveProperty('hooks');
    expect(existsSync(join(homeDir, 'shared'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('follows a chain of two dangling links to its end and keeps both links', async () => {
    const middle = join(claudeConfigDir, 'settings-middle.json');
    const target = join(homeDir, 'dotfiles', 'settings.json');
    mkdirSync(join(homeDir, 'dotfiles'));
    symlinkSync('settings-middle.json', settingsPath);
    symlinkSync('../dotfiles/settings.json', middle);

    const installer = await loadInstaller();
    const result = installer.install({ skipClaudeCheck: true, skipHud: true });

    expect(result.success).toBe(true);
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(lstatSync(middle).isSymbolicLink()).toBe(true);
    expect(readlinkSync(middle)).toBe('../dotfiles/settings.json');
    expect(JSON.parse(readFileSync(target, 'utf-8'))).toHaveProperty('hooks');
  });

  it.skipIf(process.platform === 'win32')('updates the file behind a symlinked settings.json and keeps the link', async () => {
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
