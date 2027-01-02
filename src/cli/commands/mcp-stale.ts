/**
 * `omc mcp stale` - the open sessions whose MCP server list differs from the list they started with.
 *
 * Read-only unless --restart is given: it reads the session rows of `claude agents --json --all`, the records SessionStart
 * writes under mcp-lists (only when OMC_MCP_LIST_RECORD=1) and the config files. It prints server names and hashes only, never
 * env or header values. --restart closes the idle stale sessions and starts them again with their conversation (see
 * mcp-stale-restart.ts). Its manual resume command shows the CLAUDE_CONFIG_DIR path and the flags it keeps, never the JSON
 * given to --settings.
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
import { restartStaleSessions, type RestartCandidate, type RestartResult } from '../mcp-stale-restart.js';

const HOST_MAX_BUFFER = 8 * 1024 * 1024;
const RECORDS_DIR = 'mcp-lists';
const RECORD_SCHEMA = 1;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A record written this far before the start of its process, or after it, does not hold the list of that start, except the two cases in evaluateSession. */
const START_SLACK_MS = 120_000;
/** Platforms where `--restart` works; the hint to use it is shown only there. */
const RESTART_PLATFORMS = new Set(['linux', 'darwin']);
const RESTART_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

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
  restart?: boolean;
  dryRun?: boolean;
}

interface HostRead {
  host: 'ok' | 'unavailable' | 'timeout';
  rows: unknown[];
}

interface HostSession {
  sessionId: string;
  pid: number;
  cwd: string | null;
  kind: string | null;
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
  tmuxPane: string | null;
  tmuxSocket: string | null;
  configDir: string | null;
  /** Null when the record has no list of variable names: the names the session started with are unknown. */
  envNames: string[] | null;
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
      kind: textOf(row.kind),
      status: textOf(row.status),
      startedAt: timeOf(row.startedAt),
    });
  }
  return sessions;
}

/** The strings of a JSON array; null when the value is absent or is not an array of strings, which is an unknown list. */
function stringsOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const strings: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    strings.push(item);
  }
  return strings;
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
  const {
    cwd,
    source,
    recorded_at: recordedAt,
    host_pid: hostPid,
    tmux_pane: tmuxPane,
    tmux_socket: tmuxSocket,
    servers,
    disabled,
  } = parsed;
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
    tmuxPane: typeof tmuxPane === 'string' ? tmuxPane : null,
    tmuxSocket: typeof tmuxSocket === 'string' ? tmuxSocket : null,
    configDir,
    envNames: stringsOf(parsed.env_names),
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

function evaluateSession(session: HostSession, record: McpListRecord | null): McpStaleSession {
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

/** An open session with its host row and the record of its start; `view` is what `omc mcp stale` prints. */
interface OpenSession {
  session: HostSession;
  record: McpListRecord | null;
  view: McpStaleSession;
}

interface OpenSessions {
  host: McpStaleHost;
  entries: OpenSession[];
}

/** Every session with a live pid, compared with the record of its start. Read-only; off unless OMC_MCP_LIST_RECORD=1. */
async function collectOpenSessions(env: NodeJS.ProcessEnv): Promise<OpenSessions> {
  if (env.OMC_MCP_LIST_RECORD !== '1') return { host: 'recording-off', entries: [] };
  const read = await readHostRows(env);
  if (read.host !== 'ok') return { host: read.host, entries: [] };
  const entries = liveSessionsOf(read.rows).map((session): OpenSession => {
    const record = readRecord(session.sessionId);
    return { session, record, view: evaluateSession(session, record) };
  });
  return { host: 'ok', entries };
}

/** Every session with a live pid, compared with the record of its start. Read-only; off unless OMC_MCP_LIST_RECORD=1. */
export async function findStaleSessions(env: NodeJS.ProcessEnv): Promise<McpStaleResult> {
  const open = await collectOpenSessions(env);
  return { host: open.host, sessions: open.entries.map((entry) => entry.view) };
}

/** The stale sessions with a record, for the restart. Sessions that share a pane are told apart there, from the host's rows. */
function restartCandidatesOf(entries: OpenSession[]): RestartCandidate[] {
  return entries.flatMap(({ session, record, view }): RestartCandidate[] => {
    if (record === null || view.state !== 'stale') return [];
    return [{
      sessionId: session.sessionId,
      pid: session.pid,
      cwd: record.cwd,
      status: session.status,
      kind: session.kind,
      restartable: view.restartable,
      pluginsOnly: view.plugins_only,
      tmuxPane: record.tmuxPane,
      tmuxSocket: record.tmuxSocket,
      configDir: record.configDir,
      envNames: record.envNames,
    }];
  });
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

function printHuman(result: McpStaleResult, showHint: boolean): void {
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
    if (showHint && stale.some((session) => session.restartable) && RESTART_PLATFORMS.has(process.platform)) {
      console.log('Run omc mcp stale --restart to restart the idle ones with the same conversation.');
      console.log('If you already reconnected a changed server in /mcp, that session is up to date.');
    }
  }
  const unknown = result.sessions.filter((session) => session.state === 'unknown').length;
  if (unknown > 0) {
    console.log(`${unknown} open ${unknown === 1 ? 'session' : 'sessions'} cannot be compared: no usable record of its start, or its config cannot be read now.`);
  }
}

/**
 * Runs a restart that an interrupt stops before the next session: the first SIGINT, SIGTERM or SIGHUP aborts the signal, and
 * the sessions in progress finish their restart. The first signal removes the listeners of all three, so a second signal of
 * any of them ends the process as usual.
 */
async function withStopOnSignal<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const stop = (): void => {
    for (const name of RESTART_SIGNALS) process.removeListener(name, stop);
    controller.abort();
    process.stderr.write('omc: stopping: no other session is restarted; the sessions in progress finish their restart\n');
  };
  for (const name of RESTART_SIGNALS) process.on(name, stop);
  try {
    return await run(controller.signal);
  } finally {
    for (const name of RESTART_SIGNALS) process.removeListener(name, stop);
  }
}

/** The label of a result; a non-empty reason follows it after a colon. The reason names variables, never their values. */
function labelOf(item: RestartResult): string {
  const withReason = (label: string): string => (item.reason === '' ? label : `${label}: ${item.reason}`);
  if (item.outcome === 'restarted') return withReason('restarted');
  if (item.outcome === 'would-restart') return withReason('would restart');
  if (item.outcome === 'skipped') return `skipped: ${item.reason}`;
  return item.reason;
}

function printRestarts(results: RestartResult[], dryRun: boolean): void {
  if (results.length === 0) return;
  console.log(dryRun ? 'Dry run: no key was sent to any pane.' : 'Restart:');
  for (const item of results) {
    console.log(`  ${item.session_id.slice(0, 4)}...  ${item.pane ?? '-'}  ${labelOf(item)}`);
  }
}

/**
 * Prints the stale sessions (or all sessions as JSON) and returns the exit code: 1 when a session is stale, 2 when the host
 * did not answer or --dry-run was given without --restart. With --restart the restart results follow, and the code is 1 when a
 * restart was not confirmed.
 */
export async function runMcpStale(options: McpStaleOptions): Promise<number> {
  if (options.dryRun && !options.restart) {
    console.error('--dry-run needs --restart: it lists what --restart would restart and sends no key.');
    return 2;
  }
  const open = await collectOpenSessions(process.env);
  const result: McpStaleResult = { host: open.host, sessions: open.entries.map((entry) => entry.view) };
  if (!options.restart) {
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printHuman(result, true);
    }
    return exitCodeOf(result.host, result.sessions.filter((session) => session.state === 'stale').length);
  }
  const dryRun = options.dryRun === true;
  const restarts = open.host === 'ok'
    ? await withStopOnSignal((signal) => restartStaleSessions(restartCandidatesOf(open.entries), { dryRun, env: process.env, signal }))
    : [];
  if (options.json) {
    console.log(JSON.stringify({ ...result, restart: restarts }, null, 2));
  } else {
    printHuman(result, false);
    printRestarts(restarts, dryRun);
  }
  if (open.host !== 'ok') return exitCodeOf(open.host, 0);
  return restarts.some((item) => item.outcome === 'not-restarted' || item.outcome === 'left') ? 1 : 0;
}

/**
 * The report after a change to the server list (`omc mcp add`, `share`, `unshare`): the stale sessions, in the lines of
 * `omc mcp stale`. It prints nothing while the recording is off and when no session is stale. A failure is printed and never
 * thrown, so it does not change the exit code of the command that printed the report.
 */
export async function printOpenSessionsReport(): Promise<void> {
  try {
    const result = await findStaleSessions(process.env);
    if (result.host === 'recording-off') return;
    if (result.host === 'ok' && !result.sessions.some((session) => session.state === 'stale')) return;
    printHuman(result, true);
  } catch (error) {
    console.error(chalk.yellow(`Open sessions were not checked: ${error instanceof Error ? error.message : String(error)}`));
  }
}

/** Registers the stale subcommand on the `omc mcp` group. */
export function addMcpStaleCommand(mcp: Command): void {
  mcp
    .command('stale')
    .description('List the open sessions whose MCP server list differs from the list they started with (needs OMC_MCP_LIST_RECORD=1)')
    .option('--json', 'Print every session as JSON, with its state and the names that differ')
    .option('--restart', 'Restart the idle stale sessions with the same conversation, in their tmux panes')
    .option('--dry-run', 'With --restart: list what would be restarted and send no key to any pane')
    .action(async (options: McpStaleOptions) => {
      process.exitCode = await runMcpStale(options);
    });
}
