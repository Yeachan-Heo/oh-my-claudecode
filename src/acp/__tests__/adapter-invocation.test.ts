/**
 * Adapter start command on Windows: cmd.exe splits unquoted command and argument values at spaces (issue #6093).
 * The invocation resolves to COMSPEC with every value quoted for cmd, and values that already carry the workaround
 * quotes are normalized first so they keep working.
 */
import { describe, expect, it } from 'vitest';
import { resolveAdapterInvocation } from '../client.js';

const COMSPEC = 'C:\\Windows\\System32\\cmd.exe';
const ENV = { COMSPEC };

describe('resolveAdapterInvocation', () => {
  it('leaves the command and args unchanged off Windows', () => {
    expect(resolveAdapterInvocation('C:\\some folder\\tool.exe', ['C:\\some folder\\adapter.mjs'], 'linux', ENV)).toEqual({
      command: 'C:\\some folder\\tool.exe',
      args: ['C:\\some folder\\adapter.mjs'],
    });
  });

  it('quotes a command and argument that hold spaces for cmd.exe on Windows', () => {
    expect(
      resolveAdapterInvocation(
        'C:\\repro\\some folder\\tool.exe',
        ['C:\\repro\\some folder\\adapter.mjs'],
        'win32',
        ENV,
      ),
    ).toEqual({
      command: COMSPEC,
      args: ['/d', '/s', '/c', '""C:\\repro\\some folder\\tool.exe" "C:\\repro\\some folder\\adapter.mjs""'],
      windowsVerbatimArguments: true,
    });
  });

  it('runs a bare command such as npx through cmd.exe so its .cmd shim resolves', () => {
    expect(resolveAdapterInvocation('npx', ['-y', '@agentclientprotocol/claude-agent-acp'], 'win32', ENV)).toEqual({
      command: COMSPEC,
      args: ['/d', '/s', '/c', '"npx -y @agentclientprotocol/claude-agent-acp"'],
      windowsVerbatimArguments: true,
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
  });

  it('falls back to cmd.exe when COMSPEC is not set', () => {
    expect(resolveAdapterInvocation('tool.exe', [], 'win32', {})).toMatchObject({ command: 'cmd.exe' });
  });
});
