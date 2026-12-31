import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { recordMcpList } from '../../../../scripts/lib/mcp-list-record.mjs';
import { configuredServersFor } from '../mcp-call.js';
import { findStaleSessions, runMcpStale } from '../mcp-stale.js';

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
    recordMcpList({ sessionId, source, cwd: projectDir, configDir, servers, now });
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

  it('reports a session with no record as unknown, not stale', async () => {
    setHost([sessionRow(SESSION)]);

    const result = await findStaleSessions(process.env);

    expect(result.sessions).toEqual([expect.objectContaining({ session_id: SESSION, state: 'unknown' })]);
    expect(await runMcpStale({})).toBe(0);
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
});
