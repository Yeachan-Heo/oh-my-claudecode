/**
 * Adapter start command on Windows: cmd.exe splits unquoted command and argument values at spaces (issue #6093).
 * A .cmd/.bat shim (including a bare command such as npx) resolves to COMSPEC with every value quoted for cmd.exe;
 * any other adapter is spawned directly, with no shell. Values already carrying the workaround quotes are normalized first.
 */
import { describe, expect, it } from 'vitest';
import { AcpConnection, resolveAdapterInvocation } from '../client.js';
import { probeAdapter } from '../doctor.js';

const COMSPEC = 'C:\\Windows\\System32\\cmd.exe';
const ENV = { COMSPEC };
const CMD_PREFIX = ['/d', '/v:off', '/s', '/c'];

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return run();
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
}

describe('resolveAdapterInvocation', () => {
  it('leaves the command and args unchanged off Windows', () => {
    expect(resolveAdapterInvocation('C:\\some folder\\tool.exe', ['C:\\some folder\\adapter.mjs'], 'linux', ENV)).toEqual({
      command: 'C:\\some folder\\tool.exe',
      args: ['C:\\some folder\\adapter.mjs'],
    });
  });

  it('starts a Windows executable with spaces in its path and argument directly, with no shell', () => {
    expect(
      resolveAdapterInvocation(
        'C:\\repro\\some folder\\tool.exe',
        ['C:\\repro\\some folder\\adapter.mjs'],
        'win32',
        ENV,
      ),
    ).toEqual({
      command: 'C:\\repro\\some folder\\tool.exe',
      args: ['C:\\repro\\some folder\\adapter.mjs'],
    });
  });

  it('quotes a .cmd command and argument that hold spaces for cmd.exe on Windows', () => {
    expect(
      resolveAdapterInvocation(
        'C:\\repro\\some folder\\tool.cmd',
        ['C:\\repro\\some folder\\adapter.mjs'],
        'win32',
        ENV,
      ),
    ).toEqual({
      command: COMSPEC,
      args: [...CMD_PREFIX, '""C:\\repro\\some folder\\tool.cmd" "C:\\repro\\some folder\\adapter.mjs""'],
      windowsVerbatimArguments: true,
    });
  });

  it('runs a bare command such as npx through cmd.exe so its .cmd shim resolves', () => {
    expect(resolveAdapterInvocation('npx', ['-y', '@agentclientprotocol/claude-agent-acp'], 'win32', ENV)).toEqual({
      command: COMSPEC,
      args: [...CMD_PREFIX, '"npx -y @agentclientprotocol/claude-agent-acp"'],
      windowsVerbatimArguments: true,
    });
  });

  it('finds a bare command through PATH and PATHEXT and runs its .cmd shim through cmd.exe', () => {
    const env = { PATH: 'C:\\Program Files\\nodejs', PATHEXT: '.com;.exe;.bat;.cmd', COMSPEC };
    const exists = (file: string) => file === 'C:\\Program Files\\nodejs\\npx.cmd';
    expect(resolveAdapterInvocation('npx', ['-y'], 'win32', env, exists)).toEqual({
      command: COMSPEC,
      args: [...CMD_PREFIX, '""C:\\Program Files\\nodejs\\npx.cmd" -y"'],
      windowsVerbatimArguments: true,
    });
  });

  it('resolves a relative adapter path against the session cwd before probing PATHEXT', () => {
    const seen: string[] = [];
    const exists = (file: string) => {
      seen.push(file);
      return file === 'C:\\session\\adapter.cmd';
    };
    const env = { COMSPEC, PATHEXT: '.com;.exe;.bat;.cmd' };
    expect(resolveAdapterInvocation('.\\adapter', ['--stdio'], 'win32', env, exists, 'C:\\session')).toEqual({
      command: COMSPEC,
      args: [...CMD_PREFIX, '"C:\\session\\adapter.cmd --stdio"'],
      windowsVerbatimArguments: true,
    });
    expect(seen).toContain('C:\\session\\adapter.cmd');
  });

  it('starts a resolved .exe directly rather than through cmd.exe', () => {
    const env = { PATH: 'C:\\bin', PATHEXT: '.exe;.cmd', COMSPEC };
    const exists = (file: string) => file === 'C:\\bin\\tool.exe' || file === 'C:\\bin\\tool.cmd';
    expect(resolveAdapterInvocation('tool', ['a b'], 'win32', env, exists)).toEqual({
      command: 'C:\\bin\\tool.exe',
      args: ['a b'],
    });
  });

  it('accepts the quoted workaround without doubling the quotes', () => {
    const unquoted = resolveAdapterInvocation(
      'C:\\repro\\some folder\\tool.exe',
      ['C:\\repro\\some folder\\adapter.mjs'],
      'win32',
      ENV,
    );
    const workaround = resolveAdapterInvocation(
      '"C:\\repro\\some folder\\tool.exe"',
      ['"C:\\repro\\some folder\\adapter.mjs"'],
      'win32',
      ENV,
    );
    expect(workaround).toEqual(unquoted);

    expect(
      resolveAdapterInvocation(
        '"C:\\repro\\some folder\\tool.cmd"',
        ['"C:\\repro\\some folder\\adapter.mjs"'],
        'win32',
        ENV,
      ),
    ).toEqual({
      command: COMSPEC,
      args: [...CMD_PREFIX, '""C:\\repro\\some folder\\tool.cmd" "C:\\repro\\some folder\\adapter.mjs""'],
      windowsVerbatimArguments: true,
    });
  });

  it('doubles a trailing backslash before the closing quote of a quoted cmd.exe argument', () => {
    expect(
      resolveAdapterInvocation('C:\\tools\\fake.cmd', ['dir with space\\', 'next'], 'win32', ENV).args[4],
    ).toBe('"C:\\tools\\fake.cmd "dir with space\\\\" next"');
  });

  it('refuses characters cmd.exe would read in a value that passes through it', () => {
    for (const bad of ['a\nb', 'a\rb', 'a\0b', '100%', '%PATH%', 'a!b', 'a"b']) {
      expect(() => resolveAdapterInvocation('C:\\tools\\fake.cmd', [bad], 'win32', ENV)).toThrow();
    }
  });

  it('does not route a direct .exe adapter value through cmd.exe parsing', () => {
    expect(
      resolveAdapterInvocation('C:\\Program Files\\tool.exe', ['a b', '100%', '!PATH!', 'a"b'], 'win32', ENV),
    ).toEqual({
      command: 'C:\\Program Files\\tool.exe',
      args: ['a b', '100%', '!PATH!', 'a"b'],
    });
  });

  it('falls back to cmd.exe when COMSPEC is not set', () => {
    expect(resolveAdapterInvocation('C:\\tools\\tool.cmd', [], 'win32', {})).toMatchObject({ command: 'cmd.exe' });
  });
});

describe('adapter quoting errors inside existing error handling', () => {
  it('reports a cmd.exe quoting failure from probeAdapter as failed: instead of rejecting', async () => {
    await expect(
      withPlatform('win32', () =>
        probeAdapter({ command: 'C:\\tools\\fake.cmd', args: ['bad\narg'], envAllow: [], origin: 'user' }),
      ),
    ).resolves.toMatch(/^failed: .*cannot pass through cmd\.exe/);
  });

  it('reports a cmd.exe quoting failure from AcpConnection.open as ACP_ADAPTER_FAILED', async () => {
    await expect(
      withPlatform('win32', () =>
        AcpConnection.open({
          spec: { command: 'C:\\tools\\fake.cmd', args: ['bad\narg'], envAllow: [], origin: 'user' },
          cwd: process.cwd(),
          onUpdate: () => undefined,
          permission: { policy: 'deny', nonInteractiveDeny: true, interactive: false },
        }),
      ),
    ).rejects.toMatchObject({ code: 'ACP_ADAPTER_FAILED' });
  });
});
