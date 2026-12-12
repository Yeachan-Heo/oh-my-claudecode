import { execSync } from 'node:child_process';
import { Console } from 'node:console';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execSync: vi.fn(),
}));

async function setup() {
  const home = mkdtempSync(join(tmpdir(), 'omc-update-check-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
  vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');

  // The CLI singleton and version file path are both captured at import time.
  vi.resetModules();
  const { buildProgram } = await import('../index.js');
  const updater = await import('../../features/auto-update.js');
  const install = vi.spyOn(updater, 'performUpdate').mockRejectedValue(new Error('unexpected install'));
  vi.mocked(execSync).mockReset().mockReturnValue(JSON.stringify({
    dependencies: { 'oh-my-claude-sisyphus': { version: '1.0.0' } },
  }));
  const release = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', release);
  vi.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit ${code}`); });

  // Route Vitest's console through the same streams as direct CLI writes.
  vi.stubGlobal('console', new Console(process.stdout, process.stderr));
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const check = (...flags: string[]) => buildProgram().parseAsync(['node', 'omc', 'update', '--check', ...flags]);
  return { check, release, stdout, stderr, install, updater };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('omc update --check', () => {
  it.each(['2.0.0', '1.0.0'])('checks release %s silently without a display-only npm lookup', async (version) => {
    const { check, release, stdout, stderr, install } = await setup();
    release.mockResolvedValue(Response.json({ tag_name: `v${version}` }));

    await check('--quiet');

    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    const lookups = vi.mocked(execSync).mock.calls.filter(([command]) => command.startsWith('npm list -g '));
    expect(lookups).toHaveLength(2);
  });

  it('reports the available update and install hint by default without installing', async () => {
    const { check, release, stdout, stderr, install } = await setup();
    release.mockResolvedValue(Response.json({ tag_name: 'v2.0.0' }));

    await check();

    const output = stdout.mock.calls.map(([chunk]) => chunk).join('');
    expect(output).toContain('Install method: npm');
    expect(output).toContain('Update Available!');
    expect(output).toContain('2.0.0');
    expect(output).toContain('Run without --check to install the update.');
    expect(stderr).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  });

  it('reports a matching version without suggesting or installing an update even with --force', async () => {
    const { check, release, stdout, stderr, install } = await setup();
    release.mockResolvedValue(Response.json({ tag_name: 'v1.0.0' }));

    await check('--force');

    const output = stdout.mock.calls.map(([chunk]) => chunk).join('');
    expect(output).toContain('Current version: 1.0.0');
    expect(output).toContain('up to date');
    expect(output).not.toContain('Run without --check');
    expect(stderr).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  });

  it('keeps diagnostics and exits nonzero on a failed quiet check', async () => {
    const { check, release, stdout, stderr, install } = await setup();
    release.mockRejectedValue(new Error('network unavailable'));

    await expect(check('--quiet')).rejects.toThrow('exit 1');

    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls.map(([chunk]) => chunk).join('')).toContain('Update failed: network unavailable');
    expect(install).not.toHaveBeenCalled();
  });

  it('preserves metadata written during the release request when recording the check', async () => {
    const { check, release, updater } = await setup();
    const newer = { version: '1.1.0', installedAt: '2025-01-01T00:00:00Z', installMethod: 'source' } as const;
    release.mockImplementation(async () => {
      updater.saveVersionMetadata(newer);
      return Response.json({ tag_name: 'v2.0.0' });
    });

    await check('--quiet');

    expect(JSON.parse(readFileSync(updater.VERSION_FILE, 'utf8'))).toMatchObject({
      ...newer,
      lastCheckAt: expect.any(String),
    });
  });
});
