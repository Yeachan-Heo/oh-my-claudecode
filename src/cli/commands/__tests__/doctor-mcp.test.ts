import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { recordMcpList } from '../../../../scripts/lib/mcp-list-record.mjs';
import { doctorMcpCommand } from '../doctor-mcp.js';
import { configuredServersFor } from '../mcp-call.js';

const SESSION = 'a1b2c3d4-doctor-session';
const START = Date.parse('2026-12-30T10:00:00.000Z');
const LIST_TEXT = 'Checking MCP server health...\ngithub: https://github.example.com/mcp (HTTP) - Connected\n';

function httpServer(url: string): Record<string, unknown> {
  return { type: 'http', url, headers: { Authorization: 'Bearer doctor-test-token' } };
}

/** A row of `claude agents --json --all` for a live session (the test process stands in for its pid). */
function sessionRow(sessionId: string): Record<string, unknown> {
  return { sessionId, status: 'idle', kind: 'interactive', pid: process.pid, startedAt: START };
}

describe.skipIf(process.platform === 'win32')('omc doctor mcp', () => {
  let root: string;
  let projectDir: string;
  let configDir: string;
  let binDir: string;
  let listFile: string;
  let agentsFile: string;
  let askedFile: string;
  let logSpy: MockInstance<typeof console.log>;
  let errorSpy: MockInstance<typeof console.error>;

  function writeClaudeConfig(mcpServers: Record<string, unknown>): void {
    const projects = { [projectDir]: { disabledMcpServers: [] } };
    writeFileSync(join(root, 'claude.json'), JSON.stringify({ mcpServers, projects }));
  }

  /** A fake `claude`: `mcp list` prints the list file, `agents` prints the rows and notes that it was asked; 'fail' makes it exit 1. */
  function installClaude(rows: Record<string, unknown>[] | 'fail'): void {
    let hostReply = 'exit 1';
    if (rows !== 'fail') {
      writeFileSync(agentsFile, JSON.stringify(rows));
      hostReply = `cat '${agentsFile}'`;
    }
    const script = [
      '#!/bin/sh',
      `if [ "$1" = mcp ]; then cat '${listFile}'; fi`,
      `if [ "$1" = agents ]; then echo asked >> '${askedFile}'; ${hostReply}; fi`,
      '',
    ].join('\n');
    writeFileSync(join(binDir, 'claude'), script);
    chmodSync(join(binDir, 'claude'), 0o755);
  }

  /** Records the list of a session at its start, as SessionStart does, from the config as it is now. */
  function recordStart(): void {
    const servers = configuredServersFor(projectDir, configDir);
    recordMcpList({ sessionId: SESSION, source: 'startup', cwd: projectDir, configDir, servers: () => servers, now: START });
  }

  function printed(): string {
    return [...logSpy.mock.calls, ...errorSpy.mock.calls].map((call) => String(call[0])).join('\n');
  }

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-doctor-mcp-')));
    projectDir = join(root, 'project');
    configDir = join(root, 'claude-config');
    binDir = join(root, 'bin');
    listFile = join(root, 'mcp-list.txt');
    agentsFile = join(root, 'agents.json');
    askedFile = join(root, 'host-asked.txt');
    mkdirSync(projectDir);
    mkdirSync(configDir);
    mkdirSync(binDir);
    // A repository makes the project's config readable, as it is for a real session.
    execFileSync('git', ['init', '-q'], { cwd: projectDir });
    writeFileSync(join(configDir, 'settings.json'), '{}');
    writeFileSync(listFile, LIST_TEXT);
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp') });
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    vi.stubEnv('OMC_HOME', join(root, 'omc-home'));
    vi.stubEnv('OMC_MCP_LIST_RECORD', '1');
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('CLAUDE_MCP_CONFIG_PATH', join(root, 'claude.json'));
    vi.stubEnv('PATH', `${binDir}:${process.env.PATH ?? ''}`);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    installClaude([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('prints the number of open sessions with an old server list and keeps exit code 0', async () => {
    recordStart();
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp'), linear: httpServer('https://linear.example.com/mcp') });
    installClaude([sessionRow(SESSION)]);

    const code = await doctorMcpCommand(projectDir);

    expect(code).toBe(0);
    expect(printed()).toContain('github');
    expect(printed()).toContain('Open sessions with an old MCP server list: 1');
  });

  it('prints 0 when no open session has a changed server list', async () => {
    recordStart();
    installClaude([sessionRow(SESSION)]);

    const code = await doctorMcpCommand(projectDir);

    expect(code).toBe(0);
    expect(printed()).toContain('Open sessions with an old MCP server list: 0');
  });

  it('prints the number of open sessions that cannot be compared and keeps exit code 0', async () => {
    installClaude([sessionRow(SESSION)]);

    const code = await doctorMcpCommand(projectDir);

    expect(code).toBe(0);
    expect(printed()).toContain('Open sessions that cannot be compared with their start: 1.');
    expect(printed()).toContain('Open sessions with an old MCP server list: 0');
  });

  it('prints no count and does not ask the host while the recording is off', async () => {
    delete process.env.OMC_MCP_LIST_RECORD;
    installClaude([sessionRow(SESSION)]);

    const code = await doctorMcpCommand(projectDir);

    expect(code).toBe(0);
    expect(printed()).toContain('github');
    expect(printed()).not.toContain('Open sessions');
    expect(printed()).not.toContain('open sessions were not checked');
    expect(existsSync(askedFile)).toBe(false);
  });

  it('keeps exit code 1 for a required server that is not connected, and still prints the count', async () => {
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ mcp: { required: ['linear'] } }));
    recordStart();
    writeClaudeConfig({ github: httpServer('https://github.example.com/mcp'), linear: httpServer('https://linear.example.com/mcp') });
    installClaude([sessionRow(SESSION)]);

    const code = await doctorMcpCommand(projectDir);

    expect(code).toBe(1);
    expect(printed()).toContain('linear');
    expect(printed()).toContain('Open sessions with an old MCP server list: 1');
  });

  it('prints a note and keeps exit code 0 when the host does not list its sessions', async () => {
    recordStart();
    installClaude('fail');

    const code = await doctorMcpCommand(projectDir);

    expect(code).toBe(0);
    expect(errorSpy.mock.calls.map((call) => String(call[0])).join('\n')).toContain('open sessions were not checked');
  });
});
