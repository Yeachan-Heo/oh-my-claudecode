import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'fs';
import { spawnSync } from 'child_process';
import { clearSecurityConfigCache } from '../../lib/security-config.js';
import { detectCli, detectAllClis, probeCli, probeTeamCli, runResolvedCli } from '../cli-detection.js';
import { findWindowsCommand } from '../../../scripts/lib/windows-shim.mjs';

vi.mock('../../../scripts/lib/windows-shim.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../scripts/lib/windows-shim.mjs')>();
  return {
    ...actual,
    findWindowsCommand: vi.fn(actual.findWindowsCommand),
  };
});

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawnSync: vi.fn(actual.spawnSync),
  };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: vi.fn(actual.existsSync),
  };
});

function setProcessPlatform(platform: NodeJS.Platform): () => void {
  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  return () => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  };
}

function spawnResult(
  overrides: Partial<{
    status: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
    error: NodeJS.ErrnoException;
  }> = {},
): any {
  return {
    status: 1,
    signal: null,
    stdout: '',
    stderr: '',
    pid: 0,
    output: [],
    ...overrides,
  };
}

describe('cli-detection', () => {
  const mockSpawnSync = vi.mocked(spawnSync);
  const mockExistsSync = vi.mocked(existsSync);
  const mockFindWindowsCommand = vi.mocked(findWindowsCommand);
  let restorePlatform: (() => void) | undefined;

  beforeEach(() => {
    mockSpawnSync.mockReset();
    mockExistsSync.mockReset();
    // Fake Windows disk: every path exists except one mangled by the console code page.
    mockExistsSync.mockImplementation((path) => !String(path).includes('\uFFFD'));
    mockFindWindowsCommand.mockReset();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    restorePlatform?.();
    restorePlatform = undefined;
    vi.unstubAllEnvs();
    clearSecurityConfigCache();
    mockExistsSync.mockReset();
  });

  it('probes only the path accepted for this launch and revalidates it on the next check', () => {
    const windows = process.platform === 'win32';
    const cliPath = windows ? 'C:\\Tools\\claude.exe' : '/usr/local/bin/claude';
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: cliPath }))
      .mockReturnValueOnce(spawnResult({ status: 1 }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: './claude' }));

    expect(probeTeamCli('claude')).toEqual({ found: true, path: cliPath, error: 'version probe failed' });
    expect(probeTeamCli('claude')).toEqual({ found: false, error: "Resolved CLI binary 'claude' to relative path" });

    const lookup = windows ? ['where', ['$PATH:claude']] : ['which', ['claude']];
    expect(mockSpawnSync.mock.calls.map(([command, args]) => [command, args])).toEqual([
      lookup, [cliPath, ['--version']], lookup,
    ]);
  });

  it('rejects Grok before looking up its executable in strict security mode', () => {
    vi.stubEnv('OMC_SECURITY', 'strict');
    clearSecurityConfigCache();

    expect(probeTeamCli('grok')).toEqual({
      found: false,
      error: expect.stringContaining('blocked by security policy (disableExternalLLM)'),
    });
    expect(mockSpawnSync).not.toHaveBeenCalled();
  });

  it('resolves and enriches a POSIX CLI with the first absolute result', () => {
    restorePlatform = setProcessPlatform('linux');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: '/opt/tools/codex\n/usr/bin/codex\n' }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'codex 1.0.0\nsecond line\n' }));

    expect(probeCli('codex')).toEqual({
      found: true,
      path: '/opt/tools/codex',
      version: 'codex 1.0.0',
    });
    expect(mockSpawnSync).toHaveBeenNthCalledWith(1, 'which', ['codex'], {
      timeout: 5000,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    expect(mockSpawnSync).toHaveBeenNthCalledWith(2, '/opt/tools/codex', ['--version'], {
      timeout: 3000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
  });

  it('uses the modeled Win32 finder and path flavor independent of the host', () => {
    restorePlatform = setProcessPlatform('win32');
    mockSpawnSync
      .mockReturnValueOnce(
        spawnResult({
          status: 0,
          stdout: 'relative\\codex.cmd\r\nC:\\Tools\\codex.cmd\r\nC:\\Other\\codex.cmd\r\n',
        }),
      )
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'codex 2.0.0\r\n' }));

    expect(probeCli('codex')).toEqual({
      found: true,
      path: 'C:\\Tools\\codex.cmd',
      version: 'codex 2.0.0',
    });
    expect(mockSpawnSync).toHaveBeenNthCalledWith(1, 'where.exe', ['codex'], {
      timeout: 5000,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    expect(mockSpawnSync).toHaveBeenNthCalledWith(2, 'C:\\Tools\\codex.cmd', ['--version'], expect.objectContaining({ shell: false }));
  });

  it('takes the PATH match when where.exe output is not readable as UTF-8', () => {
    restorePlatform = setProcessPlatform('win32');
    mockFindWindowsCommand.mockReturnValueOnce('C:\\Narzędzia (test)\\codex.cmd');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'C:\\Narz\uFFFDdzia (test)\\codex.cmd\r\n' }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'codex 3.0.0\r\n' }));

    expect(probeCli('codex')).toEqual({
      found: true,
      path: 'C:\\Narzędzia (test)\\codex.cmd',
      version: 'codex 3.0.0',
    });
    expect(mockFindWindowsCommand).toHaveBeenCalledWith('codex');
    expect(mockSpawnSync).toHaveBeenNthCalledWith(2, 'C:\\Narzędzia (test)\\codex.cmd', ['--version'], expect.any(Object));
  });

  it('reports a missing CLI when where.exe output is not readable and the PATH search finds nothing', () => {
    restorePlatform = setProcessPlatform('win32');
    mockFindWindowsCommand.mockReturnValueOnce(null);
    mockSpawnSync.mockReturnValueOnce(spawnResult({ status: 0, stdout: 'C:\\Narz\uFFFDdzia\\codex.cmd\r\n' }));

    expect(probeCli('codex')).toEqual({ found: false, error: 'CLI resolver failed' });
    expect(mockSpawnSync).toHaveBeenCalledTimes(1);
  });

  it('drops a where.exe candidate that is not on disk and takes the PATH match', () => {
    restorePlatform = setProcessPlatform('win32');
    mockExistsSync.mockImplementation((path) => path === 'C:\\Narzędzia\\codex.cmd');
    mockFindWindowsCommand.mockReturnValueOnce('C:\\Narzędzia\\codex.cmd');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'C:\\Narzedzia\\codex.cmd\r\n' }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'codex 3.0.0\r\n' }));

    expect(probeCli('codex')).toEqual({
      found: true,
      path: 'C:\\Narzędzia\\codex.cmd',
      version: 'codex 3.0.0',
    });
    expect(mockFindWindowsCommand).toHaveBeenCalledWith('codex');
    expect(mockSpawnSync).toHaveBeenNthCalledWith(2, 'C:\\Narzędzia\\codex.cmd', ['--version'], expect.any(Object));
  });

  it('reports a missing CLI when the where.exe candidate is not on disk and the PATH search finds nothing', () => {
    restorePlatform = setProcessPlatform('win32');
    mockExistsSync.mockReturnValue(false);
    mockFindWindowsCommand.mockReturnValueOnce(null);
    mockSpawnSync.mockReturnValueOnce(spawnResult({ status: 0, stdout: 'C:\\Narzedzia\\codex.cmd\r\n' }));

    expect(probeCli('codex')).toEqual({ found: false, error: 'CLI resolver failed' });
    expect(mockSpawnSync).toHaveBeenCalledTimes(1);
  });

  it('keeps the where.exe candidate that is on disk and does not search PATH', () => {
    restorePlatform = setProcessPlatform('win32');
    mockExistsSync.mockImplementation((path) => path === 'C:\\Tools\\codex.cmd');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'C:\\Narzedzia\\codex.cmd\r\nC:\\Tools\\codex.cmd\r\n' }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'codex 3.1.0\r\n' }));

    expect(probeCli('codex')).toEqual({ found: true, path: 'C:\\Tools\\codex.cmd', version: 'codex 3.1.0' });
    expect(mockFindWindowsCommand).not.toHaveBeenCalled();
  });

  it('does not search PATH when where.exe output is readable', () => {
    restorePlatform = setProcessPlatform('win32');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'C:\\Tools\\codex.cmd\r\n' }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'codex 3.1.0\r\n' }));

    expect(probeCli('codex')).toMatchObject({ found: true, path: 'C:\\Tools\\codex.cmd' });
    expect(mockFindWindowsCommand).not.toHaveBeenCalled();
  });

  it('prefers the first where.exe candidate whose extension is in PATHEXT', () => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('PATHEXT', '.EXE;.CMD');
    mockSpawnSync
      .mockReturnValueOnce(
        spawnResult({
          status: 0,
          stdout: 'C:\\Tools\\codex\r\nC:\\Tools\\codex.CmD\r\nC:\\Tools\\codex.exe\r\n',
        }),
      )
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'codex 2.1.0\r\n' }));

    expect(probeCli('codex')).toMatchObject({ found: true, path: 'C:\\Tools\\codex.CmD' });
    expect(mockSpawnSync).toHaveBeenNthCalledWith(2, 'C:\\Tools\\codex.CmD', ['--version'], expect.any(Object));
  });

  it('keeps where.exe order among candidates with extensions in PATHEXT', () => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('PATHEXT', '.CMD;.EXE');
    mockSpawnSync
      .mockReturnValueOnce(
        spawnResult({ status: 0, stdout: 'C:\\First\\codex.exe\r\nC:\\Second\\codex.cmd\r\n' }),
      )
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'codex 2.2.0\r\n' }));

    expect(probeCli('codex')).toMatchObject({ found: true, path: 'C:\\First\\codex.exe' });
  });

  it('uses default PATHEXT extensions when PATHEXT is unset', () => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('PATHEXT', undefined);
    mockSpawnSync
      .mockReturnValueOnce(
        spawnResult({ status: 0, stdout: 'C:\\Tools\\codex\r\nC:\\Tools\\codex.cmd\r\n' }),
      )
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'codex 2.3.0\r\n' }));

    expect(probeCli('codex')).toMatchObject({ found: true, path: 'C:\\Tools\\codex.cmd' });
  });

  it('falls back to the first absolute where.exe candidate when PATHEXT has no match', () => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('PATHEXT', '.PS1');
    mockSpawnSync
      .mockReturnValueOnce(
        spawnResult({
          status: 0,
          stdout: 'C:\\Tools\\codex\r\nC:\\Tools\\codex.cmd\r\nC:\\Other\\codex.exe\r\n',
        }),
      )
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'codex 2.4.0\r\n' }));

    expect(probeCli('codex')).toMatchObject({ found: true, path: 'C:\\Tools\\codex' });
  });

  it('uses POSIX path semantics when the host is modeled as POSIX', () => {
    restorePlatform = setProcessPlatform('darwin');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'C:\\Tools\\codex.exe\n/opt/codex\n' }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'codex 3.0.0' }));

    expect(probeCli('codex')).toMatchObject({ found: true, path: '/opt/codex', version: 'codex 3.0.0' });
    expect(mockSpawnSync).toHaveBeenNthCalledWith(1, 'which', ['codex'], expect.objectContaining({ shell: false }));
  });

  it('uses Win32 path semantics when the host is modeled as Windows', () => {
    restorePlatform = setProcessPlatform('win32');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'relative\\codex.exe\r\nD:\\Tools\\codex.exe\r\n' }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'codex 4.0.0' }));

    expect(probeCli('codex')).toMatchObject({ found: true, path: 'D:\\Tools\\codex.exe', version: 'codex 4.0.0' });
  });

  it.each([
    ['finder timeout', spawnResult({ status: null, signal: 'SIGTERM', error: { code: 'ETIMEDOUT' } as NodeJS.ErrnoException })],
    ['finder start error', spawnResult({ status: null, signal: null, error: { code: 'ENOENT' } as NodeJS.ErrnoException })],
    ['finder nonzero', spawnResult({ status: 1 })],
    ['finder blank output', spawnResult({ status: 0, stdout: ' \r\n\n' })],
    ['finder only relative output', spawnResult({ status: 0, stdout: 'relative-tool\r\nother-tool\n' })],
  ])('returns a resolver error for %s without a version spawn', (_name, finderResult) => {
    restorePlatform = setProcessPlatform('linux');
    mockSpawnSync.mockReturnValueOnce(finderResult);

    expect(probeCli('codex')).toEqual({ found: false, error: 'CLI resolver failed' });
    expect(mockSpawnSync).toHaveBeenCalledTimes(1);
  });

  it.each(['', 'codex/evil', 'codex\\evil', 'codex name', 'codex\tname', 'codex\nname', 'codex"name', 'codex&name', 'café'])(
    'rejects unsafe bare binary name %j before spawning',
    (binary) => {
      expect(probeCli(binary)).toEqual({ found: false, error: 'invalid CLI name' });
      expect(mockSpawnSync).not.toHaveBeenCalled();
    },
  );

  it('maps direct status-zero output to the public and legacy results', () => {
    restorePlatform = setProcessPlatform('linux');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: '/usr/bin/codex\n' }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: '\n codex 5.0.0 \n' }));

    expect(probeCli('codex')).toEqual({ found: true, path: '/usr/bin/codex', version: 'codex 5.0.0' });
    expect(mockSpawnSync).toHaveBeenCalledTimes(2);

    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: '/usr/bin/codex\n' }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'codex 5.0.0\n' }));
    expect(detectCli('codex')).toEqual({ available: true, version: 'codex 5.0.0', path: '/usr/bin/codex' });
  });

  it('keeps a zero-exit blank version available to legacy callers', () => {
    restorePlatform = setProcessPlatform('linux');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: '/usr/bin/codex\n' }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: ' \r\n\n' }));

    expect(probeCli('codex')).toEqual({
      found: true,
      path: '/usr/bin/codex',
      error: 'version probe returned no output',
    });

    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: '/usr/bin/codex\n' }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: '  \n' }));
    expect(detectCli('codex')).toEqual({ available: true, version: '', path: '/usr/bin/codex' });
  });

  it('retains found but maps a failed direct version probe to legacy unavailable', () => {
    restorePlatform = setProcessPlatform('linux');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: '/usr/bin/codex\n' }))
      .mockReturnValueOnce(spawnResult({ status: 1, stdout: '', stderr: 'not supported' }));

    expect(probeCli('codex')).toEqual({ found: true, path: '/usr/bin/codex', error: 'version probe failed' });

    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: '/usr/bin/codex\n' }))
      .mockReturnValueOnce(spawnResult({ status: 1 }));
    expect(detectCli('codex')).toEqual({ available: false });
  });

  it.each(['ENOENT', 'UNKNOWN', 'EINVAL'])('uses the closed batch fallback for direct %s', (code) => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'C:\\Program Files\\Provider\\provider.cmd\r\n' }))
      .mockReturnValueOnce(spawnResult({ status: null, signal: null, error: { code } as NodeJS.ErrnoException }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'provider 6.0.0\r\n' }));

    expect(probeCli('provider')).toEqual({
      found: true,
      path: 'C:\\Program Files\\Provider\\provider.cmd',
      version: 'provider 6.0.0',
    });
    expect(mockSpawnSync).toHaveBeenNthCalledWith(
      3,
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', '""C:\\Program Files\\Provider\\provider.cmd" --version"'],
      {
        timeout: 3000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: true,
        env: process.env,
      },
    );
  });

  it('maps a blank batch wrapper result like any other zero-exit version result', () => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'C:\\Tools\\provider.cmd\r\n' }))
      .mockReturnValueOnce(spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: '\r\n' }));

    expect(probeCli('provider')).toEqual({
      found: true,
      path: 'C:\\Tools\\provider.cmd',
      error: 'version probe returned no output',
    });
  });

  it('degrades safely when COMSPEC is invalid and the default is unavailable', () => {
    restorePlatform = setProcessPlatform('win32');
    mockExistsSync.mockImplementation((path) => path === 'C:\\Tools\\provider.cmd');
    vi.stubEnv('ComSpec', 'relative\\not-cmd.exe');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\not-cmd.exe');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'C:\\Tools\\provider.cmd\r\n' }))
      .mockReturnValueOnce(spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException }));

    expect(probeCli('provider')).toEqual({
      found: true,
      path: 'C:\\Tools\\provider.cmd',
      error: 'version probe failed',
    });
    expect(mockSpawnSync).toHaveBeenCalledTimes(2);
  });

  it('rejects a relative Windows resolver candidate before any version or COMSPEC call', () => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    mockSpawnSync.mockReturnValueOnce(spawnResult({ status: 0, stdout: 'relative\\provider.cmd\r\n' }));

    expect(probeCli('provider')).toEqual({ found: false, error: 'CLI resolver failed' });
    expect(mockSpawnSync).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['non-batch path', 'C:\\Tools\\provider.exe', spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException })],
    ['percent path', 'C:\\Tools\\provider%inject.cmd', spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException })],
    ['exclamation path', 'C:\\Tools\\provider!inject.cmd', spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException })],
    ['quoted path', 'C:\\Tools\\provider"inject.cmd', spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException })],
    ['NUL path', `C:\\Tools\\provider${String.fromCharCode(0)}inject.cmd`, spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException })],
    ['completed zero-exit path', 'C:\\Tools\\provider.cmd', spawnResult({ status: 0, signal: null, stdout: '' })],
    ['completed nonzero path', 'C:\\Tools\\provider.cmd', spawnResult({ status: 1, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException })],
    ['signaled path', 'C:\\Tools\\provider.cmd', spawnResult({ status: null, signal: 'SIGTERM', error: { code: 'EINVAL' } as NodeJS.ErrnoException })],
    ['timed-out path', 'C:\\Tools\\provider.cmd', spawnResult({ status: null, signal: 'SIGTERM', error: { code: 'ETIMEDOUT' } as NodeJS.ErrnoException })],
    ['missing direct error', 'C:\\Tools\\provider.cmd', spawnResult({ status: null, signal: null })],
    ['unadmitted direct error', 'C:\\Tools\\provider.cmd', spawnResult({ status: null, signal: null, error: { code: 'EACCES' } as NodeJS.ErrnoException })],
  ])('never invokes COMSPEC for %s', (_name, resolvedPath, directResult) => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: `${resolvedPath}\r\n` }))
      .mockReturnValueOnce(directResult);

    const result = probeCli('provider');
    expect(result.found).toBe(true);
    expect(result.path).toBe(resolvedPath);
    expect(result.version).toBeUndefined();
    expect(mockSpawnSync).toHaveBeenCalledTimes(2);
    expect(mockSpawnSync.mock.calls.every((call) => (call[2] as { shell?: boolean } | undefined)?.shell !== true)).toBe(true);
  });

  it('rejects an unsafe batch path with the fixed degradation error', () => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'C:\\Tools\\provider%PATH%.cmd\r\n' }))
      .mockReturnValueOnce(spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException }));

    expect(probeCli('provider')).toEqual({
      found: true,
      path: 'C:\\Tools\\provider%PATH%.cmd',
      error: 'version probe skipped: batch path is not literal-safe',
    });
    expect(mockSpawnSync).toHaveBeenCalledTimes(2);
  });

  it('keeps cmd.exe metacharacters of a batch path inside its quotes', () => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    const resolvedPath = 'C:\\Tools\\provider&calc ^(x)|y<z>w.cmd';
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: `${resolvedPath}\r\n` }))
      .mockReturnValueOnce(spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'provider 7.0.0\r\n' }));

    expect(probeCli('provider')).toEqual({ found: true, path: resolvedPath, version: 'provider 7.0.0' });
    expect(mockSpawnSync).toHaveBeenNthCalledWith(
      3,
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', '""C:\\Tools\\provider&calc ^(x)|y<z>w.cmd" --version"'],
      expect.objectContaining({ shell: false, windowsVerbatimArguments: true }),
    );
  });

  it('starts a batch file whose path has a non-ASCII letter and parentheses', () => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    const resolvedPath = 'C:\\Tools\\Zażółć (x)\\provider.cmd';
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: `${resolvedPath}\r\n` }))
      .mockReturnValueOnce(spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'provider 8.0.0\r\n' }));

    expect(probeCli('provider')).toEqual({ found: true, path: resolvedPath, version: 'provider 8.0.0' });
    expect(mockSpawnSync).toHaveBeenNthCalledWith(
      3,
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', '""C:\\Tools\\Zażółć (x)\\provider.cmd" --version"'],
      expect.objectContaining({ windowsVerbatimArguments: true }),
    );
  });

  it.each([
    ['Polish letters', 'C:\\Users\\Michał\\npm\\provider.cmd'],
    ['Polish letters with z-dot', 'C:\\Users\\Żółw\\npm\\provider.cmd'],
    ['CJK directory', 'C:\\工具\\provider.cmd'],
    ['combining mark', 'C:\\Tools\\cafe\u0301\\provider.cmd'],
    ['parenthesized x86 directory', 'C:\\Program Files (x86)\\Provider\\provider.cmd'],
    ['Polish letters in a parenthesized x86 directory', 'C:\\Program Files (x86)\\Żółw\\Michał\\provider.cmd'],
    ['open parenthesis', 'C:\\Tools\\pro(vider.cmd'],
    ['close parenthesis', 'C:\\Tools\\pro)vider.cmd'],
    ['apostrophe', "C:\\Users\\O'Brien\\npm\\provider.cmd"],
    ['at sign', 'C:\\Tools\\pro@vider.cmd'],
    ['plus', 'C:\\Tools\\pro+vider.cmd'],
    ['comma', 'C:\\Tools\\pro,vider.cmd'],
    ['equals', 'C:\\Tools\\pro=vider.cmd'],
    ['dollar', 'C:\\Tools\\pro$vider.cmd'],
    ['tilde', 'C:\\RUNNER~1\\pro~vider.cmd'],
    ['UNC share', '\\\\server\\share\\provider.cmd'],
  ])('starts a batch path containing %s through COMSPEC inside double quotes', (_name, resolvedPath) => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: `${resolvedPath}\r\n` }))
      .mockReturnValueOnce(spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'provider 7.0.0\r\n' }));

    expect(probeCli('provider')).toEqual({ found: true, path: resolvedPath, version: 'provider 7.0.0' });
    expect(mockSpawnSync).toHaveBeenNthCalledWith(
      3,
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', `""${resolvedPath}" --version"`],
      expect.objectContaining({ windowsVerbatimArguments: true }),
    );
  });

  it.each([
    ['percent', 'C:\\Tools\\pro%vider.cmd'],
    ['exclamation', 'C:\\Tools\\pro!vider.cmd'],
    ['double quote', 'C:\\Tools\\pro"vider.cmd'],
    ['line feed', 'C:\\Tools\\pro\nvider.cmd'],
    ['carriage return', 'C:\\Tools\\pro\rvider.cmd'],
    ['NUL', `C:\\Tools\\pro${String.fromCharCode(0)}vider.cmd`],
  ])('never starts a batch path containing %s through COMSPEC', (_name, resolvedPath) => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    const directResult = spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException });
    mockSpawnSync.mockReturnValueOnce(directResult);

    expect(runResolvedCli(resolvedPath, ['auth'], 5000)).toBe(directResult);
    expect(mockSpawnSync).toHaveBeenCalledTimes(1);
  });

  it('runs a batch file with a non-ASCII letter and parentheses through COMSPEC with literal arguments', () => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'ok\r\n' }));

    expect(runResolvedCli('C:\\Tools\\Zażółć (x)\\provider.cmd', ['auth', 'status'], 5000)).toMatchObject({ status: 0, stdout: 'ok\r\n' });
    expect(mockSpawnSync).toHaveBeenNthCalledWith(
      2,
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', '""C:\\Tools\\Zażółć (x)\\provider.cmd" auth status"'],
      expect.objectContaining({ timeout: 5000, windowsVerbatimArguments: true }),
    );
  });

  it('passes the version argument bare, so a batch wrapper comparing %1 with --version matches it', () => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'C:\\Tools\\provider.cmd\r\n' }))
      .mockReturnValueOnce(spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'provider 7.0.0\r\n' }));

    expect(probeCli('provider')).toMatchObject({ found: true, version: 'provider 7.0.0' });
    expect(mockSpawnSync).toHaveBeenNthCalledWith(
      3,
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', '""C:\\Tools\\provider.cmd" --version"'],
      expect.objectContaining({ windowsVerbatimArguments: true }),
    );
  });

  it('passes the login arguments bare through COMSPEC, and keeps the program path quoted', () => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    mockSpawnSync
      .mockReturnValueOnce(spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException }))
      .mockReturnValueOnce(spawnResult({ status: 0, stdout: 'ok\r\n' }));

    expect(runResolvedCli('C:\\Tools\\provider.cmd', ['auth', 'status'], 5000)).toMatchObject({ status: 0, stdout: 'ok\r\n' });
    expect(mockSpawnSync).toHaveBeenNthCalledWith(
      2,
      'C:\\Windows\\System32\\cmd.exe',
      ['/d', '/s', '/c', '""C:\\Tools\\provider.cmd" auth status"'],
      expect.objectContaining({ timeout: 5000, windowsVerbatimArguments: true }),
    );
  });

  it.each([
    ['ampersand', 'auth&calc'],
    ['percent', 'auth%PATH%'],
    ['space', 'auth status'],
    ['double quote', 'auth"x'],
    ['bang', 'auth!x'],
    ['pipe', 'auth|calc'],
    ['caret', 'auth^x'],
    ['parenthesis', 'auth(x)'],
    ['redirect', 'auth>out'],
  ])('never puts an argument with a %s on the COMSPEC line', (_name, arg) => {
    restorePlatform = setProcessPlatform('win32');
    vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
    const directResult = spawnResult({ status: null, signal: null, error: { code: 'EINVAL' } as NodeJS.ErrnoException });
    mockSpawnSync.mockReturnValueOnce(directResult);

    expect(runResolvedCli('C:\\Tools\\provider.cmd', [arg], 5000)).toBe(directResult);
    expect(mockSpawnSync).toHaveBeenCalledTimes(1);
  });

  it('preserves the legacy detectAllClis keys', () => {
    mockSpawnSync.mockReturnValue(spawnResult({ status: 1 }));

    expect(Object.keys(detectAllClis())).toEqual([
      'claude', 'codex', 'gemini', 'cursor', 'grok', 'antigravity', 'opencode', 'blackbox', 'openhands',
    ]);
    expect(mockSpawnSync).toHaveBeenNthCalledWith(1, 'which', ['claude'], expect.objectContaining({ shell: false }));
    expect(mockSpawnSync).toHaveBeenNthCalledWith(6, 'which', ['agy'], expect.objectContaining({ shell: false }));
  });
});
