import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// U1: the silent update check and install run under one exclusive lock. The npm install and the GitHub release fetch are stubs:
// child_process is mocked, and fetch answers a newer release in-process. No real npm, no network, no real ~/.claude.

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execSync: vi.fn(),
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

const NPM_INSTALL = 'npm install -g oh-my-claude-sisyphus@latest';

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'omc-silent-lock-'));
  const configDir = join(home, 'claude');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ silentAutoUpdate: true }));
  writeFileSync(join(configDir, '.omc-version.json'), JSON.stringify({ version: '1.0.0', installMethod: 'npm' }));

  const savedPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  delete process.env.CLAUDE_PLUGIN_ROOT;
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
  vi.stubEnv('OMC_SECURITY', '');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ tag_name: 'v99.0.0', body: '' }), { status: 200 })));
  vi.mocked(execSync).mockReset().mockReturnValue('{}');
  vi.mocked(execFileSync).mockReset().mockReturnValue('');
  vi.mocked(spawnSync).mockReset().mockReturnValue({ status: 0, stdout: '', stderr: '', pid: 0, output: [], signal: null, error: undefined } as never);

  onTestFinished(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (savedPluginRoot !== undefined) process.env.CLAUDE_PLUGIN_ROOT = savedPluginRoot;
    rmSync(home, { recursive: true, force: true });
  });
  return { configDir, stateFile: join(configDir, '.omc-silent-update.json'), logFile: join(configDir, '.omc-update.log') };
}

async function loadModules() {
  vi.resetModules();
  const updater = await import('../features/auto-update.js');
  const lock = await import('../lib/file-lock.js');
  return { silentAutoUpdate: updater.silentAutoUpdate, lock };
}

function installs(): unknown[][] {
  return vi.mocked(execSync).mock.calls.filter(([command]) => command === NPM_INSTALL);
}

describe('silentAutoUpdate exclusive lock', () => {
  it('lets one of two concurrent calls check and install', async () => {
    const { logFile } = setup();
    const { silentAutoUpdate } = await loadModules();

    // The first call takes the lock before its first await, so the second call finds it held by this live process.
    const [, second] = await Promise.all([silentAutoUpdate(), silentAutoUpdate()]);

    expect(installs()).toHaveLength(1);
    expect(second).toBeNull();
    const log = existsSync(logFile) ? readFileSync(logFile, 'utf-8') : '';
    expect(log.match(/already running in another session/g)).toHaveLength(1);
  });

  it('ends a session that does not get the lock with no install and no state write', async () => {
    const { stateFile } = setup();
    const { silentAutoUpdate, lock } = await loadModules();
    const held = await lock.acquireFileLock(lock.lockPathFor(stateFile));
    expect(held).not.toBeNull();

    try {
      expect(await silentAutoUpdate()).toBeNull();
    } finally {
      if (held) lock.releaseFileLock(held);
    }

    expect(installs()).toHaveLength(0);
    expect(existsSync(stateFile)).toBe(false);
  });

  it('releases the lock after a run, so the next call can check again', async () => {
    const { stateFile } = setup();
    const { silentAutoUpdate, lock } = await loadModules();

    await silentAutoUpdate();

    expect(existsSync(lock.lockPathFor(stateFile))).toBe(false);
  });
});
