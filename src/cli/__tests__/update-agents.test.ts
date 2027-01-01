import { execSync } from 'node:child_process';
import { Console } from 'node:console';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ReleaseInfo } from '../../features/auto-update.js';

// `omc update --agents` runs through the CLI, so updateAgents and the OMC updater are stubbed: this test never installs
// anything, runs npm, reaches the network or touches a real config dir.

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execSync: vi.fn(),
}));

async function setup() {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-update-agents-')));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
  vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
  vi.mocked(execSync).mockReset().mockReturnValue('{}');

  // The CLI singleton and version file path are both captured at import time.
  vi.resetModules();
  const { buildProgram } = await import('../index.js');
  const updater = await import('../../features/auto-update.js');
  const agents = await import('../../features/agent-cli-updates/install.js');
  const updateAgents = vi.spyOn(agents, 'updateAgents').mockResolvedValue({ lines: [], failed: false });
  const performUpdate = vi.spyOn(updater, 'performUpdate').mockRejectedValue(new Error('unexpected OMC install'));
  const checkForUpdates = vi.spyOn(updater, 'checkForUpdates').mockRejectedValue(new Error('unexpected OMC check'));
  vi.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit ${code}`); });

  // Route Vitest's console through the same streams as direct CLI writes, so a stray log line shows up as a write.
  vi.stubGlobal('console', new Console(process.stdout, process.stderr));
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const run = (...args: string[]) => buildProgram().parseAsync(['node', 'omc', 'update', ...args]);
  return { buildProgram, run, updateAgents, performUpdate, checkForUpdates, stdout, stderr };
}

function text(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map(([chunk]) => String(chunk)).join('');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('omc update --agents', () => {
  it('is listed in the update help', async () => {
    const { buildProgram } = await setup();
    const update = buildProgram().commands.find((command) => command.name() === 'update');

    expect(update?.helpInformation()).toContain('--agents');
  });

  it('updates the agents without running the OMC update', async () => {
    const { run, updateAgents, performUpdate, checkForUpdates } = await setup();

    await run('--agents');

    expect(updateAgents).toHaveBeenCalledWith({ check: false });
    expect(performUpdate).not.toHaveBeenCalled();
    expect(checkForUpdates).not.toHaveBeenCalled();
  });

  it('with --check only lists the agents and installs nothing', async () => {
    const { run, updateAgents, performUpdate, stdout } = await setup();
    updateAgents.mockResolvedValue({ lines: ['codex: update available 0.177.0 -> 0.180.0'], failed: false });

    await run('--agents', '--check');

    expect(updateAgents).toHaveBeenCalledWith({ check: true });
    expect(performUpdate).not.toHaveBeenCalled();
    expect(text(stdout)).toContain('codex: update available 0.177.0 -> 0.180.0');
  });

  it('prints the result lines and exits normally when no update failed', async () => {
    const { run, updateAgents, stdout, stderr } = await setup();
    updateAgents.mockResolvedValue({
      lines: ['gemini: skipped, it is running; run omc update --agents again when it is idle'],
      failed: false,
    });

    await expect(run('--agents')).resolves.toBeDefined();

    expect(text(stdout)).toContain('gemini: skipped, it is running; run omc update --agents again when it is idle');
    expect(stderr).not.toHaveBeenCalled();
  });

  it('prints nothing with --quiet when no update failed', async () => {
    const { run, updateAgents, stdout } = await setup();
    updateAgents.mockResolvedValue({ lines: ['codex: updated 0.177.0 -> 0.180.0'], failed: false });

    await run('--agents', '--quiet');

    expect(stdout).not.toHaveBeenCalled();
  });

  it('exits 1 when an update failed and shows the failure on stderr', async () => {
    const { run, updateAgents, stderr } = await setup();
    updateAgents.mockResolvedValue({
      lines: ['codex: update failed (exit 243): npm install -g @openai/codex@latest', '  npm ERR! code EACCES'],
      failed: true,
    });

    await expect(run('--agents')).rejects.toThrow('exit 1');

    expect(text(stderr)).toContain('codex: update failed (exit 243): npm install -g @openai/codex@latest');
  });

  it('exits 1 when the update itself throws', async () => {
    const { run, updateAgents, stderr } = await setup();
    updateAgents.mockRejectedValue(new Error('lock unavailable'));

    await expect(run('--agents')).rejects.toThrow('exit 1');

    expect(text(stderr)).toContain('Update failed: lock unavailable');
  });
});

describe('omc update without --agents', () => {
  it('still checks and installs the OMC update and never touches the agents', async () => {
    const { run, updateAgents, performUpdate, checkForUpdates } = await setup();
    checkForUpdates.mockResolvedValue({
      currentVersion: '1.0.0',
      latestVersion: '2.0.0',
      updateAvailable: true,
      releaseInfo: {} as ReleaseInfo,
      releaseNotes: '',
    });
    performUpdate.mockResolvedValue({
      success: true,
      previousVersion: '1.0.0',
      newVersion: '2.0.0',
      message: 'Updated to 2.0.0',
    });

    await run();

    expect(checkForUpdates).toHaveBeenCalledOnce();
    expect(performUpdate).toHaveBeenCalledOnce();
    expect(updateAgents).not.toHaveBeenCalled();
  });

  it('with --check neither installs the OMC update nor touches the agents', async () => {
    const { run, updateAgents, performUpdate, checkForUpdates } = await setup();
    checkForUpdates.mockResolvedValue({
      currentVersion: '1.0.0',
      latestVersion: '2.0.0',
      updateAvailable: true,
      releaseInfo: {} as ReleaseInfo,
      releaseNotes: '',
    });

    await run('--check');

    expect(performUpdate).not.toHaveBeenCalled();
    expect(updateAgents).not.toHaveBeenCalled();
  });
});
