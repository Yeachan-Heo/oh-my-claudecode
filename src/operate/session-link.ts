/**
 * Links a tmux pane to the Claude session that runs in it.
 *
 * The link comes from the SessionStart marker (`<omcRoot>/state/sessions/<id>/session-started.json`), which
 * records the pane in `tmux_pane`, the server it lives on in `tmux_socket`, and the transcript in `transcript_path`.
 * A pane id names a pane only together with its server socket, so every lookup filters by the socket. Before every
 * key sent to a pane the marker must still name the same session, and the pane pid must still be the one saved with
 * the link.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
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
  /** The tmux server socket the pane lives on. Null only for a state that names no server, which never links. */
  tmuxSocket: string | null;
  sessionId: string;
  transcriptPath: string | null;
  /** The directory the session ran in, from its start marker. Null when the marker names none; a respawn resumes there. */
  cwd?: string | null;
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
  cwd: string | null;
}

/** An absolute path as the marker records it (a tmux socket or a session directory): without control characters. */
function absolutePathOf(value: unknown): string | null {
  return typeof value === 'string' && value.startsWith('/') && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
}

/** A socket path with its symlinks resolved, so one tmux server has one spelling. The path itself when it cannot be resolved. */
function resolvedSocket(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Whether two socket paths name the same tmux server: the same file once symlinks are resolved. */
function sameSocket(a: string, b: string): boolean {
  return a === b || resolvedSocket(a) === resolvedSocket(b);
}

/** The socket of the default tmux server of this user: tmux takes its directory from TMUX_TMPDIR, else from /tmp. */
export function defaultTmuxSocket(): string {
  return resolvedSocket(join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid?.() ?? 0}`, 'default'));
}

/** The tmux server of the calling process: the socket named in $TMUX, or the default server outside tmux. */
export function callerTmuxSocket(): string {
  const socket = absolutePathOf((process.env.TMUX ?? '').split(',')[0]);
  return socket ?? defaultTmuxSocket();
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
      const tmuxSocket = absolutePathOf(raw.tmux_socket);
      markers.push({
        sessionId: raw.session_id,
        // A pane id names a pane only together with the socket of its tmux server. A marker without a socket predates
        // the socket and names no pane, so it is never linked to any server.
        paneId: tmuxSocket !== null && typeof raw.tmux_pane === 'string' && PANE_ID_PATTERN.test(raw.tmux_pane) ? raw.tmux_pane : null,
        tmuxSocket,
        startedAt: typeof raw.started_at === 'string' ? raw.started_at : '',
        bootId: typeof raw.boot_id === 'string' && raw.boot_id !== '' ? raw.boot_id : null,
        transcriptPath: typeof raw.transcript_path === 'string' ? raw.transcript_path : null,
        cwd: absolutePathOf(raw.cwd),
      });
    } catch {
      // A missing or unreadable marker names no pane.
    }
  }
  return markers;
}

/**
 * The start markers that name the pane on the tmux server `socket`, newest first. A marker from another boot is never
 * taken: after a reboot pane ids start again. `sessionId` restricts it to one session, and `startedNoEarlierThan` (ms)
 * drops a marker written before that moment, so a marker left by an earlier pane with the same id is not taken for the
 * new one. Reads no tmux state.
 */
function markersForPane(
  omcRoot: string,
  paneId: string,
  socket: string,
  options: { sessionId?: string; startedNoEarlierThan?: number } = {},
): StartMarker[] {
  const boot = currentBootId();
  return readStartMarkers(omcRoot)
    .filter((marker) => marker.paneId === paneId && marker.tmuxSocket !== null && sameSocket(marker.tmuxSocket, socket))
    .filter((marker) => options.sessionId === undefined || marker.sessionId === options.sessionId)
    .filter((marker) => marker.bootId === null || boot === null || marker.bootId === boot)
    .filter((marker) => {
      if (options.startedNoEarlierThan === undefined) return true;
      const started = Date.parse(marker.startedAt);
      return Number.isFinite(started) && started >= options.startedNoEarlierThan;
    })
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/**
 * The markers of the program that holds the pane now. A marker written before that program started was left by an earlier
 * one in the same pane. Every reader of the link uses this filter, except a check with checkPid false, which asks tmux for
 * nothing. A stale marker beside the live one does not block a send. Without a known start time nothing is dropped, so two
 * markers still refuse.
 */
function markersOfProgram(
  omcRoot: string,
  paneId: string,
  socket: string,
  programStartedAt: () => number | null,
): StartMarker[] {
  const markers = markersForPane(omcRoot, paneId, socket);
  if (markers.length === 0) return markers;
  const startedAt = programStartedAt();
  if (startedAt === null) return markers;
  return markers.filter((marker) => {
    const started = Date.parse(marker.startedAt);
    return Number.isFinite(started) && started >= startedAt;
  });
}

/** The distinct sessions the markers name. More than one means the pane cannot be attributed to a session. */
function sessionsOf(markers: StartMarker[]): string[] {
  return [...new Set(markers.map((marker) => marker.sessionId))];
}

function ambiguousReason(paneId: string, socket: string, sessions: string[]): string {
  return `several sessions name pane ${paneId} on tmux server ${socket} (${sessions.join(', ')}); refusing to choose one`;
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

const LSTART_PATTERN = /^[A-Za-z]{3} ([A-Za-z]{3}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * When the program that holds the pane's terminal started (ms since epoch, to the second), or null when it cannot be told.
 * The program is the foreground process group of the pane's terminal. A start marker written before that start was left by
 * an earlier program in the same pane.
 */
export function paneProgramStartedAt(paneId: string, socket: string): number | null {
  const pid = panePid(paneId, socket);
  if (pid === null) return null;
  try {
    const foreground = execFileSync('ps', ['-o', 'tpgid=', '-p', pid], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
    if (!PANE_PID_PATTERN.test(foreground) || Number(foreground) <= 0) return null;
    // ps prints the start in the caller's timezone and locale; fixed ones make every process read the same text.
    const lstart = execFileSync('ps', ['-o', 'lstart=', '-p', foreground], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      env: { ...process.env, TZ: 'UTC', LC_ALL: 'C', LANG: 'C' },
    }).trim();
    const match = LSTART_PATTERN.exec(lstart);
    const month = match === null ? -1 : MONTHS.indexOf(match[1] ?? '');
    if (match === null || month < 0) return null;
    return Date.UTC(Number(match[6]), month, Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5]));
  } catch {
    return null;
  }
}

/**
 * The session whose start marker names the pane on the server `socket` (path A), with the pane pid read now. The
 * caller passes the socket of its own tmux server: a pane id alone does not name a pane, and when more than one session
 * names the pane the link is refused.
 */
export function findSessionForPane(
  omcRoot: string,
  paneId: string,
  socket: string,
  options: { programStartedAt?: () => number | null } = {},
): LinkResult {
  const markers = markersOfProgram(omcRoot, paneId, socket, options.programStartedAt ?? (() => paneProgramStartedAt(paneId, socket)));
  const sessions = sessionsOf(markers);
  if (sessions.length === 0) return { ok: false, reason: `no session start marker names pane ${paneId} on tmux server ${socket}` };
  if (sessions.length > 1) return { ok: false, reason: ambiguousReason(paneId, socket, sessions) };
  const marker = markers[0];
  const pid = panePid(paneId, socket);
  if (pid === null) return { ok: false, reason: `tmux does not report pane ${paneId}` };
  return {
    ok: true,
    link: { paneId, panePid: pid, tmuxSocket: socket, sessionId: marker.sessionId, transcriptPath: marker.transcriptPath, cwd: marker.cwd },
  };
}

/** The session a pane currently belongs to on the server `socket`, from its start marker alone. Used by read-only observation. */
export function sessionMarkerForPane(
  omcRoot: string,
  paneId: string,
  socket: string,
  options: { programStartedAt?: () => number | null } = {},
): { sessionId: string; tmuxSocket: string; transcriptPath: string | null } | null {
  const markers = markersOfProgram(omcRoot, paneId, socket, options.programStartedAt ?? (() => paneProgramStartedAt(paneId, socket)));
  if (sessionsOf(markers).length !== 1) return null;
  const marker = markers[0];
  return { sessionId: marker.sessionId, tmuxSocket: socket, transcriptPath: marker.transcriptPath };
}

/**
 * Checks a saved link before a key is sent: the markers that name the pane on its server name the linked session only,
 * and unless `checkPid` is false, the pane pid is the saved one. With `checkPid` false tmux is not asked at all, neither for
 * the pid nor for the program start: a respawned pane gets a new pid, and a dead pane may not be reported by pid. With
 * `allowRemovedMarker` a pane whose marker is gone passes: SessionEnd removes the marker when claude exits normally. The
 * caller must then confirm the pane is dead before it restarts it.
 */
export function verifySessionLink(
  omcRoot: string,
  link: SessionLink,
  options: { checkPid?: boolean; allowRemovedMarker?: boolean; programStartedAt?: () => number | null } = {},
): LinkCheck {
  if (link.tmuxSocket === null) return { ok: false, reason: `the link of pane ${link.paneId} names no tmux server` };
  const socket = link.tmuxSocket;
  // With checkPid false no program start is read, so no marker is dropped as stale. After a respawn the marker of the same
  // session predates the new program, and dropping it would refuse the continuation.
  const programStartedAt =
    options.checkPid === false ? () => null : (options.programStartedAt ?? (() => paneProgramStartedAt(link.paneId, socket)));
  const markers = markersOfProgram(omcRoot, link.paneId, socket, programStartedAt);
  const sessions = sessionsOf(markers);
  if (sessions.length === 0) {
    if (!options.allowRemovedMarker) return { ok: false, reason: `no session start marker names pane ${link.paneId}` };
  } else if (sessions.length > 1) {
    return { ok: false, reason: ambiguousReason(link.paneId, link.tmuxSocket, sessions) };
  } else if (sessions[0] !== link.sessionId) {
    return { ok: false, reason: `pane ${link.paneId} now belongs to session ${sessions[0]}, not ${link.sessionId}` };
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
 * it is typed into a shell. `respawn-pane -k` is only called for a pane the caller has confirmed dead. With `cwd` the pane
 * starts in that directory, where the session ran; without it the pane starts in the directory it was created in.
 */
export function respawnPane(paneId: string, sessionId: string, socket?: string | null, cwd?: string | null): void {
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error(`refusing to resume session id ${JSON.stringify(sessionId)}`);
  const directory = cwd ? ['-c', cwd] : [];
  tmuxExec(onSocket(socket, ['respawn-pane', '-k', ...directory, '-t', paneId, `claude --resume ${sessionId}`]), {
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
 * Starts Claude in a new tmux pane on the caller's tmux server (path B) and waits for its SessionStart marker. With
 * `--session-id` the id is chosen here; without it the id is taken from the marker that appears for the new pane.
 */
export async function startClaudeSession(options: StartSessionOptions): Promise<LinkResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = options.timeoutMs ?? SESSION_START_WAIT_MS;
  const pollMs = options.pollMs ?? 1000;
  const socket = callerTmuxSocket();

  const supportsSessionId = (options.claudeHelp ?? readClaudeHelp)().includes('--session-id');
  const sessionId = supportsSessionId ? randomUUID() : null;
  const command = sessionId ? `claude --session-id ${sessionId}` : 'claude';
  // A marker written before this launch belongs to an earlier pane with the same id, so only later ones count.
  const launchedAt = now();

  let paneId: string;
  try {
    paneId = tmuxExec(onSocket(socket, ['new-window', '-d', '-P', '-F', '#{pane_id}', '-c', options.cwd, command]), {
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
    tmuxExec(onSocket(socket, ['set-option', '-w', '-t', paneId, 'remain-on-exit', 'on']), { stripTmux: true, stdio: 'pipe', timeout: 5000 });
  } catch (error) {
    return { ok: false, reason: `could not keep pane ${paneId} after its process exits: ${error instanceof Error ? error.message : String(error)}` };
  }

  const deadline = now() + timeoutMs;
  for (;;) {
    const markers = markersForPane(options.omcRoot, paneId, socket, { sessionId: sessionId ?? undefined, startedNoEarlierThan: launchedAt });
    const sessions = sessionsOf(markers);
    if (sessions.length > 1) return { ok: false, reason: ambiguousReason(paneId, socket, sessions) };
    if (markers.length > 0) {
      const marker = markers[0];
      const pid = panePid(paneId, socket);
      if (pid === null) return { ok: false, reason: `tmux does not report pane ${paneId}` };
      return {
        ok: true,
        link: { paneId, panePid: pid, tmuxSocket: socket, sessionId: marker.sessionId, transcriptPath: marker.transcriptPath, cwd: marker.cwd },
      };
    }
    if (now() >= deadline) {
      return { ok: false, reason: `no session start marker within ${Math.round(timeoutMs / 1000)} s for pane ${paneId}` };
    }
    await sleep(pollMs);
  }
}
