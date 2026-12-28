import { execSync } from 'node:child_process';
import { Console } from 'node:console';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

// The hidden branch of `omc update --background`, which the standalone SessionStart hook starts detached.
// silentAutoUpdate is stubbed, so this test never runs npm, reaches the network or touches a real config dir.

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execSync: vi.fn(),
}));

async function setup() {
  const home = mkdtempSync(join(tmpdir(), 'omc-update-background-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
  vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');

  // The CLI singleton and version file path are both captured at import time.
  vi.resetModules();
  const { buildProgram } = await import('../index.js');
  const updater = await import('../../features/auto-update.js');
  const background = vi.spyOn(updater, 'silentAutoUpdate').mockResolvedValue(null);
  const install = vi.spyOn(updater, 'performUpdate').mockRejectedValue(new Error('unexpected install'));
  const check = vi.spyOn(updater, 'checkForUpdates').mockRejectedValue(new Error('unexpected check'));
  vi.mocked(execSync).mockReset().mockReturnValue('{}');

  // Route Vitest's console through the same streams as direct CLI writes, so a stray log line shows up as a write.
  vi.stubGlobal('console', new Console(process.stdout, process.stderr));
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const run = (...args: string[]) => buildProgram().parseAsync(['node', 'omc', 'update', ...args]);
  return { buildProgram, run, background, install, check, stdout, stderr };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('omc update --background', () => {
  it('calls silentAutoUpdate once and prints nothing', async () => {
    const { run, background, install, check, stdout, stderr } = await setup();

    await run('--background');

    expect(background).toHaveBeenCalledTimes(1);
    expect(install).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
  });

  it('stays hidden from the update help', async () => {
    const { buildProgram } = await setup();
    const update = buildProgram().commands.find((command) => command.name() === 'update');

    expect(update).toBeDefined();
    expect(update?.helpInformation()).not.toContain('--background');
  });
});
