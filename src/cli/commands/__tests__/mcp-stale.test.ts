import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { getGlobalOmcStatePath } from '../../../../scripts/lib/global-state-root.mjs';
import { configuredServers } from '../../../../scripts/lib/mcp-config.mjs';
import { recordMcpList } from '../../../../scripts/lib/mcp-list-record.mjs';
import { getClaudeMcpConfigPath } from '../../../installer/mcp-registry.js';
import { restartStaleSessions, type RestartResult } from '../../mcp-stale-restart.js';
import { configuredServersFor } from '../mcp-call.js';
import { findStaleSessions, printOpenSessionsReport, runMcpStale } from '../mcp-stale.js';

vi.mock('../../mcp-stale-restart.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../mcp-stale-restart.js')>()),
  restartStaleSessions: vi.fn(),
}));

const SESSION = 'a1b2c3d4-stale-session';
const START = Date.parse('2026-12-30T10:00:00.000Z');
const SECRET = 'secret-token-value';

function httpServer(url: string, token = SECRET): Record<string, unknown> {
  return { type: 'http', url, headers: { Authorization: `Bearer ${token}` } };
}

/** A row of `claude agents --json --all` for a live session (the test process stands in for its pid). */
function sessionRow(sessionId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { sessionId, status: 'idle', kind: 'interactive', pid: process.pid, startedAt: START, ...overrides };
}

/** A result of a restart, in the pane %1. */
function restartResult(sessionId: string, outcome: RestartResult['outcome'], reason: string): RestartResult {
  return { session_id: sessionId, pane: '%1', outcome, reason };
}

/** The pane and host process a clear needs to find the record of the session it replaces. */
const CLEAR_TARGET = { tmuxPane: '%1', tmuxSocket: '/tmp/omc-mcp-stale-tmux/default', hostPid: process.pid };

describe.skipIf(process.platform === 'win32')('omc mcp stale', () => {
  let root: string;
  let projectDir: string;
  let configDir: string;
  let binDir: string;
  let agentsFile: string;
  let logSpy: MockInstance<typeof console.log>;
  let errorSpy: MockInstance<typeof console.error>;

  function writeClaudeConfig(mcpServers: Record<string, unknown>, disabled: string[] = []): void {
    const projects = { [projectDir]: { disabledMcpServers: disabled } };
    writeFileSync(join(root, 'claude.json'), JSON.stringify({ mcpServers, projects }));
  }

  /** The project .mcp.json: project-scope servers, which a session starts with and which a broken file takes away. */
  function writeProjectServers(mcpServers: Record<string, unknown>): void {
    writeFileSync(join(projectDir, '.mcp.json'), JSON.stringify({ mcpServers }));
  }

  /** Installs a user-scope plugin whose only server is `demo`, and returns its install path. Its server is named plugin:demo:demo. */
  function installPlugin(endpoint: string): string {
    const installPath = join(root, 'demo-plugin');
    mkdirSync(installPath, { recursive: true });
    writeFileSync(join(installPath, '.mcp.json'), JSON.stringify({ demo: httpServer(endpoint) }));
    mkdirSync(join(configDir, 'plugins'), { recursive: true });
    const plugins = { 'demo@market': [{ scope: 'user', installPath, version: '1.0.0' }] };
    writeFileSync(join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
    return installPath;
  }

  /** A fake `claude`: `agents` prints the rows; 'fail' makes it exit 1 as an unavailable host does. */
  function setHost(rows: Record<string, unknown>[] | 'fail'): void {
    let body = 'exit 1';
    if (rows !== 'fail') {
      writeFileSync(agentsFile, JSON.stringify(rows));
      body = `cat '${agentsFile}'`;
    }
    writeFileSync(join(binDir, 'claude'), `#!/bin/sh\n${body}\n`);
    chmodSync(join(binDir, 'claude'), 0o755);
  }

  /** Records the list of a session at its start, as SessionStart does: the configured servers, with the ones switched off. */
  function recordStart(sessionId = SESSION, now = START, source: 'startup' | 'resume' = 'startup'): void {
    const servers = configuredServersFor(projectDir, configDir);
    recordMcpList({ sessionId, source, cwd: projectDir, configDir, servers: () => servers, now });
  }

  function printed(): string {
    return [...logSpy.mock.calls, ...errorSpy.mock.calls].map((call) => String(call[0])).join('\n');
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-mcp-stale-'));
    projectDir = join(root, 'project');
    configDir = join(root, 'claude-config');
    binDir = join(root, 'bin');
    agentsFile = join(root, 'agents.json');
    mkdirSync(projectDir);
    mkdirSync(configDir);
    mkdirSync(binDir);
    // A repository makes the project's config readable, as it is for a real session.
    execFileSync('git', ['init', '-q'], { cwd: projectDir });
    writeFileSync(join(configDir, 'settings.json'), '{}');
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp') });
    vi.stubEnv('OMC_HOME', join(root, 'omc-home'));
    vi.stubEnv('OMC_MCP_LIST_RECORD', '1');
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('CLAUDE_MCP_CONFIG_PATH', join(root, 'claude.json'));
    vi.stubEnv('PATH', `${binDir}:${process.env.PATH ?? ''}`);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    setHost([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('reports a server added after the start as +name, exits 1 and marks the session restartable', async () => {
    recordStart();
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp'), linear: httpServer('https://linear.example.com/mcp') });
    setHost([sessionRow(SESSION)]);

    const result = await findStaleSessions(process.env);

    expect(result.host).toBe('ok');
    expect(result.sessions).toEqual([
      expect.objectContaining({ session_id: SESSION, state: 'stale', added: ['linear'], changed: [], removed: [], restartable: true }),
    ]);
    expect(await runMcpStale({})).toBe(1);
    expect(printed()).toContain('+linear');
  });

  it('reports a server switched off after the start as -name, which is not restartable', async () => {
    recordStart();
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp') }, ['github']);
    setHost([sessionRow(SESSION)]);

    const [session] = (await findStaleSessions(process.env)).sessions;

    expect(session).toMatchObject({ state: 'stale', added: [], changed: [], removed: ['github'], restartable: false });
    expect(await runMcpStale({})).toBe(1);
    expect(printed()).toContain('-github');
  });

  it('reports a server whose endpoint changed as ~name', async () => {
    recordStart();
    writeClaudeConfig({ github: httpServer('https://github.example.com/v2/mcp') });
    setHost([sessionRow(SESSION)]);

    const [session] = (await findStaleSessions(process.env)).sessions;

    expect(session).toMatchObject({ state: 'stale', changed: ['github'], restartable: true });
  });

  it('does not count a changed header value as a difference: the fingerprint holds names, not values', async () => {
    recordStart();
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp', 'another-token') });
    setHost([sessionRow(SESSION)]);

    const [session] = (await findStaleSessions(process.env)).sessions;

    expect(session).toMatchObject({ state: 'current', added: [], changed: [], removed: [] });
    expect(await runMcpStale({})).toBe(0);
  });

  it('treats a server that was switched off at the start and is on again as current', async () => {
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp') }, ['github']);
    recordStart();
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp') });
    setHost([sessionRow(SESSION)]);

    const result = await findStaleSessions(process.env);

    expect(result.sessions).toEqual([expect.objectContaining({ state: 'current', added: [], removed: [] })]);
    expect(await runMcpStale({})).toBe(0);
  });

  it('reports a session with no record as unknown, not stale, and says why', async () => {
    setHost([sessionRow(SESSION)]);

    const result = await findStaleSessions(process.env);

    expect(result.sessions).toEqual([expect.objectContaining({ session_id: SESSION, state: 'unknown' })]);
    expect(await runMcpStale({})).toBe(0);
    expect(printed()).toContain('cannot be compared: no usable record of its start, or its config cannot be read now.');
  });

  it('reports a resumed session whose record came more than 120 s after its start as unknown', async () => {
    recordStart(SESSION, START + 300_000, 'resume');
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp'), linear: httpServer('https://linear.example.com/mcp') });
    setHost([sessionRow(SESSION)]);

    const [session] = (await findStaleSessions(process.env)).sessions;

    expect(session).toMatchObject({ state: 'unknown', added: [] });
  });

  it('leaves out rows without a live pid, and reads no record for an unsafe session id', async () => {
    recordStart();
    setHost([sessionRow(SESSION, { pid: 0 }), sessionRow('../escape')]);

    const result = await findStaleSessions(process.env);

    expect(result.sessions).toEqual([expect.objectContaining({ session_id: '../escape', state: 'unknown' })]);
  });

  it('writes no record when the config cannot be read at the start, and reports the session as unknown, not stale', async () => {
    writeProjectServers({ linear: httpServer('https://linear.example.com/mcp') });
    writeFileSync(join(projectDir, '.mcp.json'), '{ "mcpServers": ');
    // As the SessionStart hook reads the list: no list when a file cannot be read completely.
    const startServers = () => {
      let unreadable = false;
      const found = configuredServers({
        projectDir,
        configDir,
        claudeConfigPath: getClaudeMcpConfigPath(configDir),
        warn: () => {},
        onUnreadable: () => {
          unreadable = true;
        },
      });
      return unreadable ? null : found;
    };
    expect(recordMcpList({ sessionId: SESSION, source: 'startup', cwd: projectDir, configDir, servers: startServers, now: START })).toBe(false);
    // The file is readable again, and the list now differs from what the session started with: still no record, so not stale.
    writeProjectServers({ linear: httpServer('https://linear.example.com/v2/mcp') });
    setHost([sessionRow(SESSION)]);

    const result = await findStaleSessions(process.env);

    expect(result.sessions).toEqual([expect.objectContaining({ session_id: SESSION, state: 'unknown', added: [], changed: [], removed: [] })]);
    expect(await runMcpStale({})).toBe(0);
  });

  it('reports a startup record written more than 120 s before its start as unknown', async () => {
    recordStart(SESSION, START - 86_400_000);
    setHost([sessionRow(SESSION)]);

    const [session] = (await findStaleSessions(process.env)).sessions;

    expect(session).toMatchObject({ state: 'unknown', added: [] });
  });

  it('does not judge a startup record written after its start as late: the hook may run a while after the start', async () => {
    recordStart(SESSION, START + 300_000);
    setHost([sessionRow(SESSION)]);

    const [session] = (await findStaleSessions(process.env)).sessions;

    expect(session).toMatchObject({ state: 'current' });
  });

  it('reports a resumed session whose record came before its start as unknown', async () => {
    recordStart(SESSION, START - 300_000, 'resume');
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp'), linear: httpServer('https://linear.example.com/mcp') });
    setHost([sessionRow(SESSION)]);

    const [session] = (await findStaleSessions(process.env)).sessions;

    expect(session).toMatchObject({ state: 'unknown', added: [] });
  });

  it('compares a clear with the list it carries over, though that record is older than the start', async () => {
    recordMcpList({ sessionId: 'previous-session', source: 'startup', cwd: projectDir, configDir, servers: () => configuredServersFor(projectDir, configDir), now: START - 86_400_000, ...CLEAR_TARGET });
    recordMcpList({ sessionId: SESSION, source: 'clear', cwd: projectDir, configDir, now: START, ...CLEAR_TARGET });
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp'), linear: httpServer('https://linear.example.com/mcp') });
    setHost([sessionRow(SESSION)]);

    const [session] = (await findStaleSessions(process.env)).sessions;

    expect(session).toMatchObject({ state: 'stale', added: ['linear'] });
  });

  it('reports a clear record that another host process wrote as unknown, even when the config changed', async () => {
    recordMcpList({ sessionId: 'previous-session', source: 'startup', cwd: projectDir, configDir, servers: () => configuredServersFor(projectDir, configDir), now: START - 86_400_000, ...CLEAR_TARGET });
    recordMcpList({ sessionId: SESSION, source: 'clear', cwd: projectDir, configDir, now: START, ...CLEAR_TARGET });
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp'), linear: httpServer('https://linear.example.com/mcp') });
    // The record names the test process as its host; a session of another pid (its parent, which is alive) did not write it.
    setHost([sessionRow(SESSION, { pid: process.ppid })]);

    const result = await findStaleSessions(process.env);

    expect(result.sessions).toEqual([expect.objectContaining({ session_id: SESSION, state: 'unknown', added: [], changed: [], removed: [] })]);
    expect(await runMcpStale({})).toBe(0);
  });

  it('reports a clear whose carried-over record came more than 120 s after the start as unknown', async () => {
    recordMcpList({ sessionId: 'previous-session', source: 'startup', cwd: projectDir, configDir, servers: () => configuredServersFor(projectDir, configDir), now: START + 300_000, ...CLEAR_TARGET });
    recordMcpList({ sessionId: SESSION, source: 'clear', cwd: projectDir, configDir, now: START + 300_000, ...CLEAR_TARGET });
    setHost([sessionRow(SESSION)]);

    const [session] = (await findStaleSessions(process.env)).sessions;

    expect(session).toMatchObject({ state: 'unknown' });
  });

  it('reports a session as unknown, not stale, when its project .mcp.json cannot be read', async () => {
    writeProjectServers({ linear: httpServer('https://linear.example.com/mcp') });
    recordStart();
    writeFileSync(join(projectDir, '.mcp.json'), '{ "mcpServers": ');
    setHost([sessionRow(SESSION)]);

    const result = await findStaleSessions(process.env);

    expect(result.sessions).toEqual([expect.objectContaining({ session_id: SESSION, state: 'unknown', removed: [] })]);
    expect(await runMcpStale({})).toBe(0);
  });

  it('reports a session as unknown, not stale, when settings.json cannot be read', async () => {
    writeProjectServers({ linear: httpServer('https://linear.example.com/mcp') });
    recordStart();
    writeFileSync(join(configDir, 'settings.json'), '{');
    setHost([sessionRow(SESSION)]);

    const result = await findStaleSessions(process.env);

    expect(result.sessions).toEqual([expect.objectContaining({ session_id: SESSION, state: 'unknown', removed: [] })]);
    expect(await runMcpStale({})).toBe(0);
  });

  it('reports a session as unknown, not stale, when a plugin file cannot be read', async () => {
    const installPath = installPlugin('https://demo.example.com/mcp');
    recordStart();
    writeFileSync(join(installPath, '.mcp.json'), '{');
    setHost([sessionRow(SESSION)]);

    const result = await findStaleSessions(process.env);

    expect(result.sessions).toEqual([expect.objectContaining({ session_id: SESSION, state: 'unknown', removed: [] })]);
    expect(await runMcpStale({})).toBe(0);
  });

  it('reports a session as unknown, not as a removed server, when an enabled plugin directory no longer exists', async () => {
    const installPath = installPlugin('https://demo.example.com/mcp');
    recordStart();
    rmSync(installPath, { recursive: true, force: true });
    setHost([sessionRow(SESSION)]);

    const result = await findStaleSessions(process.env);

    expect(result.sessions).toEqual([expect.objectContaining({ session_id: SESSION, state: 'unknown', removed: [] })]);
    expect(await runMcpStale({})).toBe(0);
  });

  it('reports a session as unknown when the directory of its record no longer exists', async () => {
    recordStart();
    rmSync(projectDir, { recursive: true, force: true });
    setHost([sessionRow(SESSION)]);

    const result = await findStaleSessions(process.env);

    expect(result.sessions).toEqual([expect.objectContaining({ session_id: SESSION, state: 'unknown', removed: [] })]);
    expect(await runMcpStale({})).toBe(0);
  });

  it('reports a changed plugin server as ~name, plugins only, and says that /reload-plugins does not clear it', async () => {
    installPlugin('https://demo.example.com/mcp');
    recordStart();
    installPlugin('https://demo.example.com/v2/mcp');
    setHost([sessionRow(SESSION)]);

    const [session] = (await findStaleSessions(process.env)).sessions;

    expect(session).toMatchObject({ state: 'stale', changed: ['plugin:demo:demo'], restartable: false, plugins_only: true });
    expect(await runMcpStale({})).toBe(1);
    expect(printed()).toContain('~plugin:demo:demo; /reload-plugins does not clear it: the list is compared with the start of the session');
    expect(printed()).not.toContain('; or run');
  });

  it('prints no --restart hint when the only changed server is a plugin server, which a restart does not apply', async () => {
    installPlugin('https://demo.example.com/mcp');
    recordStart();
    installPlugin('https://demo.example.com/v2/mcp');
    setHost([sessionRow(SESSION)]);

    expect(await runMcpStale({})).toBe(1);
    expect(printed()).toContain('~plugin:demo:demo');
    expect(printed()).not.toContain('--restart');
    expect(printed()).not.toContain('in /mcp');
  });

  it.skipIf(!['linux', 'darwin'].includes(process.platform))('prints the --restart hint and the /mcp sentence when a session has a restartable change', async () => {
    recordStart();
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp'), linear: httpServer('https://linear.example.com/mcp') });
    setHost([sessionRow(SESSION)]);

    expect(await runMcpStale({})).toBe(1);
    expect(printed()).toContain('Run omc mcp stale --restart to restart the idle ones with the same conversation.');
    expect(printed()).toContain('If you already reconnected a changed server in /mcp, that session is up to date.');
  });

  it('exits 2 when the host does not list its sessions', async () => {
    setHost('fail');

    expect(await runMcpStale({})).toBe(2);
    expect(printed()).toContain('No session was checked');
  });

  it('checks nothing and exits 0 while OMC_MCP_LIST_RECORD is not 1', async () => {
    vi.stubEnv('OMC_MCP_LIST_RECORD', '0');
    // A failing host would exit 2, so exit 0 shows that the host was not asked.
    setHost('fail');

    expect(await runMcpStale({})).toBe(0);
    expect(printed()).toContain('recording is off');
  });

  it('prints every session as JSON, and no server value', async () => {
    recordStart();
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp'), linear: httpServer('https://linear.example.com/mcp') });
    setHost([sessionRow(SESSION)]);

    expect(await runMcpStale({ json: true })).toBe(1);
    const output = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as { host: string; sessions: Array<Record<string, unknown>> };

    expect(output.host).toBe('ok');
    expect(output.sessions[0]).toMatchObject({ session_id: SESSION, state: 'stale', added: ['linear'] });
    expect(printed()).not.toContain(SECRET);
  });

  it('the open-session report prints the stale session in the lines of omc mcp stale', async () => {
    recordStart();
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp'), linear: httpServer('https://linear.example.com/mcp') });
    setHost([sessionRow(SESSION)]);

    await printOpenSessionsReport();

    expect(printed()).toContain('open session may have an old MCP server list');
    expect(printed()).toContain('+linear');
    expect(printed()).not.toContain(SECRET);
  });

  it('the open-session report prints nothing when no session is stale', async () => {
    recordStart();
    setHost([sessionRow(SESSION)]);

    await printOpenSessionsReport();

    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('the open-session report asks no host and prints nothing while the recording is off', async () => {
    vi.stubEnv('OMC_MCP_LIST_RECORD', '0');
    // A failing host would be printed as an error, so silence shows that the host was not asked.
    setHost('fail');

    await printOpenSessionsReport();

    expect(printed()).toBe('');
  });

  it('the open-session report says when the host did not list its sessions, without throwing', async () => {
    setHost('fail');

    await expect(printOpenSessionsReport()).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No session was checked'));
  });

  it('the open-session report prints its own failure and does not throw', async () => {
    recordStart();
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp'), linear: httpServer('https://linear.example.com/mcp') });
    setHost([sessionRow(SESSION)]);
    // The first line of the report is the header: a stdout that fails at it is a failure of the report.
    logSpy.mockImplementationOnce(() => {
      throw new Error('stdout closed');
    });

    await expect(printOpenSessionsReport()).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Open sessions were not checked: stdout closed'));
  });

  it('prints the reason after restarted and would restart, and the bare label when the reason is empty', async () => {
    recordStart();
    setHost([sessionRow(SESSION)]);
    const reason = 'not carried over to the new session: STALE_TEST_NAME';
    vi.mocked(restartStaleSessions)
      .mockResolvedValueOnce([restartResult('aaaa-1', 'restarted', reason), restartResult('bbbb-2', 'restarted', '')])
      .mockResolvedValueOnce([restartResult('cccc-3', 'would-restart', reason), restartResult('dddd-4', 'would-restart', '')]);

    expect(await runMcpStale({ restart: true })).toBe(0);
    expect(await runMcpStale({ restart: true, dryRun: true })).toBe(0);

    expect(printed().split('\n')).toEqual(
      expect.arrayContaining([
        `  aaaa...  %1  restarted: ${reason}`,
        '  bbbb...  %1  restarted',
        `  cccc...  %1  would restart: ${reason}`,
        '  dddd...  %1  would restart',
      ]),
    );
  });

  it('never prints the value of a variable the new session does not get, only its name', async () => {
    vi.stubEnv('STALE_TEST_UNCARRIED', 'value-that-must-not-print');
    recordStart();
    setHost([sessionRow(SESSION)]);
    vi.mocked(restartStaleSessions).mockResolvedValueOnce([
      restartResult(SESSION, 'restarted', 'not carried over to the new session: STALE_TEST_UNCARRIED'),
    ]);

    expect(await runMcpStale({ restart: true })).toBe(0);
    expect(printed()).toContain('not carried over to the new session: STALE_TEST_UNCARRIED');
    expect(printed()).not.toContain('value-that-must-not-print');
  });

  it('exits 1 when a restart is left or not confirmed, and 0 when it is skipped, which prints its reason', async () => {
    recordStart();
    setHost([sessionRow(SESSION)]);
    vi.mocked(restartStaleSessions)
      .mockResolvedValueOnce([restartResult('aaaa-1', 'left', 'left as it is')])
      .mockResolvedValueOnce([restartResult('bbbb-2', 'not-restarted', 'restart not confirmed in pane %1')])
      .mockResolvedValueOnce([restartResult('cccc-3', 'skipped', 'claude is not in the foreground of its pane')]);

    expect(await runMcpStale({ restart: true })).toBe(1);
    expect(await runMcpStale({ restart: true })).toBe(1);
    expect(await runMcpStale({ restart: true })).toBe(0);
    expect(printed()).toContain('  cccc...  %1  skipped: claude is not in the foreground of its pane');
  });

  it('hands the config directory and the variable names of the start record to the restart', async () => {
    recordStart();
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp'), linear: httpServer('https://linear.example.com/mcp') });
    setHost([sessionRow(SESSION)]);
    vi.mocked(restartStaleSessions).mockClear();
    vi.mocked(restartStaleSessions).mockResolvedValueOnce([]);

    expect(await runMcpStale({ restart: true, dryRun: true })).toBe(0);

    expect(restartStaleSessions).toHaveBeenCalledWith(
      [expect.objectContaining({ sessionId: SESSION, configDir, envNames: expect.arrayContaining(['CLAUDE_CONFIG_DIR']) })],
      expect.anything(),
    );
  });

  it('hands no variable names to the restart for a start record that has none', async () => {
    recordStart();
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp'), linear: httpServer('https://linear.example.com/mcp') });
    setHost([sessionRow(SESSION)]);
    const recordFile = join(getGlobalOmcStatePath('mcp-lists'), `${SESSION}.json`);
    const record = JSON.parse(readFileSync(recordFile, 'utf-8')) as Record<string, unknown>;
    delete record.env_names;
    writeFileSync(recordFile, JSON.stringify(record));
    vi.mocked(restartStaleSessions).mockClear();
    vi.mocked(restartStaleSessions).mockResolvedValueOnce([]);

    expect(await runMcpStale({ restart: true, dryRun: true })).toBe(0);

    expect(restartStaleSessions).toHaveBeenCalledWith(
      [expect.objectContaining({ sessionId: SESSION, envNames: null })],
      expect.anything(),
    );
  });

  it('prints the restart results under the key restart in the JSON output', async () => {
    recordStart();
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp'), linear: httpServer('https://linear.example.com/mcp') });
    setHost([sessionRow(SESSION)]);
    vi.mocked(restartStaleSessions).mockResolvedValueOnce([restartResult(SESSION, 'skipped', 'claude is not in the foreground of its pane')]);

    expect(await runMcpStale({ json: true, restart: true })).toBe(0);
    const output = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as { sessions: unknown[]; restart: unknown[] };

    expect(output.sessions).toHaveLength(1);
    expect(output.restart).toEqual([expect.objectContaining({ session_id: SESSION, outcome: 'skipped' })]);
  });

  it('exits 2 and restarts nothing when the host does not list its sessions', async () => {
    setHost('fail');
    vi.mocked(restartStaleSessions).mockClear();

    expect(await runMcpStale({ restart: true })).toBe(2);
    expect(restartStaleSessions).not.toHaveBeenCalled();
  });

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('a first %s lets the restart in progress finish, and leaves no stop listener behind', async (name) => {
    recordStart();
    setHost([sessionRow(SESSION)]);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const before = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((signal) => process.listenerCount(signal));
    let aborted = false;
    let countsInRestart: number[] = [];
    vi.mocked(restartStaleSessions).mockImplementationOnce(async (_candidates, options) => {
      process.emit(name);
      aborted = options.signal?.aborted === true;
      countsInRestart = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((signal) => process.listenerCount(signal));
      return [restartResult(SESSION, 'restarted', '')];
    });

    expect(await runMcpStale({ restart: true })).toBe(0);

    expect(aborted).toBe(true);
    expect(countsInRestart).toEqual(before);
    expect((['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((signal) => process.listenerCount(signal))).toEqual(before);
    expect(stderrSpy).toHaveBeenCalledWith('omc: stopping: no other session is restarted; the sessions in progress finish their restart\n');
    expect(printed()).toContain('  a1b2...  %1  restarted');
  });
});
