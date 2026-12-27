// On-request session handoff (on by default; OMC_HANDOFF=0 turns it off). A successful Write or Edit of the handoff file, which is HANDOFF.md
// directly in the session's working directory, records a marker in the
// state root (state/handoff-pending.json): the file path, the sha256 of its content, the time, the source session, the host
// process and the boot id. A later SessionStart with source "clear" in the same host process injects the file once, when the
// marker is under 60 minutes old, the file is unchanged and the host and boot match. The injection is claimed by a takeover
// line appended to the file and by claimed_by in the marker. Other sources (startup, resume, compact) do nothing here.
//
// The host process is OMC_SESSION_OWNER_PID (set by scripts/run.cjs to the host), or the parent process when it is not set.
import { createHash } from 'crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'fs';
import { dirname, isAbsolute, join, resolve } from 'path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { isHandoffFileName, takeoverMarker } from './jev-handoff.mjs';

const MARKER_FILE = 'handoff-pending.json';
const CLAIM_MAX_AGE_MS = 60 * 60 * 1000;
const FULL_BLOCK_MAX_CHARS = 2500;
const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';

export function handoffEnabled(env = process.env) {
  return env.OMC_HANDOFF !== '0';
}

export function handoffMarkerPath(omcRoot) {
  return join(omcRoot, 'state', MARKER_FILE);
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function readBootId() {
  try {
    return readFileSync(BOOT_ID_PATH, 'utf-8').trim() || undefined;
  } catch {
    return undefined;
  }
}

function hostIdentity(env, parentPid) {
  const configured = Number(env.OMC_SESSION_OWNER_PID);
  return {
    host_pid: Number.isSafeInteger(configured) && configured > 1 ? configured : parentPid,
    boot_id: readBootId(),
  };
}

function readMarker(markerPath) {
  try {
    const marker = JSON.parse(readFileSync(markerPath, 'utf-8'));
    return marker && typeof marker === 'object' ? marker : null;
  } catch {
    return null;
  }
}

// The PostToolUse side: a successful write of the handoff file records the marker. Returns true when it was recorded.
export function recordHandoffWrite(omcRoot, { sessionId, directory, filePath, env = process.env, parentPid = process.ppid }) {
  if (!handoffEnabled(env) || !sessionId || !isHandoffFileName(filePath, env)) return false;
  const path = resolve(directory, filePath);
  // Only the handoff file of the working directory. A HANDOFF.md in a subdirectory (project docs) is never recorded or claimed.
  if (dirname(path) !== resolve(directory)) return false;
  let content;
  try {
    content = readFileSync(path);
  } catch {
    return false;
  }
  const { host_pid, boot_id } = hostIdentity(env, parentPid);
  mkdirSync(join(omcRoot, 'state'), { recursive: true });
  atomicWriteFileSync(handoffMarkerPath(omcRoot), `${JSON.stringify({
    path,
    sha256: sha256(content),
    created_at: new Date().toISOString(),
    source_session_id: sessionId,
    host_pid,
    boot_id,
    claimed_by: null,
  }, null, 2)}\n`);
  return true;
}

// The handoff block: the path and the content, cut to FULL_BLOCK_MAX_CHARS. A longer file keeps its headings and its beginning.
function fullHandoffText(path, content) {
  const open = `<handoff-context path="${path.replaceAll('"', '&quot;')}">`;
  const close = '</handoff-context>';
  const head = `${open}\nHandoff file: ${path}\n\n`;
  const available = FULL_BLOCK_MAX_CHARS - head.length - close.length - 1;
  if (available <= 0) return '';
  const safe = content.replaceAll('</handoff-context', '<\\/handoff-context');
  let body = safe;
  if (safe.length > available) {
    const headings = safe.split('\n').filter((line) => /^#{1,6}\s/.test(line)).join('\n');
    body = `${headings ? `${headings}\n[...]\n` : ''}${safe}`.slice(0, available);
  }
  return `${head}${body}\n${close}`;
}

function shortHandoffText(path) {
  return `<handoff-context path="${path.replaceAll('"', '&quot;')}">Handoff file: ${path}. Read it before you continue the previous session's work.</handoff-context>`;
}

// The SessionStart side. Returns null (nothing to do), { block: null, notice } (a changed file: one systemMessage line), or
// { block, notice: null } where block is a start block for fitStartBlocks; its commit() claims the handoff.
export function prepareHandoffClaim(omcRoot, directory, data) {
  const env = process.env;
  const sessionId = data?.session_id || data?.sessionId || '';
  if (!handoffEnabled(env) || data?.source !== 'clear' || !sessionId) return null;
  const markerPath = handoffMarkerPath(omcRoot);
  const marker = readMarker(markerPath);
  // The marker is state, not input: only the handoff file itself can be appended to, never another path it names.
  if (!marker || typeof marker.path !== 'string' || !isAbsolute(marker.path) || marker.claimed_by) return null;
  if (!isHandoffFileName(marker.path, env) || dirname(marker.path) !== resolve(directory)) return null;
  const age = Date.now() - Date.parse(marker.created_at);
  if (!Number.isFinite(age) || age < 0 || age > CLAIM_MAX_AGE_MS) return null;
  const host = hostIdentity(env, process.ppid);
  if (marker.host_pid !== host.host_pid || marker.boot_id !== host.boot_id) return null;

  let content = null;
  try {
    content = readFileSync(marker.path);
  } catch {
    content = null;
  }
  if (content === null || sha256(content) !== marker.sha256) {
    return {
      block: null,
      notice: `[OMC HANDOFF] ${marker.path} changed after the handoff was recorded, so it was not loaded. Write the handoff again if it is still current.`,
    };
  }

  const claim = { path: marker.path, markerPath, marker, sessionId };
  return {
    block: {
      id: 'handoff',
      full: fullHandoffText(marker.path, content.toString('utf-8')),
      short: shortHandoffText(marker.path),
      commit: () => commitHandoffClaim(claim),
    },
    notice: null,
  };
}

// Claims the handoff once its block is in the context: the takeover line goes to the file and claimed_by to the marker.
export function commitHandoffClaim(claim) {
  try {
    const current = readFileSync(claim.path, 'utf-8');
    const separator = current === '' || current.endsWith('\n') ? '' : '\n';
    appendFileSync(claim.path, `${separator}${takeoverMarker()} ${claim.sessionId} ${new Date().toISOString()}\n`);
    atomicWriteFileSync(claim.markerPath, `${JSON.stringify({ ...claim.marker, claimed_by: claim.sessionId }, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}
