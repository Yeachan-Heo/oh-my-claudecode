/**
 * Links a tmux pane to the Claude session that runs in it.
 *
 * The link comes from the SessionStart marker (`<omcRoot>/state/sessions/<id>/session-started.json`), which
 * records the pane in `tmux_pane` and the transcript in `transcript_path`. Before every key sent to a pane the
 * marker must still name the same session, and the pane pid must still be the one saved with the link.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmuxExec } from '../cli/tmux-utils.js';
import { currentBootId } from './state.js';

/** How long path B waits for the SessionStart marker of the session it started. */
export const SESSION_START_WAIT_MS = 30_000;

const SESSION_STARTED_MARKER_FILE = 'session-started.json';
const PANE_ID_PATTERN = /^%\d+$/;
const PANE_PID_PATTERN = /^\d+$/;
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

export interface SessionLink {
  paneId: string;
  panePid: string;
  /** The tmux server socket of the pane, or null for the default server. */
  tmuxSocket: string | null;
  sessionId: string;
  transcriptPath: string | null;
}

export type LinkResult = { ok: true; link: SessionLink } | { ok: false; reason: string };
export type LinkCheck = { ok: true } | { ok: false; reason: string };

interface StartMarker {
  sessionId: string;
  paneId: string | null;
  tmuxSocket: string | null;
  startedAt: string;
  bootId: string | null;
  transcriptPath: string | null;
}

/** A tmux socket path as the marker records it: absolute, without control characters. */
function socketOf(value: unknown): string | null {
  return typeof value === 'string' && value.startsWith('/') && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
}

/** The arguments of a tmux call on the server `socket`, or on the default server when there is none. */
function onSocket(socket: string | null | undefined, args: string[]): string[] {
  return socket ? ['-S', socket, ...args] : args;
}

function readStartMarkers(omcRoot: string): StartMarker[] {
  const sessionsDir = join(omcRoot, 'state', 'sessions');
  if (!existsSync(sessionsDir)) return [];
  const markers: StartMarker[] = [];
  for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const raw = JSON.parse(readFileSync(join(sessionsDir, entry.name, SESSION_STARTED_MARKER_FILE), 'utf-8')) as Record<string, unknown>;
      if (typeof raw.session_id !== 'string') continue;
      const tmuxSocket = socketOf(raw.tmux_socket);
      markers.push({
        sessionId: raw.session_id,
        // A pane id names a pane only together with the socket of its tmux server. A marker without a socket predates
        // the socket and names no pane, so it is never linked to the default server.
        paneId: tmuxSocket !== null && typeof raw.tmux_pane === 'string' && PANE_ID_PATTERN.test(raw.tmux_pane) ? raw.tmux_pane : null,
        tmuxSocket,
        startedAt: typeof raw.started_at === 'string' ? raw.started_at : '',
        bootId: typeof raw.boot_id === 'string' && raw.boot_id !== '' ? raw.boot_id : null,
        transcriptPath: typeof raw.transcript_path === 'string' ? raw.transcript_path : null,
      });
    } catch {
      // A missing or unreadable marker names no pane.
    }
  }
  return markers;
}

/**
 * The newest start marker that names the pane. A marker from another boot is never taken: after a reboot pane ids start
 * again, so such a marker names a pane that is not this one. `sessionId` restricts it to one session, and
 * `startedNoEarlierThan` (ms) drops a marker written before that moment, so a marker left by an earlier pane with the same
 * id is not taken for the new one. Reads no tmux state.
 */
function newestMarkerForPane(
  omcRoot: string,
  paneId: string,
  options: { sessionId?: string; startedNoEarlierThan?: number } = {},
): StartMarker | null {
  const boot = currentBootId();
  const matches = readStartMarkers(omcRoot)
    .filter((marker) => marker.paneId === paneId)
    .filter((marker) => options.sessionId === undefined || marker.sessionId === options.sessionId)
    .filter((marker) => marker.bootId === null || boot === null || marker.bootId === boot)
    .filter((marker) => {
      if (options.startedNoEarlierThan === undefined) return true;
      const started = Date.parse(marker.startedAt);
      return Number.isFinite(started) && started >= options.startedNoEarlierThan;
    })
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return matches[0] ?? null;
}

/** The pid of the process in the pane on the server `socket`, or null when tmux does not know the pane. */
export function panePid(paneId: string, socket?: string | null): string | null {
  try {
    const pid = tmuxExec(onSocket(socket, ['display-message', '-t', paneId, '-p', '#{pane_pid}']), {
      stripTmux: true,
      stdio: 'pipe',
      timeout: 3000,
    }).trim();
    return PANE_PID_PATTERN.test(pid) ? pid : null;
  } catch {
    return null;
  }
}

/** The session whose start marker names the pane (path A), with the pane pid read now. */
export function findSessionForPane(omcRoot: string, paneId: string): LinkResult {
  const marker = newestMarkerForPane(omcRoot, paneId);
  if (!marker) return { ok: false, reason: `no session start marker names pane ${paneId}` };
  const pid = panePid(paneId, marker.tmuxSocket);
  if (pid === null) return { ok: false, reason: `tmux does not report pane ${paneId}` };
  return {
    ok: true,
    link: { paneId, panePid: pid, tmuxSocket: marker.tmuxSocket, sessionId: marker.sessionId, transcriptPath: marker.transcriptPath },
  };
}

/** The session a pane currently belongs to, from its start marker alone. Used by read-only observation. */
export function sessionMarkerForPane(
  omcRoot: string,
  paneId: string,
): { sessionId: string; tmuxSocket: string | null; transcriptPath: string | null } | null {
  const marker = newestMarkerForPane(omcRoot, paneId);
  return marker ? { sessionId: marker.sessionId, tmuxSocket: marker.tmuxSocket, transcriptPath: marker.transcriptPath } : null;
}

/**
 * Checks a saved link before a key is sent: the newest marker for the pane still names the linked session and,
 * unless `checkPid` is false, the pane pid is the saved one. With `checkPid` false tmux is not asked at all: a respawned
 * pane gets a new pid, and a dead pane may not be reported by pid.
 */
export function verifySessionLink(omcRoot: string, link: SessionLink, options: { checkPid?: boolean } = {}): LinkCheck {
  const marker = newestMarkerForPane(omcRoot, link.paneId);
  if (!marker) return { ok: false, reason: `no session start marker names pane ${link.paneId}` };
  if (marker.sessionId !== link.sessionId) {
    return { ok: false, reason: `pane ${link.paneId} now belongs to session ${marker.sessionId}, not ${link.sessionId}` };
  }
  if (options.checkPid === false) return { ok: true };
  const pid = panePid(link.paneId, link.tmuxSocket);
  if (pid === null) return { ok: false, reason: `tmux does not report pane ${link.paneId}` };
  if (pid !== link.panePid) return { ok: false, reason: `pane pid changed from ${link.panePid} to ${pid}` };
  return { ok: true };
}

export interface StartSessionOptions {
  cwd: string;
  omcRoot: string;
  /** Output of `claude --help`; decides whether the session id is passed with --session-id. */
  claudeHelp?: () => string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
}

/**
 * Replaces the process of a dead pane with `claude --resume <session>`. The session id is checked first, because
 * it is typed into a shell.
 */
export function respawnPane(paneId: string, sessionId: string, socket?: string | null): void {
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error(`refusing to resume session id ${JSON.stringify(sessionId)}`);
  tmuxExec(onSocket(socket, ['respawn-pane', '-k', '-t', paneId, `claude --resume ${sessionId}`]), {
    stripTmux: true,
    stdio: 'pipe',
    timeout: 5000,
  });
}

function readClaudeHelp(): string {
  try {
    return execFileSync('claude', ['--help'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 });
  } catch {
    return '';
  }
}

/**
 * Starts Claude in a new tmux pane (path B) and waits for its SessionStart marker. With `--session-id` the id is
 * chosen here; without it the id is taken from the marker that appears for the new pane.
 */
export async function startClaudeSession(options: StartSessionOptions): Promise<LinkResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = options.timeoutMs ?? SESSION_START_WAIT_MS;
  const pollMs = options.pollMs ?? 1000;

  const supportsSessionId = (options.claudeHelp ?? readClaudeHelp)().includes('--session-id');
  const sessionId = supportsSessionId ? randomUUID() : null;
  const command = sessionId ? `claude --session-id ${sessionId}` : 'claude';
  // A marker written before this launch belongs to an earlier pane with the same id, so only later ones count.
  const launchedAt = now();

  let paneId: string;
  try {
    paneId = tmuxExec(['new-window', '-d', '-P', '-F', '#{pane_id}', '-c', options.cwd, command], {
      stripTmux: true,
      stdio: 'pipe',
      timeout: 5000,
    }).trim();
  } catch (error) {
    return { ok: false, reason: `could not start claude in a new pane: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!PANE_ID_PATTERN.test(paneId)) return { ok: false, reason: `tmux returned no pane id for ${command}` };
  // Keep the pane when claude exits: a restart respawns this pane, and tmux would otherwise close it.
  try {
    tmuxExec(['set-option', '-w', '-t', paneId, 'remain-on-exit', 'on'], { stripTmux: true, stdio: 'pipe', timeout: 5000 });
  } catch (error) {
    return { ok: false, reason: `could not keep pane ${paneId} after its process exits: ${error instanceof Error ? error.message : String(error)}` };
  }

  const deadline = now() + timeoutMs;
  for (;;) {
    const marker = newestMarkerForPane(options.omcRoot, paneId, { sessionId: sessionId ?? undefined, startedNoEarlierThan: launchedAt });
    if (marker) {
      const pid = panePid(paneId, marker.tmuxSocket);
      if (pid === null) return { ok: false, reason: `tmux does not report pane ${paneId}` };
      return {
        ok: true,
        link: { paneId, panePid: pid, tmuxSocket: marker.tmuxSocket, sessionId: marker.sessionId, transcriptPath: marker.transcriptPath },
      };
    }
    if (now() >= deadline) {
      return { ok: false, reason: `no session start marker within ${Math.round(timeoutMs / 1000)} s for pane ${paneId}` };
    }
    await sleep(pollMs);
  }
}
