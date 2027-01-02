import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// U1 and R2/R3: the silent auto-update and a manual `omc update` share one update lock, in the global OMC state root, for every
// CLAUDE_CONFIG_DIR of the user. The npm install and the GitHub release fetch are stubs: child_process is mocked, and fetch
// answers a newer release in-process. No real npm, no network, no real ~/.claude.

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execSync: vi.fn(),
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
}));

const NPM_INSTALL = 'npm install -g oh-my-claude-sisyphus@latest';
const BUSY_MESSAGE = 'already running in the background';

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'omc-silent-lock-'));
  const configA = join(home, 'claude');
  const configB = join(home, 'claude-b');
  const omcHome = join(home, 'omc-home');
  for (const dir of [configA, configB]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.omc-config.json'), JSON.stringify({ silentAutoUpdate: true }));
    writeFileSync(join(dir, '.omc-version.json'), JSON.stringify({ version: '1.0.0', installMethod: 'npm' }));
  }

  const savedPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  delete process.env.CLAUDE_PLUGIN_ROOT;
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', configA);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
  vi.stubEnv('OMC_HOME', omcHome);
  vi.stubEnv('OMC_SECURITY', '');
  const fetchStub = vi.fn(async () => new Response(JSON.stringify({ tag_name: 'v99.0.0', body: '' }), { status: 200 }));
  vi.stubGlobal('fetch', fetchStub);
  vi.mocked(execSync).mockReset().mockReturnValue('{}');
  vi.mocked(execFileSync).mockReset().mockReturnValue('');
  vi.mocked(spawnSync).mockReset().mockReturnValue({ status: 0, stdout: '', stderr: '', pid: 0, output: [], signal: null, error: undefined } as never);

  onTestFinished(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (savedPluginRoot !== undefined) process.env.CLAUDE_PLUGIN_ROOT = savedPluginRoot;
    rmSync(home, { recursive: true, force: true });
  });
  return {
    configA,
    configB,
    omcHome,
    // The lock is one file in the OMC state root, whichever config dir a run uses.
    sharedLock: join(omcHome, 'state', 'update-install.lock'),
    fetchStub,
  };
}

async function loadModules() {
  vi.resetModules();
  const updater = await import('../features/auto-update.js');
  const lock = await import('../lib/file-lock.js');
  return { updater, lock };
}

function installs(): unknown[][] {
  return vi.mocked(execSync).mock.calls.filter(([command]) => command === NPM_INSTALL);
}

// The lock cannot be created, and the cause is not a busy lock. EACCES, EROFS and ENOSPC take the same path; root in CI cannot
// produce EACCES, so the test makes the state path a regular file, which fails the create for a different reason.
function blockStateDirectory(omcHome: string): void {
  mkdirSync(omcHome, { recursive: true });
  writeFileSync(join(omcHome, 'state'), 'not a directory\n');
}

describe('silentAutoUpdate exclusive lock', () => {
  it('lets one of two concurrent calls check and install', async () => {
    const { configA } = setup();
    const { updater } = await loadModules();

    // The first call takes the lock before its first await, so the second call finds it held by this live process.
    const [, second] = await Promise.all([updater.silentAutoUpdate(), updater.silentAutoUpdate()]);

    expect(installs()).toHaveLength(1);
    expect(second).toBeNull();
    const log = existsSync(join(configA, '.omc-update.log')) ? readFileSync(join(configA, '.omc-update.log'), 'utf-8') : '';
    expect(log.match(/already running in another session/g)).toHaveLength(1);
  });

  it('ends a run that does not get the lock with no install and no state write', async () => {
    const { configA, sharedLock } = setup();
    const { updater, lock } = await loadModules();
    const held = await lock.acquireFileLock(sharedLock);
    expect(held).not.toBeNull();

    try {
      expect(await updater.silentAutoUpdate()).toBeNull();
    } finally {
      if (held) lock.releaseFileLock(held);
    }

    expect(installs()).toHaveLength(0);
    expect(existsSync(join(configA, '.omc-silent-update.json'))).toBe(false);
  });

  it('ends a silent run with a log line and no install when the lock cannot be created', async () => {
    const { configA, omcHome, sharedLock } = setup();
    blockStateDirectory(omcHome);
    const { updater } = await loadModules();

    expect(await updater.silentAutoUpdate()).toBeNull();

    expect(installs()).toHaveLength(0);
    const log = readFileSync(join(configA, '.omc-update.log'), 'utf-8');
    expect(log).toContain('the update lock is unavailable');
    expect(log).toContain(sharedLock);
    expect(existsSync(join(configA, '.omc-silent-update.json'))).toBe(false);
  });

  it('releases the shared lock after a run, so the next call can check again', async () => {
    const { sharedLock } = setup();
    const { updater } = await loadModules();

    await updater.silentAutoUpdate();

    expect(existsSync(sharedLock)).toBe(false);
  });
});

describe('manual omc update and the shared update lock', () => {
  it('installs nothing and does not call npm while a background update holds the lock', async () => {
    const { sharedLock, fetchStub } = setup();
    const { updater, lock } = await loadModules();
    const held = await lock.acquireFileLock(sharedLock);
    expect(held).not.toBeNull();

    try {
      const result = await updater.performUpdate({ verbose: false });

      expect(result.success).toBe(false);
      expect(result.message).toContain(BUSY_MESSAGE);
      expect(result.message).toContain(sharedLock);
      expect(result.message).toContain('wait 30 seconds');
      expect(installs()).toHaveLength(0);
      expect(fetchStub).not.toHaveBeenCalled();
    } finally {
      if (held) lock.releaseFileLock(held);
    }
  });

  it('is blocked by a silent run from another config dir, because the lock is not in CLAUDE_CONFIG_DIR', async () => {
    const { configA, configB, sharedLock } = setup();
    const { updater, lock } = await loadModules();
    // A silent run under config dir A holds the lock; this session uses config dir B.
    const held = await lock.acquireFileLock(sharedLock);
    expect(held).not.toBeNull();
    vi.stubEnv('CLAUDE_CONFIG_DIR', configB);

    try {
      const result = await updater.performUpdate({ verbose: false });

      expect(result.success).toBe(false);
      expect(result.message).toContain(BUSY_MESSAGE);
      expect(installs()).toHaveLength(0);
      expect(existsSync(join(configB, '.omc-version.json'))).toBe(true);
      expect(readFileSync(join(configB, '.omc-version.json'), 'utf-8')).not.toContain('"lastCheckAt"');
      expect(existsSync(join(configA, '.omc-silent-update.json'))).toBe(false);
    } finally {
      if (held) lock.releaseFileLock(held);
    }
  });

  it('does not run the silent update under config dir B while the shared lock is held', async () => {
    const { configB, sharedLock } = setup();
    const { updater, lock } = await loadModules();
    vi.stubEnv('CLAUDE_CONFIG_DIR', configB);
    const held = await lock.acquireFileLock(sharedLock);
    expect(held).not.toBeNull();

    try {
      expect(await updater.silentAutoUpdate()).toBeNull();
    } finally {
      if (held) lock.releaseFileLock(held);
    }

    expect(installs()).toHaveLength(0);
  });

  it('installs once with one warning that names the lock path when the lock cannot be created', async () => {
    const { omcHome, sharedLock } = setup();
    blockStateDirectory(omcHome);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { updater } = await loadModules();

    try {
      const result = await updater.performUpdate({ verbose: false });

      expect(result.message).not.toContain(BUSY_MESSAGE);
      expect(installs()).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(sharedLock);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not take the lock for omc update --check', async () => {
    const { sharedLock, fetchStub } = setup();
    const { updater, lock } = await loadModules();
    const held = await lock.acquireFileLock(sharedLock);
    expect(held).not.toBeNull();

    try {
      const result = await updater.checkForUpdates();

      expect(result.latestVersion).toBe('99.0.0');
      expect(fetchStub).toHaveBeenCalled();
      expect(installs()).toHaveLength(0);
    } finally {
      if (held) lock.releaseFileLock(held);
    }
  });
});

describe('omc update --background', () => {
  it('prints nothing and runs the silent update once', async () => {
    setup();
    await loadModules();
    // Importing the CLI parses process.argv unless this is set; the test parses its own argument list instead.
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    const { buildProgram } = await import('../cli/index.js');
    const logSpies = [
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'info').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
    ];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    try {
      await buildProgram().parseAsync(['node', 'omc', 'update', '--background'], { from: 'node' });

      for (const spy of logSpies) expect(spy).not.toHaveBeenCalled();
      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(installs()).toHaveLength(1);
    } finally {
      for (const spy of logSpies) spy.mockRestore();
      stdoutSpy.mockRestore();
    }
  }, 30_000);
});
