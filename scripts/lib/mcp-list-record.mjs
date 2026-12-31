/* global process */
/**
 * The MCP server list a session started with (ESM).
 *
 * SessionStart writes {OMC state}/mcp-lists/<session>.json: one fingerprint per server, never its values. A later check
 * compares the fingerprints of a live session with the servers configured now. Nothing is written unless
 * OMC_MCP_LIST_RECORD=1. A compact keeps the record as it is; a clear copies the record of the session it replaces.
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';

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
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort() : [];
}

// Only the endpoint is hashed: the user, password, query and fragment of a URL can carry credentials. An unreadable URL is null.
function endpointOf(value) {
  if (typeof value !== 'string') return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.href;
}

/**
 * One fingerprint per server: `hash` is 16 hex characters of the sha256 of the server's type, command, args, endpoint,
 * env and header names, and source; `source` is kept as given. Values of env and headers are never hashed.
 */
export function mcpFingerprint(servers) {
  const entries = Object.keys(servers ?? {})
    .sort()
    .map((name) => {
      const entry = servers[name];
      if (!SERVER_SOURCES.has(entry?.source)) throw new TypeError(`unknown MCP server source for ${name}`);
      const config = entry.config !== null && typeof entry.config === 'object' ? entry.config : {};
      // The keys are written in sorted order, so the JSON text is canonical.
      const canonical = JSON.stringify({
        args: config.args ?? null,
        command: config.command ?? null,
        envNames: namesOf(config.env),
        headerNames: namesOf(config.headers),
        source: entry.source,
        type: config.type ?? null,
        url: endpointOf(config.url),
      });
      const hash = createHash('sha256').update(canonical).digest('hex').slice(0, HASH_LENGTH);
      return [name, { hash, source: entry.source }];
    });
  return Object.fromEntries(entries);
}

function disabledNames(value) {
  return Array.isArray(value) ? [...new Set(value.filter((name) => typeof name === 'string'))].sort() : [];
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
      parsed.servers !== null &&
      typeof parsed.servers === 'object' &&
      Array.isArray(parsed.disabled);
    return valid ? parsed : null;
  } catch {
    return null;
  }
}

// The newest record of another session on the same tmux pane, socket and working directory: the list a clear carries over.
function latestRecordOfSameTarget({ sessionId, cwd, tmuxPane, tmuxSocket }) {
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
    if (!record || record.cwd !== cwd || record.tmux_pane !== tmuxPane || record.tmux_socket !== tmuxSocket) continue;
    const recordedMs = Date.parse(record.recorded_at);
    if (Number.isNaN(recordedMs) || recordedMs <= latestMs) continue;
    latest = record;
    latestMs = recordedMs;
  }
  return latest;
}

// The record time, or the file time when the record does not hold a readable one.
function recordedMsOf(path) {
  try {
    const recorded = Date.parse(JSON.parse(readFileSync(path, 'utf-8'))?.recorded_at);
    if (!Number.isNaN(recorded)) return recorded;
  } catch {
    // Unreadable content: judged by the file time below.
  }
  try {
    return statSync(path).mtimeMs;
  } catch {
    return NaN;
  }
}

// Removes records older than the retention period, at most CLEANUP_LIMIT per call. The record of the session being written is kept.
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
    if (!(nowMs - recordedMsOf(path) > RETENTION_MS)) continue;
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
 * the same tmux pane, socket and working directory. `servers` holds the configured servers ({ config, source }) and
 * `disabled` the names switched off at this moment; a clear ignores both and copies them from the earlier record.
 * Throws on an unknown source or a server with an unknown source, and on I/O errors.
 */
export function recordMcpList({
  sessionId,
  source,
  cwd,
  tmuxPane = null,
  tmuxSocket = null,
  configDir = null,
  servers = {},
  disabled = [],
  now = Date.now(),
}) {
  if (process.env.OMC_MCP_LIST_RECORD !== '1') return false;
  if (!RECORD_SOURCES.has(source)) throw new TypeError(`unknown MCP list record source: ${source}`);
  if (source === 'compact') return false;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return false;

  let body;
  if (source === 'clear') {
    if (tmuxPane === null) return false;
    const previous = latestRecordOfSameTarget({ sessionId, cwd, tmuxPane, tmuxSocket });
    if (!previous) return false;
    body = { servers: previous.servers, disabled: previous.disabled, recordedAt: previous.recorded_at };
  } else {
    body = { servers: mcpFingerprint(servers), disabled: disabledNames(disabled), recordedAt: new Date(now).toISOString() };
  }

  const record = {
    schema: SCHEMA_VERSION,
    session_id: sessionId,
    cwd,
    recorded_at: body.recordedAt,
    source,
    tmux_pane: tmuxPane,
    tmux_socket: tmuxSocket,
    config_dir: configDir,
    servers: body.servers,
    disabled: body.disabled,
  };
  atomicWriteFileSync(join(recordsDir(), `${sessionId}.json`), `${JSON.stringify(record, null, 2)}\n`);
  removeOldRecords(sessionId, now);
  return true;
}
