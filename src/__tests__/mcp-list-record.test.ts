import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configuredServers, type ConfiguredServer, type ServerEntry } from '../../scripts/lib/mcp-config.mjs';
import { mcpFingerprint, recordMcpList } from '../../scripts/lib/mcp-list-record.mjs';
// @ts-expect-error Local helper module is JavaScript, loaded directly by the tests.
import { processStartIdentity } from '../../scripts/lib/state-lock.mjs';

type RecordOptions = Parameters<typeof recordMcpList>[0];
type RecordedServers = Record<string, { hash: string; source: string }>;

const ENV_NAMES = [
  'NODE_ENV',
  'OMC_HOME',
  'OMC_MCP_LIST_RECORD',
  'OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID',
  'MCP_LIST_RECORD_TEST_NAME',
  'MCP_LIST_RECORD_TEST_OTHER',
] as const;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.UTC(2026, 11, 31, 4, 0, 0);
const CWD = '/work/app';
const PANE = '%3';
const SOCKET = '/tmp/tmux-0/default';
// The test process is the host process: its start identity is read, so a record written here matches it. A pid that is not alive
// has no start identity, and no record of it is ever taken for the same process.
const HOST = process.pid;
const HOST_START = processStartIdentity(process.pid);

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

function configured(name: string, source: ConfiguredServer['source'], entry: ServerEntry, disabled = false): ConfiguredServer {
  return { name, entry, source, disabled };
}

// The Map configuredServers returns: github is turned off, linear is turned off when linearOff is set.
function servers(token = 'token-one', args = ['-y', 'linear-mcp'], linearOff = false): Map<string, ConfiguredServer> {
  return new Map<string, ConfiguredServer>([
    ['linear', configured('linear', 'user', { type: 'stdio', command: 'npx', args, env: { TOKEN: token } }, linearOff)],
    [
      'github',
      configured(
        'github',
        'project',
        {
          type: 'http',
          url: 'https://user-secret:pw-secret@api.example.com/mcp?key=query-secret#frag-secret',
          headers: { Authorization: 'Bearer header-secret' },
        },
        true,
      ),
    ],
  ]);
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function recordFile(sessionId: string): string {
  return join(listDir, `${sessionId}.json`);
}

function readRecord(sessionId: string): Record<string, unknown> {
  return JSON.parse(readFileSync(recordFile(sessionId), 'utf8')) as Record<string, unknown>;
}

function recordedServers(sessionId: string): RecordedServers {
  return readRecord(sessionId).servers as RecordedServers;
}

// The file time is the age used by the cleanup. Tests set it to the simulated write time, not the real clock.
function setFileTime(sessionId: string, ms: number): void {
  const time = new Date(ms);
  utimesSync(recordFile(sessionId), time, time);
}

function startup(sessionId: string, overrides: Partial<RecordOptions> = {}): boolean {
  const now = overrides.now ?? NOW;
  const written = recordMcpList({
    sessionId,
    source: 'startup',
    cwd: CWD,
    tmuxPane: PANE,
    tmuxSocket: SOCKET,
    hostPid: HOST,
    configDir: null,
    servers: () => servers(),
    now,
    ...overrides,
  });
  if (written) setFileTime(sessionId, now);
  return written;
}

function clear(sessionId: string, overrides: Partial<RecordOptions> = {}): boolean {
  const now = overrides.now ?? NOW;
  const written = recordMcpList({
    sessionId,
    source: 'clear',
    cwd: CWD,
    tmuxPane: PANE,
    tmuxSocket: SOCKET,
    hostPid: HOST,
    now,
    ...overrides,
  });
  if (written) setFileTime(sessionId, now);
  return written;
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
    renamed.set('linear', configured('linear', 'user', { type: 'stdio', command: 'npx', args: ['-y', 'linear-mcp'], env: { OTHER: 'x' } }));
    expect(mcpFingerprint(renamed).linear.hash).not.toBe(mcpFingerprint(servers()).linear.hash);
  });

  it('changes when an argument changes', () => {
    expect(mcpFingerprint(servers('token-one', ['-y', 'linear-mcp@2'])).linear.hash).not.toBe(
      mcpFingerprint(servers()).linear.hash,
    );
  });

  it('ignores the credentials, query and fragment of a URL but not its path', () => {
    const withUrl = (url: string): Map<string, ConfiguredServer> =>
      new Map<string, ConfiguredServer>([['remote', configured('remote', 'local', { type: 'http', url })]]);
    const base = mcpFingerprint(withUrl('https://api.example.com/mcp')).remote.hash;
    expect(mcpFingerprint(withUrl('https://a:b@api.example.com/mcp?key=1#x')).remote.hash).toBe(base);
    expect(mcpFingerprint(withUrl('https://api.example.com/other')).remote.hash).not.toBe(base);
  });

  it('hashes a URL that does not parse yet as text, without its query, fragment or userinfo', () => {
    const hashOf = (url: string): string =>
      mcpFingerprint(new Map<string, ConfiguredServer>([['remote', configured('remote', 'local', { type: 'http', url })]])).remote.hash;
    const base = hashOf('${A}/mcp');
    expect(hashOf('${A}/mcp?key=1#x')).toBe(base);
    expect(hashOf('${A}//user:pw@host/mcp')).toBe(hashOf('${A}//other@host/mcp'));
    expect(hashOf('${A:-https://u:p@x.example}/mcp')).toBe(hashOf('${A:-https://v:q@x.example}/mcp'));
    expect(hashOf('${B}/mcp')).not.toBe(base);
    expect(hashOf('${A}/v2')).not.toBe(base);
  });

  it('throws on a value that is not the Map configuredServers returns', () => {
    expect(() => mcpFingerprint({} as unknown as Map<string, ConfiguredServer>)).toThrow(TypeError);
  });

  it('throws on a server without an object entry', () => {
    const bad = new Map<string, ConfiguredServer>([['linear', { name: 'linear', source: 'user', disabled: false } as unknown as ConfiguredServer]]);
    expect(() => mcpFingerprint(bad)).toThrow(TypeError);
  });

  it('throws on a server with an unknown source', () => {
    const bad = new Map<string, ConfiguredServer>([
      ['linear', { ...configured('linear', 'user', { command: 'npx' }), source: 'elsewhere' } as unknown as ConfiguredServer],
    ]);
    expect(() => mcpFingerprint(bad)).toThrow(TypeError);
  });
});

describe('recordMcpList', () => {
  it('writes nothing unless OMC_MCP_LIST_RECORD is 1', () => {
    delete process.env.OMC_MCP_LIST_RECORD;
    expect(startup('s-1')).toBe(false);
    expect(existsSync(listDir)).toBe(false);
  });

  it.each(['startup', 'resume', 'fork'] as const)('writes the record of a %s without any server value', (source) => {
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
      host_pid: HOST,
      host_start: HOST_START,
      config_dir: null,
      servers: mcpFingerprint(servers()),
      disabled: ['github'],
      env_names: expect.arrayContaining(['OMC_HOME', 'OMC_MCP_LIST_RECORD']),
    });
  });

  it('records the names of the environment variables and never their values, sorted', () => {
    process.env.MCP_LIST_RECORD_TEST_NAME = 'env-value-must-not-be-recorded';
    expect(startup('s-1')).toBe(true);
    expect(readFileSync(recordFile('s-1'), 'utf8')).not.toContain('env-value-must-not-be-recorded');
    const names = readRecord('s-1').env_names as string[];
    expect(names).toContain('MCP_LIST_RECORD_TEST_NAME');
    expect(names).toEqual([...names].sort());
  });

  it('a resume and a clear record the variables of the current process, and keep the servers of the record they continue', () => {
    process.env.MCP_LIST_RECORD_TEST_NAME = 'first';
    startup('s-1', { now: NOW });
    delete process.env.MCP_LIST_RECORD_TEST_NAME;
    process.env.MCP_LIST_RECORD_TEST_OTHER = 'second';

    expect(
      recordMcpList({ sessionId: 's-2', source: 'resume', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST, servers: () => servers('t', ['t'], true), now: NOW + HOUR_MS }),
    ).toBe(true);
    const resumed = readRecord('s-2');
    expect(resumed).toMatchObject({ recorded_at: iso(NOW), servers: mcpFingerprint(servers()) });
    expect(resumed.env_names).toContain('MCP_LIST_RECORD_TEST_OTHER');
    expect(resumed.env_names).not.toContain('MCP_LIST_RECORD_TEST_NAME');

    expect(clear('s-3', { now: NOW + 2 * HOUR_MS })).toBe(true);
    expect(readRecord('s-3')).toMatchObject({ recorded_at: iso(NOW), servers: mcpFingerprint(servers()) });
    expect(readRecord('s-3').env_names).toContain('MCP_LIST_RECORD_TEST_OTHER');
  });

  it('a record written before env_names existed is still carried by a resume', () => {
    mkdirSync(listDir, { recursive: true });
    writeFileSync(
      recordFile('s-1'),
      JSON.stringify({
        schema: 1,
        session_id: 's-1',
        cwd: CWD,
        recorded_at: iso(NOW),
        source: 'startup',
        tmux_pane: PANE,
        tmux_socket: SOCKET,
        host_pid: HOST,
        host_start: HOST_START,
        config_dir: null,
        servers: mcpFingerprint(servers()),
        disabled: ['github'],
      }),
    );
    setFileTime('s-1', NOW);

    expect(
      recordMcpList({ sessionId: 's-2', source: 'resume', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST, servers: () => null, now: NOW + HOUR_MS }),
    ).toBe(true);
    expect(readRecord('s-2')).toMatchObject({ recorded_at: iso(NOW), servers: mcpFingerprint(servers()), disabled: ['github'] });
    expect(readRecord('s-2').env_names).toContain('OMC_HOME');
  });

  it('records the servers configuredServers returns: a changed argument changes its hash, and a turned-off server is listed', () => {
    const projectDir = join(home, 'project');
    const claudeConfigPath = join(home, '.claude.json');
    const warnings: string[] = [];
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      claudeConfigPath,
      JSON.stringify({ mcpServers: { github: { command: 'gh' } }, projects: { [projectDir]: { disabledMcpServers: ['github'] } } }),
    );
    const recordProject = (sessionId: string, args: string[]): boolean => {
      writeFileSync(join(projectDir, '.mcp.json'), JSON.stringify({ mcpServers: { linear: { command: 'npx', args } } }));
      const found = configuredServers({
        projectDir,
        configDir: join(home, 'claude'),
        claudeConfigPath,
        warn: (message) => {
          warnings.push(message);
        },
      });
      return recordMcpList({ sessionId, source: 'startup', cwd: projectDir, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST, servers: () => found, now: NOW });
    };

    expect(recordProject('s-1', ['-y', 'linear-mcp'])).toBe(true);
    expect(recordProject('s-2', ['-y', 'linear-mcp@2'])).toBe(true);

    expect(readRecord('s-1')).toMatchObject({ disabled: ['github'] });
    expect(recordedServers('s-1').github).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{16}$/), source: 'user' });
    expect(recordedServers('s-2').linear.hash).not.toBe(recordedServers('s-1').linear.hash);
    expect(warnings).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('writes the file with mode 0600', () => {
    startup('s-1');
    expect(statSync(recordFile('s-1')).mode & 0o777).toBe(0o600);
  });

  it('keeps an existing record unchanged on compact', () => {
    startup('s-1');
    const before = readFileSync(recordFile('s-1'), 'utf8');
    expect(
      recordMcpList({ sessionId: 's-1', source: 'compact', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST, servers: () => servers('x', ['other']), now: NOW + DAY_MS }),
    ).toBe(false);
    expect(readFileSync(recordFile('s-1'), 'utf8')).toBe(before);
  });

  it('writes nothing on compact when there is no record', () => {
    expect(recordMcpList({ sessionId: 's-1', source: 'compact', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST, now: NOW })).toBe(false);
    expect(existsSync(recordFile('s-1'))).toBe(false);
  });

  it('a clear copies servers, disabled and recorded_at from the newest record on the same pane, socket, cwd and host', () => {
    startup('s-1', { now: NOW });
    startup('s-2', { now: NOW + HOUR_MS, servers: () => servers('t', ['newer'], true) });
    startup('other-pane', { tmuxPane: '%9', now: NOW + 2 * HOUR_MS });
    expect(clear('s-3', { now: NOW + 3 * HOUR_MS })).toBe(true);
    expect(readRecord('s-3')).toMatchObject({
      source: 'clear',
      recorded_at: iso(NOW + HOUR_MS),
      servers: mcpFingerprint(servers('t', ['newer'], true)),
      disabled: ['github', 'linear'],
      host_pid: HOST,
    });
  });

  it.each(['resume', 'fork'] as const)('a %s copies servers, disabled and recorded_at of the record its host process wrote at start', (source) => {
    startup('s-1', { now: NOW });
    expect(
      recordMcpList({ sessionId: 's-2', source, cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST, servers: () => servers('t', ['changed'], true), now: NOW + HOUR_MS }),
    ).toBe(true);
    expect(readRecord('s-2')).toMatchObject({
      source,
      recorded_at: iso(NOW),
      servers: mcpFingerprint(servers()),
      disabled: ['github'],
    });
  });

  it('a resume copies the record of its host process without tmux', () => {
    startup('s-1', { now: NOW });
    expect(recordMcpList({ sessionId: 's-2', source: 'resume', cwd: CWD, hostPid: HOST, servers: () => servers('t', ['t'], true), now: NOW + HOUR_MS })).toBe(true);
    expect(readRecord('s-2')).toMatchObject({ recorded_at: iso(NOW), servers: mcpFingerprint(servers()) });
  });

  it('a resume of a session copies its own record of this host process', () => {
    startup('s-1', { now: NOW });
    expect(recordMcpList({ sessionId: 's-1', source: 'resume', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST, servers: () => servers('t', ['t'], true), now: NOW + HOUR_MS })).toBe(true);
    expect(readRecord('s-1')).toMatchObject({ source: 'resume', recorded_at: iso(NOW), servers: mcpFingerprint(servers()) });
  });

  it('start, a changed list, resume and clear in the same process: the clear carries the list of the start', () => {
    startup('s-1', { now: NOW });
    expect(
      recordMcpList({ sessionId: 's-2', source: 'resume', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST, servers: () => servers('t', ['changed'], true), now: NOW + HOUR_MS }),
    ).toBe(true);
    expect(clear('s-3', { now: NOW + 2 * HOUR_MS })).toBe(true);
    expect(readRecord('s-3')).toMatchObject({
      source: 'clear',
      recorded_at: iso(NOW),
      servers: mcpFingerprint(servers()),
      disabled: ['github'],
    });
  });

  it('a resume in a new host process writes the current list, not the list of another process', () => {
    startup('s-1', { now: NOW });
    expect(
      recordMcpList({ sessionId: 's-2', source: 'resume', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST + 1, servers: () => servers('t', ['t'], true), now: NOW + HOUR_MS }),
    ).toBe(true);
    expect(readRecord('s-2')).toMatchObject({ recorded_at: iso(NOW + HOUR_MS), host_pid: HOST + 1, servers: mcpFingerprint(servers('t', ['t'], true)) });
  });

  it('a resume ignores a record that had the same pid before a restart, so a clear does too', () => {
    startup('s-1', { now: NOW });
    writeFileSync(recordFile('s-1'), JSON.stringify({ ...readRecord('s-1'), host_start: 'an earlier process' }));
    expect(clear('s-9', { now: NOW + HOUR_MS })).toBe(false);

    expect(
      recordMcpList({ sessionId: 's-2', source: 'resume', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST, servers: () => servers('t', ['t'], true), now: NOW + HOUR_MS }),
    ).toBe(true);
    expect(readRecord('s-2')).toMatchObject({ recorded_at: iso(NOW + HOUR_MS), host_start: HOST_START, servers: mcpFingerprint(servers('t', ['t'], true)) });
  });

  it('a resume writes the current list when the start identity of its host process is unknown', () => {
    process.env.NODE_ENV = 'test';
    process.env.OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID = String(HOST);
    startup('s-1', { now: NOW });
    expect(readRecord('s-1')).toMatchObject({ host_start: null });

    expect(
      recordMcpList({ sessionId: 's-2', source: 'resume', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST, servers: () => servers('t', ['t'], true), now: NOW + HOUR_MS }),
    ).toBe(true);
    expect(readRecord('s-2')).toMatchObject({ recorded_at: iso(NOW + HOUR_MS), servers: mcpFingerprint(servers('t', ['t'], true)) });
  });

  it('with identityTimeoutMs 0 the record is still written, with the identity the probe gives at once', () => {
    expect(startup('s-1', { identityTimeoutMs: 0 })).toBe(true);
    expect(readRecord('s-1')).toMatchObject({ host_start: processStartIdentity(HOST, 0) });
  });

  it('takes a known start identity without probing, and a resume carries the record of it', () => {
    expect(startup('s-1', { now: NOW, knownHostStart: 'ticks:4242' })).toBe(true);
    expect(readRecord('s-1')).toMatchObject({ host_start: 'ticks:4242' });

    expect(
      recordMcpList({ sessionId: 's-2', source: 'resume', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST, knownHostStart: 'ticks:4242', servers: () => servers('t', ['t'], true), now: NOW + HOUR_MS }),
    ).toBe(true);
    expect(readRecord('s-2')).toMatchObject({ recorded_at: iso(NOW), host_start: 'ticks:4242', servers: mcpFingerprint(servers()) });
  });

  it('a known start identity that is null is unknown: a resume writes the current list', () => {
    expect(startup('s-1', { now: NOW, knownHostStart: null, identityTimeoutMs: 0 })).toBe(true);
    expect(readRecord('s-1')).toMatchObject({ host_start: null });

    expect(
      recordMcpList({ sessionId: 's-2', source: 'resume', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST, knownHostStart: null, servers: () => servers('t', ['t'], true), now: NOW + HOUR_MS }),
    ).toBe(true);
    expect(readRecord('s-2')).toMatchObject({ recorded_at: iso(NOW + HOUR_MS), host_start: null, servers: mcpFingerprint(servers('t', ['t'], true)) });
  });

  it('a clear ignores a newer record of another host process on the same pane', () => {
    startup('s-1', { now: NOW });
    startup('child', { hostPid: HOST + 1, servers: () => servers('child', ['child-only']), now: NOW + HOUR_MS });
    expect(clear('s-2', { now: NOW + 2 * HOUR_MS })).toBe(true);
    expect(readRecord('s-2')).toMatchObject({ recorded_at: iso(NOW), servers: mcpFingerprint(servers()) });
  });

  it('keeps a clear record through a later cleanup, although the copied recorded_at is older than 30 days', () => {
    startup('s-1', { now: NOW - 40 * DAY_MS });
    expect(clear('s-2', { now: NOW })).toBe(true);
    expect(readRecord('s-2')).toMatchObject({ recorded_at: iso(NOW - 40 * DAY_MS) });

    expect(startup('s-3', { now: NOW })).toBe(true);

    expect(existsSync(recordFile('s-2'))).toBe(true);
    expect(existsSync(recordFile('s-1'))).toBe(false);
  });

  it('a clear writes nothing without a record on the same pane, socket, cwd and host, or without a tmux pane or host', () => {
    startup('s-1');
    expect(clear('s-2', { tmuxPane: '%9' })).toBe(false);
    expect(clear('s-2', { tmuxSocket: '/tmp/other' })).toBe(false);
    expect(clear('s-2', { cwd: '/work/other' })).toBe(false);
    expect(clear('s-2', { hostPid: HOST + 1 })).toBe(false);
    expect(clear('s-2', { tmuxPane: null })).toBe(false);
    expect(clear('s-2', { hostPid: null })).toBe(false);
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

  it('throws on a servers value that is not the Map configuredServers returns', () => {
    expect(() =>
      recordMcpList({ sessionId: 's-1', source: 'startup', cwd: CWD, servers: () => ({} as unknown as Map<string, ConfiguredServer>), now: NOW }),
    ).toThrow(TypeError);
    expect(existsSync(recordFile('s-1'))).toBe(false);
  });

  it('throws when servers is not a function', () => {
    expect(() =>
      recordMcpList({ sessionId: 's-1', source: 'startup', cwd: CWD, servers: new Map() as unknown as () => Map<string, ConfiguredServer>, now: NOW }),
    ).toThrow(TypeError);
  });

  it('writes nothing when the configuration cannot be read completely', () => {
    expect(startup('s-1', { servers: () => null })).toBe(false);
    expect(existsSync(recordFile('s-1'))).toBe(false);
  });

  it('a resume copies the list of its start when the configuration cannot be read now', () => {
    startup('s-1', { now: NOW });
    expect(
      recordMcpList({ sessionId: 's-2', source: 'resume', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST, servers: () => null, now: NOW + HOUR_MS }),
    ).toBe(true);
    expect(readRecord('s-2')).toMatchObject({ recorded_at: iso(NOW), servers: mcpFingerprint(servers()), disabled: ['github'] });
  });

  it('reads the configuration only when nothing is carried over', () => {
    let reads = 0;
    const counted = (): Map<string, ConfiguredServer> => {
      reads += 1;
      return servers();
    };
    startup('s-1', { now: NOW, servers: counted });
    expect(reads).toBe(1);
    expect(recordMcpList({ sessionId: 's-2', source: 'resume', cwd: CWD, tmuxPane: PANE, tmuxSocket: SOCKET, hostPid: HOST, servers: counted, now: NOW + HOUR_MS })).toBe(true);
    expect(clear('s-3', { now: NOW + 2 * HOUR_MS, servers: counted })).toBe(true);
    expect(reads).toBe(1);
  });

  it('removes at most 100 records whose file is older than 30 days per call and keeps the newer ones', () => {
    mkdirSync(listDir, { recursive: true });
    const oldTime = new Date(NOW - 31 * DAY_MS);
    for (let i = 0; i < 105; i += 1) {
      const path = join(listDir, `old-${i}.json`);
      writeFileSync(path, JSON.stringify({ schema: 1, recorded_at: iso(NOW) }));
      utimesSync(path, oldTime, oldTime);
    }
    writeFileSync(join(listDir, 'fresh.json'), JSON.stringify({ schema: 1, recorded_at: iso(NOW - 40 * DAY_MS) }));
    setFileTime('fresh', NOW - DAY_MS);

    expect(startup('s-1')).toBe(true);

    const remaining = readdirSync(listDir).sort();
    expect(remaining).toHaveLength(7);
    expect(remaining).toContain('fresh.json');
    expect(remaining).toContain('s-1.json');
  });
});
