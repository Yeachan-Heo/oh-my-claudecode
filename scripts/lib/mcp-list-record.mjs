/* global process */
/**
 * The MCP server list a session started with (ESM).
 *
 * SessionStart writes {OMC state}/mcp-lists/<session>.json: one fingerprint per server and the names of the environment
 * variables, never any values. A later check compares the fingerprints of a live session with the servers configured now.
 * Nothing is written unless OMC_MCP_LIST_RECORD=1. A compact keeps the record as it is. A resume, fork or clear copies the record of the same host
 * process (hostPid, its start identity and the working directory): the servers that process is connected to are the ones
 * it started with. A process with no such record writes the current list. A clear also needs the same tmux pane and socket.
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';
import { isRecord } from './mcp-config.mjs';
import { processStartIdentity } from './state-lock.mjs';

const RECORDS_DIR = 'mcp-lists';
const SCHEMA_VERSION = 1;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_FILE = /^[A-Za-z0-9_-]{1,128}\.json$/;
const SERVER_SOURCES = new Set(['user', 'local', 'project', 'plugin']);
const RECORD_SOURCES = new Set(['startup', 'resume', 'fork', 'compact', 'clear']);
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const CLEANUP_LIMIT = 100;
const HASH_LENGTH = 16;

function namesOf(value) {
  return isRecord(value) ? Object.keys(value).sort() : [];
}

// Only the endpoint is hashed: the user, password, query and fragment of a URL can carry credentials. A URL that does not
// parse yet, such as ${API_BASE_URL}/mcp, is hashed as text without its query, fragment and userinfo.
function endpointOf(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return value.replace(/[?#].*$/s, '').replace(/\/\/[^/?#]*@/, '//');
  }
}

/**
 * One fingerprint per server, keyed by server name. `servers` is the Map that configuredServers returns. `hash` is 16 hex
 * characters of the sha256 of the server's type, command, args, endpoint, env and header names, and source; `source` is
 * kept as given. Values of env and headers are never hashed. Throws on any other value, on a server without an object
 * entry, and on an unknown source.
 */
export function mcpFingerprint(servers) {
  if (!(servers instanceof Map)) throw new TypeError('servers must be the Map that configuredServers returns');
  const entries = [...servers.keys()]
    .sort()
    .map((name) => {
      const { entry, source } = servers.get(name);
      if (!SERVER_SOURCES.has(source)) throw new TypeError(`unknown MCP server source for ${name}`);
      if (!isRecord(entry)) throw new TypeError(`MCP server ${name} has no object entry`);
      // The keys are written in sorted order, so the JSON text is canonical.
      const canonical = JSON.stringify({
        args: entry.args ?? null,
        command: entry.command ?? null,
        envNames: namesOf(entry.env),
        headerNames: namesOf(entry.headers),
        source,
        type: entry.type ?? null,
        url: endpointOf(entry.url),
      });
      const hash = createHash('sha256').update(canonical).digest('hex').slice(0, HASH_LENGTH);
      return [name, { hash, source }];
    });
  return Object.fromEntries(entries);
}

// The names of the servers configuredServers marks as turned off, sorted.
function disabledNamesOf(servers) {
  return [...servers.keys()].filter((name) => servers.get(name).disabled === true).sort();
}

function recordsDir() {
  return getGlobalOmcStatePath(RECORDS_DIR);
}

// A record that does not have the expected shape is not a record of this kind: it is never copied or counted.
function readRecord(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8'));
    const valid =
      parsed?.schema === SCHEMA_VERSION &&
      typeof parsed.recorded_at === 'string' &&
      (parsed.host_pid === null || Number.isInteger(parsed.host_pid)) &&
      (parsed.host_start === null || typeof parsed.host_start === 'string') &&
      parsed.servers !== null &&
      typeof parsed.servers === 'object' &&
      Array.isArray(parsed.disabled);
    return valid ? parsed : null;
  } catch {
    return null;
  }
}

// The start identity of a host process, or null when it is unknown or the process is gone. A pid is reused after a restart, so
// the pid alone does not identify the process; its start time does (the identity the state locks use). On Windows the probe
// starts PowerShell and is bounded by `timeoutMs`; with no time left it identifies nothing.
function startIdentityOf(hostPid, timeoutMs) {
  if (hostPid === null) return null;
  const identity = processStartIdentity(hostPid, timeoutMs);
  return identity === null || identity === 'absent' ? null : identity;
}

// The newest record of the same host process in the same working directory, with the same start identity: the list a resume,
// fork or clear continues. `tmux` (a clear only) also requires the same pane and socket. Any session id counts, the own one too.
function latestRecordOfSameProcess({ cwd, hostPid, hostStart, tmux }) {
  if (hostStart === null) return null;
  let names;
  try {
    names = readdirSync(recordsDir());
  } catch {
    return null;
  }
  let latest = null;
  let latestMs = -Infinity;
  for (const name of names) {
    if (!SESSION_FILE.test(name)) continue;
    const record = readRecord(join(recordsDir(), name));
    if (
      !record ||
      record.cwd !== cwd ||
      record.host_pid !== hostPid ||
      record.host_start !== hostStart ||
      (tmux !== null && (record.tmux_pane !== tmux.pane || record.tmux_socket !== tmux.socket))
    ) {
      continue;
    }
    const recordedMs = Date.parse(record.recorded_at);
    if (Number.isNaN(recordedMs) || recordedMs <= latestMs) continue;
    latest = record;
    latestMs = recordedMs;
  }
  return latest;
}

// Removes records whose file is older than the retention period, at most CLEANUP_LIMIT per call. The file time is the age,
// not recorded_at: a resume, fork or clear copies the recorded_at of the record it continues, and that time can be older. The
// record of the session being written is kept.
function removeOldRecords(keepSessionId, nowMs) {
  let names;
  try {
    names = readdirSync(recordsDir());
  } catch {
    return;
  }
  let removed = 0;
  for (const name of names) {
    if (removed >= CLEANUP_LIMIT) break;
    if (!SESSION_FILE.test(name) || name === `${keepSessionId}.json`) continue;
    const path = join(recordsDir(), name);
    let modifiedMs;
    try {
      modifiedMs = statSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (!(nowMs - modifiedMs > RETENTION_MS)) continue;
    try {
      unlinkSync(path);
      removed += 1;
    } catch {
      // Already gone or not removable: the next call tries again.
    }
  }
}

/**
 * Writes {OMC state}/mcp-lists/<sessionId>.json and returns true, or returns false and writes nothing when recording is off
 * (OMC_MCP_LIST_RECORD is not 1), the source is compact, the session id is malformed, a clear has no tmux pane or host process,
 * a clear has no earlier record of the same host process, working directory, tmux pane and socket, or `servers` returns null.
 * `servers` is a function that returns the Map configuredServers returns, or null when the configuration cannot be read
 * completely. It is called only when nothing is carried over. `knownHostStart` is the start identity of the host process when the
 * caller has read it already (null: unknown); the probe does not run then and `identityTimeoutMs` is not used. Otherwise
 * `identityTimeoutMs` bounds the start identity probe of the host process. A resume, fork or clear with an earlier record of the same host process copies servers, disabled and recorded_at from
 * it and does not call `servers`; otherwise a resume or fork writes the current list. `env_names` is read from this process
 * in every case. Throws on an unknown source, on a `servers`
 * that is not a function, on a value it returns that is neither a Map nor null, and on I/O errors.
 */
export function recordMcpList({
  sessionId,
  source,
  cwd,
  tmuxPane = null,
  tmuxSocket = null,
  hostPid = null,
  configDir = null,
  servers = () => new Map(),
  knownHostStart,
  identityTimeoutMs = 3000,
  now = Date.now(),
}) {
  if (process.env.OMC_MCP_LIST_RECORD !== '1') return false;
  if (!RECORD_SOURCES.has(source)) throw new TypeError(`unknown MCP list record source: ${source}`);
  if (typeof servers !== 'function') throw new TypeError('servers must be a function that returns a Map or null');
  if (source === 'compact') return false;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return false;
  // A clear continues the record of its tmux pane and host process: without either there is nothing to continue, so no probe runs.
  if (source === 'clear' && (tmuxPane === null || hostPid === null)) return false;

  const hostStart = knownHostStart === undefined ? startIdentityOf(hostPid, identityTimeoutMs) : knownHostStart;
  // A resume, fork or clear continues the record of its host process when that process wrote one: its connections are to the
  // servers of that record, not to the ones configured now.
  let carried = null;
  if (source === 'clear') {
    carried = latestRecordOfSameProcess({ cwd, hostPid, hostStart, tmux: { pane: tmuxPane, socket: tmuxSocket } });
    if (!carried) return false;
  } else if (source === 'resume' || source === 'fork') {
    carried = latestRecordOfSameProcess({ cwd, hostPid, hostStart, tmux: null });
  }

  let body;
  if (carried) {
    body = { servers: carried.servers, disabled: carried.disabled, recordedAt: carried.recorded_at };
  } else {
    const current = servers();
    // null: the configuration is not read completely, so the current list is not a record of this session.
    if (current === null) return false;
    body = { servers: mcpFingerprint(current), disabled: disabledNamesOf(current), recordedAt: new Date(now).toISOString() };
  }

  const record = {
    schema: SCHEMA_VERSION,
    session_id: sessionId,
    cwd,
    recorded_at: body.recordedAt,
    source,
    tmux_pane: tmuxPane,
    tmux_socket: tmuxSocket,
    host_pid: hostPid,
    host_start: hostStart,
    config_dir: configDir,
    servers: body.servers,
    disabled: body.disabled,
    env_names: Object.keys(process.env).sort(),
  };
  atomicWriteFileSync(join(recordsDir(), `${sessionId}.json`), `${JSON.stringify(record, null, 2)}\n`);
  removeOldRecords(sessionId, now);
  return true;
}
