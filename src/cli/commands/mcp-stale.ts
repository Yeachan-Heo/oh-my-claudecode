/**
 * `omc mcp stale` - the open sessions whose MCP server list differs from the list they started with.
 *
 * Read-only: it reads the session rows of `claude agents --json --all`, the records SessionStart writes under
 * mcp-lists (only when OMC_MCP_LIST_RECORD=1) and the config files. It starts and restarts nothing, and it prints server
 * names and hashes only, never env or header values.
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import chalk from 'chalk';
import type { Command } from 'commander';
import { getClaudeMcpConfigPath } from '../../installer/mcp-registry.js';
import { HOST_READ_TIMEOUT_MS, hostInvocation } from '../../features/attention/index.js';
import { isProcessAlive } from '../../platform/process-utils.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { getGlobalOmcStatePath } from '../../../scripts/lib/global-state-root.mjs';
import { configuredServers, isRecord, type ConfiguredServer } from '../../../scripts/lib/mcp-config.mjs';
import { mcpFingerprint, type McpFingerprint } from '../../../scripts/lib/mcp-list-record.mjs';

const HOST_MAX_BUFFER = 8 * 1024 * 1024;
const RECORDS_DIR = 'mcp-lists';
const RECORD_SCHEMA = 1;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A record written this far before the start of its process, or after it, does not hold the list of that start, except the two cases in evaluateSession. */
const START_SLACK_MS = 120_000;
/** A user, local or project server takes effect after a restart; a plugin server needs /reload-plugins. */
const RESTARTABLE_SOURCES = new Set(['user', 'local', 'project']);

export type McpStaleHost = 'ok' | 'unavailable' | 'timeout' | 'recording-off';
export type McpStaleState = 'current' | 'stale' | 'unknown';

export interface McpStaleSession {
  session_id: string;
  cwd: string | null;
  status: string | null;
  state: McpStaleState;
  added: string[];
  changed: string[];
  removed: string[];
  restartable: boolean;
  plugins_only: boolean;
}

export interface McpStaleResult {
  host: McpStaleHost;
  sessions: McpStaleSession[];
}

export interface McpStaleOptions {
  json?: boolean;
}

interface HostRead {
  host: 'ok' | 'unavailable' | 'timeout';
  rows: unknown[];
}

interface HostSession {
  sessionId: string;
  pid: number;
  cwd: string | null;
  status: string | null;
  startedAt: number | null;
}

interface ServerRecord {
  hash: string;
  source: string;
}

interface McpListRecord {
  cwd: string;
  source: string;
  recordedAt: string;
  hostPid: number | null;
  configDir: string | null;
  servers: Map<string, ServerRecord>;
  disabled: Set<string>;
}

interface Difference {
  name: string;
  source: string;
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** A time in milliseconds from a number or a date string; null when the value is neither. */
function timeOf(value: unknown): number | null {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time) ? null : time;
}

/** The rows of the host's output: a top-level array, or an object with an `agents` or a `sessions` array. */
function rowsOf(data: unknown): unknown[] | null {
  if (Array.isArray(data)) return data;
  if (!isRecord(data)) return null;
  const list = Array.isArray(data.agents) ? data.agents : data.sessions;
  return Array.isArray(list) ? list : null;
}

/** Runs `claude agents --json --all` once; a command past the limit is `timeout`, a missing or failing one is `unavailable`. */
function readHostRows(env: NodeJS.ProcessEnv): Promise<HostRead> {
  const invocation = hostInvocation();
  return new Promise((resolveRead) => {
    execFile(
      invocation.command,
      invocation.args,
      {
        env,
        timeout: HOST_READ_TIMEOUT_MS,
        maxBuffer: HOST_MAX_BUFFER,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      },
      (error, stdout) => {
        if (error) {
          const overflow = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
          resolveRead({ host: error.killed && !overflow ? 'timeout' : 'unavailable', rows: [] });
          return;
        }
        let rows: unknown[] | null;
        try {
          rows = rowsOf(JSON.parse(stdout));
        } catch {
          rows = null;
        }
        resolveRead(rows ? { host: 'ok', rows } : { host: 'unavailable', rows: [] });
      },
    );
  });
}

/** The rows of sessions with a session id and a live pid; a row without a live pid is not running and is left out. */
function liveSessionsOf(rows: unknown[]): HostSession[] {
  const sessions: HostSession[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const sessionId = textOf(row.sessionId);
    const pid = row.pid;
    if (sessionId === null || typeof pid !== 'number' || !isProcessAlive(pid)) continue;
    sessions.push({
      sessionId,
      pid,
      cwd: textOf(row.cwd),
      status: textOf(row.status),
      startedAt: timeOf(row.startedAt),
    });
  }
  return sessions;
}

/** The record SessionStart wrote for a session, or null when there is none or it does not have the expected shape. */
function readRecord(sessionId: string): McpListRecord | null {
  if (!SESSION_ID.test(sessionId)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(getGlobalOmcStatePath(RECORDS_DIR), `${sessionId}.json`), 'utf-8'));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.schema !== RECORD_SCHEMA) return null;
  const { cwd, source, recorded_at: recordedAt, host_pid: hostPid, servers, disabled } = parsed;
  if (typeof cwd !== 'string' || typeof source !== 'string' || typeof recordedAt !== 'string') return null;
  let configDir: string | null;
  if (parsed.config_dir === undefined || parsed.config_dir === null) configDir = null;
  else if (typeof parsed.config_dir === 'string') configDir = parsed.config_dir;
  else return null;
  if (!isRecord(servers) || !Array.isArray(disabled)) return null;

  const serverRecords = new Map<string, ServerRecord>();
  for (const [name, value] of Object.entries(servers)) {
    if (!isRecord(value)) return null;
    const { hash, source: serverSource } = value;
    if (typeof hash !== 'string' || typeof serverSource !== 'string') return null;
    serverRecords.set(name, { hash, source: serverSource });
  }
  return {
    cwd,
    source,
    recordedAt,
    hostPid: typeof hostPid === 'number' ? hostPid : null,
    configDir,
    servers: serverRecords,
    disabled: new Set(disabled.filter((name): name is string => typeof name === 'string')),
  };
}

/** The servers a session can load: the configured ones that are not turned off for the project. */
function enabledServersOf(servers: Map<string, ConfiguredServer>): Map<string, ConfiguredServer> {
  return new Map([...servers].filter(([, server]) => !server.disabled));
}

function unknownSession(session: HostSession, cwd: string | null): McpStaleSession {
  return {
    session_id: session.sessionId,
    cwd,
    status: session.status,
    state: 'unknown',
    added: [],
    changed: [],
    removed: [],
    restartable: false,
    plugins_only: false,
  };
}

/**
 * Compares the record with the fingerprints the session would load now. The record holds every configured server, and
 * `disabled` names the ones turned off at the start: a server that was off then and is on now (turned on in /mcp) is not
 * a difference, and neither is one that was off then and is still off. Only the servers on at the start count.
 */
function diffSession(session: HostSession, record: McpListRecord, current: Map<string, McpFingerprint>): McpStaleSession {
  const added: Difference[] = [];
  const changed: Difference[] = [];
  const removed: Difference[] = [];
  for (const [name, fingerprint] of current) {
    const before = record.servers.get(name);
    if (before === undefined) {
      if (!record.disabled.has(name)) added.push({ name, source: fingerprint.source });
    } else if (!record.disabled.has(name) && before.hash !== fingerprint.hash) {
      changed.push({ name, source: fingerprint.source });
    }
  }
  for (const [name, before] of record.servers) {
    if (!record.disabled.has(name) && !current.has(name)) removed.push({ name, source: before.source });
  }

  const differences = [...added, ...changed, ...removed];
  return {
    session_id: session.sessionId,
    cwd: record.cwd,
    status: session.status,
    state: differences.length === 0 ? 'current' : 'stale',
    added: added.map((item) => item.name),
    changed: changed.map((item) => item.name),
    removed: removed.map((item) => item.name),
    restartable: [...added, ...changed].some((item) => RESTARTABLE_SOURCES.has(item.source)),
    plugins_only: differences.length > 0 && differences.every((item) => item.source === 'plugin'),
  };
}

/** The servers a directory loads now, with the Claude config of its config directory. A file that cannot be read goes to onUnreadable. */
function configuredServersOf(cwd: string, configDir: string, onUnreadable: () => void): Map<string, ConfiguredServer> {
  return configuredServers({
    projectDir: cwd,
    configDir,
    claudeConfigPath: getClaudeMcpConfigPath(configDir),
    warn: (message) => console.error(chalk.yellow(`Warning: ${message}`)),
    onUnreadable,
  });
}

function evaluateSession(session: HostSession): McpStaleSession {
  const record = readRecord(session.sessionId);
  if (record === null) return unknownSession(session, session.cwd);
  // A clear copies the record of its own host process only: a clear record that another process wrote is not this session's list.
  if (record.source === 'clear' && record.hostPid !== session.pid) return unknownSession(session, record.cwd);
  // A startup record written after the start is the hook's own delay, so it is not judged as late. A clear written before
  // the start copies the record of the session it replaces, which is older, so it is not judged as early.
  if (session.startedAt !== null) {
    const offset = Date.parse(record.recordedAt) - session.startedAt;
    const late = record.source !== 'startup' && offset > START_SLACK_MS;
    const early = record.source !== 'clear' && offset < -START_SLACK_MS;
    if (late || early) return unknownSession(session, record.cwd);
  }
  // A directory that no longer exists has no config to compare with.
  if (!existsSync(record.cwd)) return unknownSession(session, record.cwd);
  let unreadable = false;
  try {
    const configured = configuredServersOf(record.cwd, record.configDir ?? getClaudeConfigDir(), () => {
      unreadable = true;
    });
    // A server whose file cannot be read is missing from the list, which is not a removal: the list cannot be compared.
    if (unreadable) return unknownSession(session, record.cwd);
    const current = new Map(Object.entries(mcpFingerprint(enabledServersOf(configured))));
    return diffSession(session, record, current);
  } catch {
    // The config cannot be read now, so the list cannot be compared: unknown, not stale.
    return unknownSession(session, record.cwd);
  }
}

/** Every session with a live pid, compared with the record of its start. Read-only; off unless OMC_MCP_LIST_RECORD=1. */
export async function findStaleSessions(env: NodeJS.ProcessEnv): Promise<McpStaleResult> {
  if (env.OMC_MCP_LIST_RECORD !== '1') return { host: 'recording-off', sessions: [] };
  const read = await readHostRows(env);
  if (read.host !== 'ok') return { host: read.host, sessions: [] };
  return { host: 'ok', sessions: liveSessionsOf(read.rows).map(evaluateSession) };
}

function exitCodeOf(host: McpStaleHost, staleCount: number): number {
  if (host === 'recording-off') return 0;
  if (host !== 'ok') return 2;
  return staleCount > 0 ? 1 : 0;
}

/** One line per stale session: short id, directory, status, the changes (+added ~changed -removed) and the plugin hint. */
function lineOf(session: McpStaleSession): string {
  const changes = [
    ...session.added.map((name) => `+${name}`),
    ...session.changed.map((name) => `~${name}`),
    ...session.removed.map((name) => `-${name}`),
  ];
  const hint = session.plugins_only ? '; /reload-plugins does not clear it: the list is compared with the start of the session' : '';
  return `  ${session.session_id.slice(0, 4)}...  ${session.cwd ?? '-'}  ${session.status ?? '-'}  ${changes.join(' ')}${hint}`;
}

function printHuman(result: McpStaleResult): void {
  if (result.host === 'recording-off') {
    console.log('MCP list recording is off (set OMC_MCP_LIST_RECORD=1 to record the server list of each session at its start). No session was checked.');
    return;
  }
  if (result.host === 'timeout') {
    console.error(`Claude Code did not list its sessions within ${HOST_READ_TIMEOUT_MS / 1000} s. No session was checked.`);
    return;
  }
  if (result.host === 'unavailable') {
    console.error('Could not read the sessions of Claude Code (claude agents). No session was checked.');
    return;
  }
  const stale = result.sessions.filter((session) => session.state === 'stale');
  if (stale.length === 0) {
    console.log('No open session has an old MCP server list.');
  } else {
    const noun = stale.length === 1 ? 'session may' : 'sessions may';
    console.log(`${stale.length} open ${noun} have an old MCP server list (compared with their start):`);
    for (const session of stale) console.log(lineOf(session));
  }
  const unknown = result.sessions.filter((session) => session.state === 'unknown').length;
  if (unknown > 0) {
    console.log(`${unknown} open ${unknown === 1 ? 'session' : 'sessions'} cannot be compared: no usable record of its start, or its config cannot be read now.`);
  }
}

/** Prints the stale sessions (or all sessions as JSON) and returns the exit code: 1 when a session is stale, 2 when the host did not answer. */
export async function runMcpStale(options: McpStaleOptions): Promise<number> {
  const result = await findStaleSessions(process.env);
  const staleCount = result.sessions.filter((session) => session.state === 'stale').length;
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printHuman(result);
  }
  return exitCodeOf(result.host, staleCount);
}

/** Registers the stale subcommand on the `omc mcp` group. */
export function addMcpStaleCommand(mcp: Command): void {
  mcp
    .command('stale')
    .description('List the open sessions whose MCP server list differs from the list they started with (reads only; needs OMC_MCP_LIST_RECORD=1)')
    .option('--json', 'Print every session as JSON, with its state and the names that differ')
    .action(async (options: McpStaleOptions) => {
      process.exitCode = await runMcpStale(options);
    });
}
