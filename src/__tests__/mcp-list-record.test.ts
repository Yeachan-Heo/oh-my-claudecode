import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mcpFingerprint, recordMcpList, type McpServerEntry } from '../../scripts/lib/mcp-list-record.mjs';

const ENV_NAMES = ['OMC_HOME', 'OMC_MCP_LIST_RECORD'] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 31, 4, 0, 0);
const CWD = '/work/app';
const PANE = '%3';
const SOCKET = '/tmp/tmux-0/default';

let home: string;
let listDir: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of ENV_NAMES) saved[name] = process.env[name];
  home = mkdtempSync(join(tmpdir(), 'omc-mcp-list-'));
  listDir = join(home, 'state', 'mcp-lists');
  process.env.OMC_HOME = home;
  process.env.OMC_MCP_LIST_RECORD = '1';
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(home, { recursive: true, force: true });
});

function servers(token = 'token-one', args = ['-y', 'linear-mcp']): Record<string, McpServerEntry> {
  return {
    linear: { source: 'user', config: { type: 'stdio', command: 'npx', args, env: { TOKEN: token } } },
    github: {
      source: 'project',
      config: {
        type: 'http',
        url: 'https://user-secret:pw-secret@api.example.com/mcp?key=query-secret#frag-secret',
        headers: { Authorization: 'Bearer header-secret' },
      },
    },
  };
}

function recordFile(sessionId: string): string {
  return join(listDir, `${sessionId}.json`);
}

function readRecord(sessionId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(recordFile(sessionId), 'utf8')) as Record<string, unknown>;
}

function startup(sessionId: string, overrides: Partial<Parameters<typeof recordMcpList>[0]> = {}): boolean {
  return recordMcpList({
    sessionId,
    source: 'startup',
    cwd: CWD,
    tmuxPane: PANE,
    tmuxSocket: SOCKET,
    configDir: null,
    servers: servers(),
    disabled: ['github'],
    now: NOW,
    ...overrides,
  });
}

describe('mcpFingerprint', () => {
  it('returns only a hash and a source for each server', () => {
    expect(mcpFingerprint(servers())).toEqual({
      github: { hash: expect.stringMatching(/^[0-9a-f]{16}$/), source: 'project' },
      linear: { hash: expect.stringMatching(/^[0-9a-f]{16}$/), source: 'user' },
    });
  });

  it('does not change when an env value changes', () => {
    expect(mcpFingerprint(servers('token-one')).linear.hash).toBe(mcpFingerprint(servers('token-two')).linear.hash);
  });

  it('changes when an env name changes', () => {
    const renamed = servers();
    renamed.linear = { source: 'user', config: { type: 'stdio', command: 'npx', args: ['-y', 'linear-mcp'], env: { OTHER: 'x' } } };
    expect(mcpFingerprint(renamed).linear.hash).not.toBe(mcpFingerprint(servers()).linear.hash);
  });

  it('changes when an argument changes', () => {
    expect(mcpFingerprint(servers('token-one', ['-y', 'linear-mcp@2'])).linear.hash).not.toBe(
      mcpFingerprint(servers()).linear.hash,
    );
  });

  it('ignores the credentials, query and fragment of a URL but not its path', () => {
    const withUrl = (url: string): Record<string, McpServerEntry> => ({
      remote: { source: 'local', config: { type: 'http', url } },
    });
    const base = mcpFingerprint(withUrl('https://api.example.com/mcp')).remote.hash;
    expect(mcpFingerprint(withUrl('https://a:b@api.example.com/mcp?key=1#x')).remote.hash).toBe(base);
    expect(mcpFingerprint(withUrl('https://api.example.com/other')).remote.hash).not.toBe(base);
  });

  it('throws on a server with an unknown source', () => {
    const bad = { linear: { source: 'elsewhere', config: {} } } as unknown as Record<string, McpServerEntry>;
    expect(() => mcpFingerprint(bad)).toThrow(TypeError);
  });
});

describe('recordMcpList', () => {
  it('writes nothing unless OMC_MCP_LIST_RECORD is 1', () => {
    delete process.env.OMC_MCP_LIST_RECORD;
    expect(startup('s-1')).toBe(false);
    expect(existsSync(listDir)).toBe(false);
  });

  it.each(['startup', 'resume'] as const)('writes the record of a %s without any server value', (source) => {
    expect(startup('s-1', { source })).toBe(true);
    const file = readFileSync(recordFile('s-1'), 'utf8');
    for (const secret of ['token-one', 'user-secret', 'pw-secret', 'query-secret', 'frag-secret', 'header-secret']) {
      expect(file).not.toContain(secret);
    }
    expect(readRecord('s-1')).toEqual({
      schema: 1,
      session_id: 's-1',
      cwd: CWD,
      recorded_at: '2026-12-31T04:00:00.000Z',
      source,
      tmux_pane: PANE,
      tmux_socket: SOCKET,
      config_dir: null,
      servers: mcpFingerprint(servers()),
      disabled: ['github'],
    });
  });

  it.skipIf(process.platform === 'win32')('writes the file with mode 0600', () => {
    startup('s-1');
    expect(statSync(recordFile('s-1')).mode & 0o777).toBe(0o600);
  });

  it('keeps an existing record unchanged on compact', () => {
    startup('s-1');
    const before = readFileSync(recordFile('s-1'), 'utf8');
    expect(recordMcpList({ sessionId: 's-1', source: 'compact', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, servers: servers('x', ['other']), now: NOW + DAY_MS })).toBe(false);
    expect(readFileSync(recordFile('s-1'), 'utf8')).toBe(before);
  });

  it('writes nothing on compact when there is no record', () => {
    expect(recordMcpList({ sessionId: 's-1', source: 'compact', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, now: NOW })).toBe(false);
    expect(existsSync(recordFile('s-1'))).toBe(false);
  });

  it('a clear copies servers, disabled and recorded_at from the newest record on the same pane, socket and cwd', () => {
    startup('s-1', { now: NOW });
    startup('s-2', { now: NOW + 60 * 60 * 1000, servers: servers('t', ['newer']), disabled: ['linear'] });
    startup('other-pane', { tmuxPane: '%9', now: NOW + 2 * 60 * 60 * 1000 });
    expect(
      recordMcpList({ sessionId: 's-3', source: 'clear', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, servers: {}, disabled: [], now: NOW + 3 * 60 * 60 * 1000 }),
    ).toBe(true);
    expect(readRecord('s-3')).toMatchObject({
      source: 'clear',
      recorded_at: '2026-12-31T05:00:00.000Z',
      servers: mcpFingerprint(servers('t', ['newer'])),
      disabled: ['linear'],
    });
  });

  it('a clear keeps its record although the copied record time is older than 30 days', () => {
    startup('s-1', { now: NOW - 40 * DAY_MS });
    expect(
      recordMcpList({ sessionId: 's-2', source: 'clear', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, now: NOW }),
    ).toBe(true);
    expect(existsSync(recordFile('s-2'))).toBe(true);
  });

  it('a clear writes nothing without a record on the same pane, socket and cwd, or without a tmux pane', () => {
    startup('s-1');
    const clear = (overrides: Partial<Parameters<typeof recordMcpList>[0]>) =>
      recordMcpList({ sessionId: 's-2', source: 'clear', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, now: NOW, ...overrides });
    expect(clear({ tmuxPane: '%9' })).toBe(false);
    expect(clear({ tmuxSocket: '/tmp/other' })).toBe(false);
    expect(clear({ cwd: '/work/other' })).toBe(false);
    expect(clear({ tmuxPane: null })).toBe(false);
    expect(existsSync(recordFile('s-2'))).toBe(false);
  });

  it('writes nothing for a malformed session id', () => {
    expect(startup('../escape')).toBe(false);
    expect(existsSync(join(home, 'state', 'escape.json'))).toBe(false);
    expect(existsSync(listDir)).toBe(false);
  });

  it('throws on an unknown source', () => {
    expect(() => recordMcpList({ sessionId: 's-1', source: 'bogus' as never, cwd: CWD, now: NOW })).toThrow(TypeError);
  });

  it('removes at most 100 records older than 30 days per call and keeps the newer ones', () => {
    mkdirSync(listDir, { recursive: true });
    for (let i = 0; i < 105; i += 1) {
      writeFileSync(join(listDir, `old-${i}.json`), JSON.stringify({ schema: 1, recorded_at: new Date(NOW - 31 * DAY_MS).toISOString() }));
    }
    writeFileSync(join(listDir, 'fresh.json'), JSON.stringify({ schema: 1, recorded_at: new Date(NOW - DAY_MS).toISOString() }));

    expect(startup('s-1')).toBe(true);

    const remaining = readdirSync(listDir).sort();
    expect(remaining).toHaveLength(7);
    expect(remaining).toContain('fresh.json');
    expect(remaining).toContain('s-1.json');
  });
});
