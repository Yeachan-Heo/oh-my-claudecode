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

/** How long path B waits for the SessionStart marker of the session it started. */
export const SESSION_START_WAIT_MS = 30_000;

const SESSION_STARTED_MARKER_FILE = 'session-started.json';
const PANE_ID_PATTERN = /^%\d+$/;
const PANE_PID_PATTERN = /^\d+$/;
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

export interface SessionLink {
  paneId: string;
  panePid: string;
  sessionId: string;
  transcriptPath: string | null;
}

export type LinkResult = { ok: true; link: SessionLink } | { ok: false; reason: string };
export type LinkCheck = { ok: true } | { ok: false; reason: string };

interface StartMarker {
  sessionId: string;
  paneId: string | null;
  startedAt: string;
  transcriptPath: string | null;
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
      markers.push({
        sessionId: raw.session_id,
        paneId: typeof raw.tmux_pane === 'string' && PANE_ID_PATTERN.test(raw.tmux_pane) ? raw.tmux_pane : null,
        startedAt: typeof raw.started_at === 'string' ? raw.started_at : '',
        transcriptPath: typeof raw.transcript_path === 'string' ? raw.transcript_path : null,
      });
    } catch {
      // A missing or unreadable marker names no pane.
    }
  }
  return markers;
}

/** The newest start marker that names the pane, optionally restricted to one session. Reads no tmux state. */
function newestMarkerForPane(omcRoot: string, paneId: string, sessionId?: string): StartMarker | null {
  const matches = readStartMarkers(omcRoot)
    .filter((marker) => marker.paneId === paneId && (sessionId === undefined || marker.sessionId === sessionId))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return matches[0] ?? null;
}

/** The pid of the process in the pane, or null when tmux does not know the pane. */
export function panePid(paneId: string): string | null {
  try {
    const pid = tmuxExec(['display-message', '-t', paneId, '-p', '#{pane_pid}'], {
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
  const pid = panePid(paneId);
  if (pid === null) return { ok: false, reason: `tmux does not report pane ${paneId}` };
  return { ok: true, link: { paneId, panePid: pid, sessionId: marker.sessionId, transcriptPath: marker.transcriptPath } };
}

/** The session a pane currently belongs to, from its start marker alone. Used by read-only observation. */
export function sessionMarkerForPane(omcRoot: string, paneId: string): { sessionId: string; transcriptPath: string | null } | null {
  const marker = newestMarkerForPane(omcRoot, paneId);
  return marker ? { sessionId: marker.sessionId, transcriptPath: marker.transcriptPath } : null;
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
  const pid = panePid(link.paneId);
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
export function respawnPane(paneId: string, sessionId: string): void {
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error(`refusing to resume session id ${JSON.stringify(sessionId)}`);
  tmuxExec(['respawn-pane', '-k', '-t', paneId, `claude --resume ${sessionId}`], {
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
    const marker = newestMarkerForPane(options.omcRoot, paneId, sessionId ?? undefined);
    if (marker) {
      const pid = panePid(paneId);
      if (pid === null) return { ok: false, reason: `tmux does not report pane ${paneId}` };
      return { ok: true, link: { paneId, panePid: pid, sessionId: marker.sessionId, transcriptPath: marker.transcriptPath } };
    }
    if (now() >= deadline) {
      return { ok: false, reason: `no session start marker within ${Math.round(timeoutMs / 1000)} s for pane ${paneId}` };
    }
    await sleep(pollMs);
  }
}
