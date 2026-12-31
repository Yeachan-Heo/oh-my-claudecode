/* global process */
/**
 * The MCP server list a session started with (ESM).
 *
 * SessionStart writes {OMC state}/mcp-lists/<session>.json: one fingerprint per server, never its values. A later check
 * compares the fingerprints of a live session with the servers configured now. Nothing is written unless
 * OMC_MCP_LIST_RECORD=1. A compact keeps the record as it is; a clear copies the record of the session it replaces, and
 * only a record written by the same host process (hostPid), so a claude -p started from the same pane does not count.
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';
import { isRecord } from './mcp-config.mjs';

const RECORDS_DIR = 'mcp-lists';
const SCHEMA_VERSION = 1;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_FILE = /^[A-Za-z0-9_-]{1,128}\.json$/;
const SERVER_SOURCES = new Set(['user', 'local', 'project', 'plugin']);
const RECORD_SOURCES = new Set(['startup', 'resume', 'compact', 'clear']);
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
      parsed.servers !== null &&
      typeof parsed.servers === 'object' &&
      Array.isArray(parsed.disabled);
    return valid ? parsed : null;
  } catch {
    return null;
  }
}

// The newest record of another session on the same tmux pane, socket, working directory and host process: the list a clear carries over.
function latestRecordOfSameTarget({ sessionId, cwd, tmuxPane, tmuxSocket, hostPid }) {
  let names;
  try {
    names = readdirSync(recordsDir());
  } catch {
    return null;
  }
  let latest = null;
  let latestMs = -Infinity;
  for (const name of names) {
    if (!SESSION_FILE.test(name) || name === `${sessionId}.json`) continue;
    const record = readRecord(join(recordsDir(), name));
    if (
      !record ||
      record.cwd !== cwd ||
      record.tmux_pane !== tmuxPane ||
      record.tmux_socket !== tmuxSocket ||
      record.host_pid !== hostPid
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
// not recorded_at: a clear copies the recorded_at of the session it replaces, and that time can be older. The record of the
// session being written is kept.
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
 * (OMC_MCP_LIST_RECORD is not 1), the source is compact, the session id is malformed, or a clear has no earlier record on
 * the same tmux pane, socket, working directory and host process (or has no tmux pane or host process). `servers` is the
 * Map that configuredServers returns; `disabled` is the names of its servers marked disabled. A clear ignores `servers` and
 * copies servers, disabled and recorded_at from the earlier record. Throws on an unknown source, on an invalid `servers`
 * value, and on I/O errors.
 */
export function recordMcpList({
  sessionId,
  source,
  cwd,
  tmuxPane = null,
  tmuxSocket = null,
  hostPid = null,
  configDir = null,
  servers = new Map(),
  now = Date.now(),
}) {
  if (process.env.OMC_MCP_LIST_RECORD !== '1') return false;
  if (!RECORD_SOURCES.has(source)) throw new TypeError(`unknown MCP list record source: ${source}`);
  if (source === 'compact') return false;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return false;

  let body;
  if (source === 'clear') {
    if (tmuxPane === null || hostPid === null) return false;
    const previous = latestRecordOfSameTarget({ sessionId, cwd, tmuxPane, tmuxSocket, hostPid });
    if (!previous) return false;
    body = { servers: previous.servers, disabled: previous.disabled, recordedAt: previous.recorded_at };
  } else {
    const fingerprints = mcpFingerprint(servers);
    body = { servers: fingerprints, disabled: disabledNamesOf(servers), recordedAt: new Date(now).toISOString() };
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
    config_dir: configDir,
    servers: body.servers,
    disabled: body.disabled,
  };
  atomicWriteFileSync(join(recordsDir(), `${sessionId}.json`), `${JSON.stringify(record, null, 2)}\n`);
  removeOldRecords(sessionId, now);
  return true;
}
