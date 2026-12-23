/* global process */
/**
 * MCP server health at session start (ESM).
 *
 * `claude mcp list` reports each configured server with its connection status. A refresh runs it in the project
 * directory and stores the result per directory. The SessionStart hook reads the stored result and never runs claude
 * itself (the hook budget is 5 s). The notice names only the servers that are not connected and that the model
 * cannot learn about from the host: the required ones, and every one when tool search is off.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';
import { stripLeadingUtf8Bom } from './utf8-bom.mjs';
import { isTruthyProviderFlag } from './provider-env-helpers.mjs';
import { findOnPath } from './browser-detect.mjs';
import { childEnv } from './windows-search.mjs';

// claude's own MCP startup limit is 30 s by default (MCP_TIMEOUT), so claude gives up on a slow server first and reports
// it as failed. This kill is only a backstop above that limit.
export const MCP_HEALTH_REFRESH_TIMEOUT_MS = 60_000;
export const MCP_HEALTH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// A record older than this is refreshed at the next session, and a refresh is started at most once per this interval.
export const MCP_HEALTH_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
export const MCP_HEALTH_NOTICE_MAX_BYTES = 600;

const KNOWN_STATUSES = new Set([
  'connected',
  'needs-auth',
  'failed',
  'pending-approval',
  'disabled',
  'blocked',
  'not-configured',
  'not-checked',
]);
// The status phrases that `claude mcp list` prints (symbols are not matched, only the words).
const STATUS_PHRASES = [
  // A server marked Connected whose tools failed to load is not usable: it is failed, so this phrase comes first.
  ['failed', /tools fetch failed/],
  ['connected', /\bConnected\b/],
  ['needs-auth', /Needs authentication/],
  ['failed', /Failed to connect/],
  ['pending-approval', /Pending approval/],
  ['disabled', /Disabled for this project/],
  ['blocked', /Blocked by enterprise managed policy/],
  ['not-configured', /Not configured/],
  ['not-checked', /Not checked/],
];
// A row starts with the server name, which ends at the first colon followed by whitespace. Names hold colons (plugin names)
// and spaces (claude.ai connectors such as "claude.ai Google Drive").
const ROW = /^(.+?):\s+(.*)$/;
// The progress line that `claude mcp list` prints before its rows.
const LIST_HEADER = /^Checking MCP server health\b/;
// The line that `claude mcp list` prints instead of rows when no server is configured (its exit status is 0).
const LIST_EMPTY = /^No MCP servers configured\b/;
// A row ends with ` - <status>`: the status is read from the text after the last separator only, not from the command or URL.
const STATUS_SEPARATOR = ' - ';
const NAME_LIMIT = 100;

/**
 * The project root of cwd: the nearest directory at or above it that holds `.git` or `.omc-workspace`, searched below the
 * home folder as SessionStart validates a workspace. The resolved cwd itself when there is none. The record and the claude
 * run both use this root, so a subdirectory and its repository root share one record.
 */
export function mcpProjectRoot(cwd) {
  const start = resolve(cwd);
  let home = null;
  try { home = homedir(); } catch { home = null; }
  let dir = start;
  while (!(home && dir === home)) {
    if (existsSync(join(dir, '.omc-workspace')) || existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

function digestOf(cwd) {
  return createHash('sha1').update(mcpProjectRoot(cwd)).digest('hex');
}

function healthPath(cwd) {
  return getGlobalOmcStatePath('mcp-health', `${digestOf(cwd)}.json`);
}

function attemptPath(cwd) {
  return getGlobalOmcStatePath('mcp-health', `${digestOf(cwd)}.attempt`);
}

/**
 * Reads `claude mcp list` text into [{name, status}]. A row without a recognised status after its last separator is
 * skipped: it is not a server row (or its status is unknown to the parser), so it is never named in the notice.
 */
export function parseMcpList(text) {
  const servers = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const row = ROW.exec(line.trim());
    if (!row) continue;
    const cut = row[2].lastIndexOf(STATUS_SEPARATOR);
    if (cut < 0) continue;
    const statusText = row[2].slice(cut + STATUS_SEPARATOR.length);
    const status = STATUS_PHRASES.find(([, pattern]) => pattern.test(statusText))?.[0];
    if (status) servers.push({ name: row[1], status });
  }
  return servers;
}

// True when the output holds anything beyond blank lines, the progress header and the empty-list line.
function hasListBody(text) {
  return String(text ?? '').split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    return trimmed !== '' && !LIST_HEADER.test(trimmed) && !LIST_EMPTY.test(trimmed);
  });
}

/**
 * The spawn attempts for `claude mcp list`, in order. On Windows a bare name is looked up in the current directory before
 * PATH, so claude.exe is run by its full path found on PATH only (findOnPath never reads the current directory). An npm
 * install puts claude.cmd on PATH, which spawn runs only through cmd.exe (src/cli/tmux-utils.ts reaches claude the same
 * way), so cmd.exe is the attempt after claude.exe, and the only one when claude.exe is not on PATH.
 */
export function mcpListCommands(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return [{ command: 'claude', args: ['mcp', 'list'], verbatim: false, viaShell: false }];
  const attempts = [];
  const exe = findOnPath('claude.exe', env);
  if (exe) attempts.push({ command: exe, args: ['mcp', 'list'], verbatim: false, viaShell: false });
  attempts.push({ command: env.COMSPEC || 'cmd.exe', args: ['/d', '/s', '/c', 'claude mcp list'], verbatim: true, viaShell: true });
  return attempts;
}

// claude gives up on a slow server after MCP_TIMEOUT; the spawnSync kill is only the backstop above that limit, so the
// limit handed to claude stays below the kill.
function mcpChildEnv(env) {
  const limit = MCP_HEALTH_REFRESH_TIMEOUT_MS - 10_000;
  const requested = Number(env.MCP_TIMEOUT);
  return { ...childEnv(env), MCP_TIMEOUT: String(requested > 0 ? Math.min(requested, limit) : 30_000) };
}

/**
 * Runs `claude mcp list` in the project root of cwd (see mcpProjectRoot) and stores the result. Returns the record, or
 * null when the list could not be read (no claude, a non-zero exit, a timeout, or output with text but no row the parser reads); nothing is stored then.
 * Blocking: call only from the detached refresh child or the doctor command.
 */
export function refreshMcpHealth(cwd, nowMs = Date.now()) {
  const root = mcpProjectRoot(cwd);
  let result = null;
  for (const list of mcpListCommands()) {
    // cmd.exe cannot run in a UNC directory: its output would come from another directory, so nothing is run or stored.
    if (list.viaShell && root.startsWith('\\')) return null;
    result = spawnSync(list.command, list.args, {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: MCP_HEALTH_REFRESH_TIMEOUT_MS,
      windowsHide: true,
      windowsVerbatimArguments: list.verbatim,
      env: mcpChildEnv(process.env),
    });
    if (result.error?.code !== 'ENOENT') break;
  }
  if (result.error || result.status !== 0) return null;
  const servers = parseMcpList(result.stdout);
  // Text without a parsed row means a list in a shape the parser does not read: storing it would report every required server as not listed.
  if (servers.length === 0 && hasListBody(result.stdout)) return null;
  const record = { checkedAt: new Date(nowMs).toISOString(), servers };
  atomicWriteFileSync(healthPath(cwd), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

/**
 * Starts a refresh for cwd: returns true, and records the start, unless the last start is younger than
 * MCP_HEALTH_REFRESH_INTERVAL_MS. A failed refresh stores nothing, so this start record is what stops the next session
 * from spawning again; it also stops parallel sessions from starting duplicate refreshes. Call it before spawning the refresh.
 */
export function claimMcpHealthRefresh(cwd, nowMs = Date.now()) {
  let lastMs = NaN;
  try {
    lastMs = Date.parse(readFileSync(attemptPath(cwd), 'utf-8').trim());
  } catch {
    // No refresh started yet.
  }
  const age = nowMs - lastMs;
  if (age >= 0 && age < MCP_HEALTH_REFRESH_INTERVAL_MS) return false;
  atomicWriteFileSync(attemptPath(cwd), `${new Date(nowMs).toISOString()}\n`);
  return true;
}

/** The stored record for cwd, or null when there is none, it is unreadable, or its check is older than maxAgeMs (or dated in the future). */
export function readMcpHealth(cwd, maxAgeMs = MCP_HEALTH_MAX_AGE_MS, nowMs = Date.now()) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(healthPath(cwd), 'utf-8'));
  } catch {
    return null;
  }
  const checkedMs = typeof parsed?.checkedAt === 'string' ? Date.parse(parsed.checkedAt) : NaN;
  const age = nowMs - checkedMs;
  if (!(age >= 0 && age <= maxAgeMs)) return null;
  const servers = Array.isArray(parsed.servers)
    ? parsed.servers.filter((server) => typeof server?.name === 'string' && KNOWN_STATUSES.has(server?.status))
    : [];
  return { checkedAt: parsed.checkedAt, servers };
}

/** The server names listed in `mcp.required` of the OMC config (an object, or null when it could not be read). */
export function requiredMcpServers(omcConfig) {
  const value = omcConfig?.mcp?.required;
  return Array.isArray(value) ? value.filter((name) => typeof name === 'string' && name !== '') : [];
}

/**
 * The server names listed in `mcp.required` of the OMC config file. A missing file means none. Throws with the path as the
 * message when the file cannot be read or parsed (a byte order mark is skipped), or when `mcp.required` is not a list of
 * names: a broken config is never read as an empty one.
 */
export function readRequiredServers(configPath) {
  let config;
  try {
    config = JSON.parse(stripLeadingUtf8Bom(readFileSync(configPath, 'utf-8')));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw new Error(configPath);
  }
  const required = config?.mcp?.required;
  if (required === undefined) return [];
  if (!Array.isArray(required) || required.some((name) => typeof name !== 'string' || name === '')) {
    throw new Error(configPath);
  }
  return required;
}

/** True when tool search is off, so the host does not report failed servers to the model (ENABLE_TOOL_SEARCH=false or the experimental-betas switch). */
export function toolSearchDisabled(env) {
  return env.ENABLE_TOOL_SEARCH === 'false' || isTruthyProviderFlag(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS);
}

// Names and statuses go into the hook output: keep them to plain ASCII, so that the byte cap is the length cap.
function plain(text, limit) {
  return String(text).replace(/[^A-Za-z0-9_.:@/ -]/g, '_').slice(0, limit);
}

/**
 * The notice for the model: the servers that are not connected and that need a note, or null when there are none.
 * A required server that the list does not name is "not listed". The notice holds names and statuses only, never
 * the commands, URLs or environment of a server, and it is cut to MCP_HEALTH_NOTICE_MAX_BYTES with a marker.
 */
export function mcpHealthNotice(health, { required = [], toolSearchOff = false } = {}) {
  const listed = new Map(health.servers.map((server) => [server.name, server.status]));
  const rows = [];
  for (const name of required) {
    const status = listed.get(name) ?? 'not listed';
    if (status !== 'connected') rows.push({ name, status, required: true });
  }
  if (toolSearchOff) {
    for (const server of health.servers) {
      if (server.status !== 'connected' && !required.includes(server.name)) {
        rows.push({ name: server.name, status: server.status, required: false });
      }
    }
  }
  if (rows.length === 0) return null;

  const lines = [
    '<system-reminder>',
    `[OMC] MCP servers not connected when last checked (${plain(health.checkedAt, 40)}, from claude mcp list):`,
  ];
  for (const row of rows) {
    lines.push(`- ${plain(row.name, NAME_LIMIT)}: ${plain(row.status, 40)}${row.required ? ' (required)' : ''}`);
  }
  if (rows.some((row) => row.required)) {
    lines.push('A required MCP server is not connected: do not assume its tools are available.');
  }
  if (rows.some((row) => !row.required)) {
    lines.push('Tool search is off, so the host does not report these failures to the model.');
  }
  lines.push('</system-reminder>');
  const text = lines.join('\n');
  if (text.length <= MCP_HEALTH_NOTICE_MAX_BYTES) return text;
  const cut = '\n[OMC] notice cut</system-reminder>';
  return `${text.slice(0, MCP_HEALTH_NOTICE_MAX_BYTES - cut.length)}${cut}`;
}
