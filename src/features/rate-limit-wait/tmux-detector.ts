/**
 * tmux Detector
 *
 * Detects Claude Code sessions running in tmux panes and identifies
 * those that are blocked due to rate limiting.
 *
 * Security considerations:
 * - Pane IDs are validated before use in shell commands
 * - Text inputs are sanitized to prevent command injection
 */

import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmuxExec, tmuxExecAsync, tmuxSpawn } from '../../cli/tmux-utils.js';
import {
  knownChildrenOf,
  readWindowsChildrenSync,
  readWindowsProcessTable,
  readWindowsProcessTableSync,
  type WindowsProcessTable,
} from '../../platform/windows-process-table.js';
import { getNewPaneTail } from './pane-fresh-capture.js';
import type { TmuxPane, PaneAnalysisResult, BlockedPane } from './types.js';
import {
  captureHerdrWorkerPane,
  herdrSendKey,
  listHerdrAgents,
  listHerdrCoreAgents,
  herdrWorkspaceIdFromPaneId,
  type HerdrAgentLikeInfo,
} from '../../team/herdr-session.js';
import { isHerdrPaneId, paneCurrentCommandLooksReady, privateTmuxSocketDirectory, resolveTeamMultiplexer } from '../../team/tmux-session.js';

const execFileAsync = promisify(execFile);

/**
 * Validate tmux pane ID format to prevent command injection
 * Valid formats: %0, %1, %123, etc.
 */
function isValidPaneId(paneId: string): boolean {
  return /^%\d+$/.test(paneId);
}

/** Rate limit message patterns to detect in pane content */
const RATE_LIMIT_PATTERNS = [
  /rate limit/i,
  /usage limit/i,
  /quota exceeded/i,
  /too many requests/i,
  /please wait/i,
  /try again later/i,
  /limit reached/i,
  /hit your limit/i,
  /hit .+ limit/i,
  /resets? .+ at/i,
  /5[- ]?hour/i,
  // Require adjacent rate-limit vocabulary to avoid false-positives from git commit
  // messages or documentation that contain the bare word "weekly" (e.g. "fix weekly
  // report generation", "update weekly standup notes").
  /\bweekly\s+(?:usage\s+)?(?:limit|quota|cap|allowance|allocation)\b/i,
];

/** Patterns that indicate Claude Code is running outside the OMC HUD */
const CLAUDE_CODE_PATTERNS = [
  /claude/i,
  /anthropic/i,
  /\$ claude/,
  /claude code/i,
  /conversation/i,
  /assistant/i,
];

/** Anchored OMC HUD status line, not copied output embedded in logs/tests. */
const OMC_HUD_STATUS_LINE_PATTERN =
  /^\s*\[OMC#[^\]\s]+\](?:\s*\|.*)?\s*$/i;

/** OMC HUD mode/help line rendered in the captured UI footer. */
const OMC_HUD_MODE_LINE_PATTERN = /^\s*⏵⏵\s+.*\(shift\+tab to cycle\)/i;

/** Shell commands that print saved terminal transcripts rather than a live UI. */
const SAVED_TRANSCRIPT_COMMAND_PATTERN =
  /^\s*(?:[$#%]|❯)\s*(?:cat|bat|less|more|tail|head|sed|awk)\b.*(?:hud|transcript|terminal|output|copied|\.txt)\b/i;

/**
 * Header line pasted above copied terminal/HUD output, such as "copied from saved terminal output:".
 * It must be the whole line (start of line, trailing colon, words only after the phrase), so a live pane
 * that merely mentions "Copied from src/a.ts" is not read as a saved transcript.
 */
const SAVED_TRANSCRIPT_LABEL_PATTERN =
  /^\s*(?:copied\s+from(?:\s+[a-z]+)*|saved\s+terminal\s+output|terminal\s+transcript|copied\s+hud)\s*:\s*$/i;

/** Rate-limit text shown by the live Claude/OMC limit screen, not arbitrary API/log output. */
const OMC_HUD_RATE_LIMIT_SCREEN_PATTERNS = [
  /you(?:'|’)ve\s+(?:hit|reached)\s+(?:your\s+)?(?:session\s+|usage\s+)?limit/i,
  /\b(?:session|usage|weekly|5[- ]?hour)\s+(?:usage\s+)?(?:limit|quota|cap|allowance|allocation)\b/i,
  /\blimit\s+resets?\b/i,
  /stop\s+and\s+wait\s+for\s+limit\s+to\s+reset/i,
];

function hasOmcRateLimitScreenText(content: string): boolean {
  return OMC_HUD_RATE_LIMIT_SCREEN_PATTERNS.some(pattern => pattern.test(content));
}

function hasSavedTranscriptContext(content: string): boolean {
  return content
    .split('\n')
    .some(line =>
      SAVED_TRANSCRIPT_COMMAND_PATTERN.test(line) ||
      SAVED_TRANSCRIPT_LABEL_PATTERN.test(line)
    );
}

function hasLiveOmcHudEvidence(content: string): boolean {
  if (hasSavedTranscriptContext(content)) {
    return false;
  }
  const nonEmptyLines = content
    .split('\n')
    .map(line => line.trimEnd())
    .filter(line => line.trim().length > 0);
  const hudStatusIndex = nonEmptyLines.findIndex(line => OMC_HUD_STATUS_LINE_PATTERN.test(line));
  if (hudStatusIndex === -1) {
    return false;
  }

  const modeLineIndex = nonEmptyLines.findIndex((line, index) =>
    index > hudStatusIndex && OMC_HUD_MODE_LINE_PATTERN.test(line)
  );
  if (modeLineIndex === -1) {
    return false;
  }

  const isFooterBlock =
    hudStatusIndex >= nonEmptyLines.length - 4 &&
    modeLineIndex === nonEmptyLines.length - 1 &&
    modeLineIndex - hudStatusIndex <= 2;

  return isFooterBlock;
}

/**
 * Tightened weekly rate-limit pattern, extracted so `analyzePaneContent` can
 * use the same predicate for `rateLimitType` classification.
 */
const WEEKLY_RATE_LIMIT_PATTERN =
  /\bweekly\s+(?:usage\s+)?(?:limit|quota|cap|allowance|allocation)\b/i;

/**
 * Line-level patterns that identify `git log` / `git show` / `git diff` output.
 * These lines are stripped before rate-limit pattern matching to prevent commit
 * messages from producing false-positive "weekly / assistant / conversation" hits.
 */
const GIT_OUTPUT_LINE_PATTERNS: RegExp[] = [
  /^commit\s+[0-9a-f]{6,40}\b/,         // git log commit hash
  /^Author:\s+\S/,                        // git log author
  /^Date:\s+\S/,                          // git log date
  /^Merge:\s+[0-9a-f]{6,}/,              // git log merge line
  /^diff\s+--git\s+a\//,                 // git diff header
  /^(?:---|\+\+\+)\s+[ab]\//,            // git diff file paths
  /^@@\s+-\d+/,                           // git diff hunk header
];

/**
 * Strip lines that are clearly `git log` / `git diff` output so that commit
 * message text (e.g. "Fix weekly report", "Update assistant config") cannot
 * trigger rate-limit keyword patterns.
 */
function stripGitOutputLines(content: string): string {
  return content
    .split('\n')
    .filter(line => !GIT_OUTPUT_LINE_PATTERNS.some(p => p.test(line.trimStart())))
    .join('\n');
}

/** Patterns that indicate the pane is waiting for user input */
const WAITING_PATTERNS = [
  /\[\d+\]/,              // Menu selection prompt like [1], [2], [3]
  /^\s*❯?\s*\d+\.\s/m,     // Menu selection prompt like "❯ 1. ..." or "  2. ..."
  /continue\?/i,           // Continue prompt
  /press enter/i,
  /waiting for/i,
  /select an option/i,
  /choice:/i,
  /enter to confirm/i,
];

/** The first menu option must still offer an actionable continuation. */
const LIVE_RESUME_OPTION_PATTERN =
  /^\s*(?:❯\s*)?(?:\[1\]|1[.)]?)\s+(?:continue|resume|retry|try again|stop and wait|wait and continue automatically)\b/im;
const LIVE_CONFIRMATION_PROMPT_PATTERN =
  /^\s*(?:enter to confirm(?:\s*·\s*esc to cancel)?|enter choice:)\s*$/i;
const LIVE_MENU_OPTION_PATTERN = /^\s*(?:❯\s*)?(?:\[\d+\]|\d+[.)]?)\s+/;
const LIVE_MENU_CURSOR_PATTERN = /^\s*❯/;
const LIVE_MENU_QUESTION_PATTERN = /^\s*what (?:would you like|do you want) to do\?\s*$/i;
const LIVE_MENU_DIVIDER_PATTERN = /^\s*[-─━═]+\s*$/;
const LIVE_MENU_LABEL_PATTERN = /^\s*options:\s*$/i;

function isLiveMenuContextSeparator(line: string): boolean {
  return LIVE_MENU_DIVIDER_PATTERN.test(line) || LIVE_MENU_LABEL_PATTERN.test(line);
}

export function hasLiveResumeMenuPrompt(lines: string[]): boolean {
  const lastLine = lines.at(-1) ?? '';
  const hasConfirmation = LIVE_CONFIRMATION_PROMPT_PATTERN.test(lastLine);
  if (!hasConfirmation && !LIVE_RESUME_OPTION_PATTERN.test(lastLine)) return false;
  const lastOptionIndex = lines.length - (hasConfirmation ? 2 : 1);
  let firstOptionIndex = lastOptionIndex;
  if (firstOptionIndex < 0 || !LIVE_MENU_OPTION_PATTERN.test(lines[firstOptionIndex] ?? '')) {
    return false;
  }

  while (firstOptionIndex > 0 && LIVE_MENU_OPTION_PATTERN.test(lines[firstOptionIndex - 1] ?? '')) {
    firstOptionIndex--;
  }
  if (!LIVE_RESUME_OPTION_PATTERN.test(lines[firstOptionIndex] ?? '')) return false;
  // Enter confirms the highlighted option, so a cursor on any later option means option 1 is not the one chosen.
  if (lines.slice(firstOptionIndex + 1, lastOptionIndex + 1).some((line) => LIVE_MENU_CURSOR_PATTERN.test(line))) {
    return false;
  }

  let contextIndex = firstOptionIndex - 1;
  while (contextIndex >= 0 && isLiveMenuContextSeparator(lines[contextIndex] ?? '')) {
    contextIndex--;
  }
  if (contextIndex >= 0 && RATE_LIMIT_PATTERNS.some((pattern) =>
    pattern.test(lines[contextIndex] ?? '')
  )) {
    return true;
  }

  if (contextIndex >= 0 && LIVE_MENU_QUESTION_PATTERN.test(lines[contextIndex] ?? '')) {
    contextIndex--;
    while (contextIndex >= 0 && isLiveMenuContextSeparator(lines[contextIndex] ?? '')) {
      contextIndex--;
    }
    return contextIndex >= 0 && RATE_LIMIT_PATTERNS.some((pattern) =>
      pattern.test(lines[contextIndex] ?? '')
    );
  }

  return false;
}

export function hasLiveWaitAndContinuePrompt(lines: string[]): boolean {
  const promptIndex = lines.length - 1;
  if ((lines[promptIndex] ?? '').trim() !== '>') return false;

  let firstOptionIndex = promptIndex - 1;
  while (firstOptionIndex >= 0 && LIVE_MENU_OPTION_PATTERN.test(lines[firstOptionIndex] ?? '')) {
    firstOptionIndex--;
  }
  firstOptionIndex++;
  if (
    firstOptionIndex >= promptIndex ||
    !LIVE_RESUME_OPTION_PATTERN.test(lines[firstOptionIndex] ?? '') ||
    !lines.slice(firstOptionIndex, promptIndex).every((line) => LIVE_MENU_OPTION_PATTERN.test(line))
  ) {
    return false;
  }

  let questionIndex = firstOptionIndex - 1;
  while (questionIndex >= 0 && isLiveMenuContextSeparator(lines[questionIndex] ?? '')) {
    questionIndex--;
  }
  if (questionIndex < 0 || !LIVE_MENU_QUESTION_PATTERN.test(lines[questionIndex] ?? '')) {
    return false;
  }

  let contextLinesChecked = 0;
  for (let contextIndex = questionIndex - 1;
    contextIndex >= 0 && contextLinesChecked < 3;
    contextIndex--
  ) {
    const line = lines[contextIndex] ?? '';
    if (isLiveMenuContextSeparator(line)) continue;
    contextLinesChecked++;
    if (RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(line))) return true;
  }
  return false;
}

/**
 * Check if tmux is installed and available.
 * On Windows, a tmux-compatible binary such as psmux may provide tmux.
 */
export function isTmuxAvailable(): boolean {
  try {
    const result = tmuxSpawn(['-V'], { stripTmux: true, stdio: 'pipe', timeout: 3000 });
    return result.status === 0;
  } catch {
    return false;
  }
}

/**
 * Check if currently running inside a tmux session
 */
export function isInsideTmux(): boolean {
  return !!process.env.TMUX;
}

function parseTmuxPanes(result: string): TmuxPane[] {
  const panes: TmuxPane[] = [];

  for (const line of result.split(/\r?\n/)) {
    if (!line.trim()) continue;

    // Session names may contain spaces; tmux replaces ':' with '_' in names.
    const match = line.match(/^([^:]*):(\d+)\.(\d+) (%\d+) ([01]) (.*)$/);
    if (!match) continue;

    const [, session, windowIndexStr, paneIndexStr, paneId, activeStr, rest] = match;
    const [windowName, ...titleParts] = rest.split(' ');

    panes.push({
      id: paneId,
      session,
      windowIndex: parseInt(windowIndexStr, 10),
      windowName,
      paneIndex: parseInt(paneIndexStr, 10),
      title: titleParts.join(' ') || undefined,
      isActive: activeStr === '1',
    });
  }

  return panes;
}

// A tmux call on a private endpoint (`-S <socket>`), or on the default server when no socket is given.
function onSocket(socket: string | undefined, args: string[]): string[] {
  return socket === undefined ? args : ['-S', socket, ...args];
}

// A failed call that says for certain that there is no server to talk to (not started, exited, socket file left
// behind): its panes are gone. Any other connection failure (permissions, a timeout) says nothing about the panes.
function isNoServerError(error: unknown): boolean {
  const failure = error as { message?: unknown; stderr?: unknown } | null;
  const text = `${String(failure?.message ?? '')} ${String(failure?.stderr ?? '')}`;
  return /no server running|error connecting to .*\((?:No such file or directory|Connection refused)\)/i.test(text);
}

// The guard that binds a command to the tmux server that listed a pane: a pane id is reused after a server restart, so the
// condition is evaluated by the server itself, in the same step as the command, against the pid and start time that the
// listing returned. When it does not hold, the command is not run and the marker is printed instead. Without a server
// value (a listing that carries none) the command is not guarded.
const SERVER_VALUE = /^\d+:\d+$/;
const PLAIN_TMUX_WORD = /^[A-Za-z0-9_.%:@+=,-]+$/;
function tmuxWord(word: string): string {
  return PLAIN_TMUX_WORD.test(word) ? word : `"${word.replace(/[\\"$]/g, '\\$&')}"`;
}

/**
 * The tmux arguments for `command`, on the endpoint `socket` and, with `server`, only while that server is the one that
 * listed the pane (see above). `marker` is what the call prints when the guard does not hold; null when not guarded.
 * Null when `server` is not a pid and start time.
 */
function tmuxCall(socket: string | undefined, server: string | undefined, command: string[]): { args: string[]; marker: string | null } | null {
  if (server === undefined) return { args: onSocket(socket, command), marker: null };
  if (!SERVER_VALUE.test(server)) return null;
  const marker = `OMC_QUOTA_GUARD_FAIL_${randomBytes(6).toString('hex')}`;
  return {
    args: onSocket(socket, ['if-shell', '-F', `#{==:#{pid}:#{start_time},${server}}`, command.map(tmuxWord).join(' '), `display-message -p ${marker}`]),
    marker,
  };
}

/**
 * Lists the panes of one tmux server: the default one, or the private endpoint `socket`. Returns 'absent' when that
 * server is not running, and null when its inventory cannot be read.
 */
function listPanesAt(socket: string | undefined, withServer: boolean): TmuxPane[] | 'absent' | null {
  try {
    // Format: [pid:start_time ]session_name:window_index.pane_index pane_id pane_active window_name pane_title
    const format = (withServer ? '#{pid}:#{start_time} ' : '')
      + '#{session_name}:#{window_index}.#{pane_index} #{pane_id} #{pane_active} #{window_name} #{pane_title}';
    const result = tmuxExec(onSocket(socket, ['list-panes', '-a', '-F', format]), {
      stripTmux: true,
      stdio: 'pipe',
      timeout: 5000,
    });

    if (withServer) {
      const panes: TmuxPane[] = [];
      for (const line of result.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const split = line.indexOf(' ');
        const server = line.slice(0, split);
        if (!/^\d+:\d+$/.test(server)) return null;
        for (const pane of parseTmuxPanes(line.slice(split + 1))) panes.push({ ...pane, server });
      }
      return panes;
    }
    return parseTmuxPanes(result);
  } catch (error) {
    if (isNoServerError(error)) return 'absent';
    console.error('[TmuxDetector] Error listing panes:', error);
    return null;
  }
}

/**
 * With `withServer`, every line also carries the server's pid and start time, and each pane gets them as `server`: a
 * pane id is unique only within one run of the tmux server. A listing whose lines do not all carry that value is
 * reported as unreadable (null), because the caller asked for a binding it could then not make.
 */
export function listTmuxPanesStrict(withServer = false): TmuxPane[] | null {
  if (!isTmuxAvailable()) {
    return null;
  }
  const panes = listPanesAt(undefined, withServer);
  return panes === 'absent' ? null : panes;
}

const PRIVATE_SOCKET_NAME = /^o-[0-9a-z]+-[0-9a-z]+-[0-9a-f]{8}\.sock$/;

/**
 * The private tmux endpoints that `omc team` creates when it starts without a default server (see
 * buildPrivateTmuxSocketPath): sockets of this user in the private socket directory. An entry that is gone by the time
 * it is examined is skipped; null when the directory or an entry cannot be examined for any other reason, because a
 * shorter list would be taken for the whole inventory.
 */
function privateTmuxSockets(): string[] | null {
  // Native Windows lists no private endpoint: an entry is told apart as a socket by lstat().isSocket() and by its owner
  // by process.getuid(), and Windows provides neither (getuid is undefined there), so no entry could be listed.
  if (process.platform === 'win32') return [];
  const directory = privateTmuxSocketDirectory();
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? [] : null;
  }
  const sockets: string[] = [];
  for (const name of names) {
    if (!PRIVATE_SOCKET_NAME.test(name)) continue;
    const path = join(directory, name);
    try {
      const stat = lstatSync(path);
      if (stat.isSocket() && stat.uid === process.getuid?.()) sockets.push(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return null;
    }
  }
  return sockets;
}

/**
 * The endpoint of the tmux server that this process was started from: the socket path in `TMUX` (`<socket>,<pid>,<index>`).
 * `omc team` started inside a tmux server uses that server, whatever its socket is called. Null when there is none or it
 * is not an absolute path.
 */
function ambientTmuxSocket(): string | null {
  const socket = (process.env.TMUX ?? '').split(',')[0] ?? '';
  return socket.startsWith('/') && !/[\u0000-\u001f\u007f]/.test(socket) ? socket : null;
}

/**
 * The panes of the default server, of the server this process was started from, and of every private endpoint, each
 * pane of a non-default endpoint carrying its `socket`. A server that is not running adds nothing; a server whose
 * inventory cannot be read makes the whole inventory unreadable, and so does a machine where no server is running at
 * all. A server reached by two endpoints (the default one that is also the ambient one) is listed once.
 */
function listPanelQuotaPanes(): TmuxPane[] | null {
  if (!isTmuxAvailable()) {
    return null;
  }
  const panes: TmuxPane[] = [];
  const listedServers = new Set<string>();
  let running = 0;
  const privateSockets = privateTmuxSockets();
  if (privateSockets === null) return null;
  const ambient = ambientTmuxSocket();
  const sockets = [...new Set([...privateSockets, ...(ambient === null ? [] : [ambient])])];
  for (const socket of [undefined, ...sockets]) {
    const listed = listPanesAt(socket, true);
    if (listed === null) return null;
    if (listed === 'absent') continue;
    running++;
    if (listed.length > 0 && listed.every((pane) => pane.server !== undefined && listedServers.has(pane.server))) continue;
    for (const pane of listed) if (pane.server !== undefined) listedServers.add(pane.server);
    panes.push(...(socket === undefined ? listed : listed.map((pane) => ({ ...pane, socket }))));
  }
  return running > 0 ? panes : null;
}

/**
 * List all tmux panes across all sessions.
 */
export function listTmuxPanes(): TmuxPane[] {
  return listTmuxPanesStrict() ?? [];
}

/**
 * Check whether a tmux pane is alive (not in the dead/exited state).
 *
 * tmux sets #{pane_dead} to "1" once the child process in the pane exits.
 * Capturing content from a dead pane returns stale scrollback and can
 * trigger spurious keyword alerts — callers should skip capture when this
 * returns false.
 *
 * Returns false for dead panes, invalid pane IDs, and when tmux is unavailable.
 * Intentionally synchronous so it can be used in fire-and-forget hook paths.
 */
export function isPaneAlive(paneId: string, socket?: string): boolean {
  if (!isTmuxAvailable()) {
    return false;
  }
  if (!isValidPaneId(paneId)) {
    return false;
  }
  try {
    const result = tmuxExec(
      onSocket(socket, ['display-message', '-t', paneId, '-p', '#{pane_dead}']),
      { stripTmux: true, stdio: 'pipe', timeout: 3000 },
    );
    return result.trim() === '0';
  } catch {
    // pane gone or session dead — treat as not alive
    return false;
  }
}

/**
 * Capture the content of a specific tmux pane
 *
 * @param paneId - The tmux pane ID (e.g., "%0")
 * @param lines - Number of lines to capture (default: 15)
 */
export function capturePaneContentStrict(paneId: string, lines: number, socket?: string, server?: string): string | null {
  if (!isTmuxAvailable()) {
    return null;
  }

  // Herdr panes (wN:pM) belong to the herdr arm below, not to tmux.
  if (isHerdrPaneId(paneId)) {
    return null;
  }

  // Validate pane ID to prevent command injection
  if (!isValidPaneId(paneId)) {
    console.error(`[TmuxDetector] Invalid pane ID format: ${paneId}`);
    return null;
  }

  // Validate lines is a reasonable positive integer
  const safeLines = Math.max(1, Math.min(100, Math.floor(lines)));

  try {
    // Capture the last N lines from the pane
    const call = tmuxCall(socket, server, ['capture-pane', '-t', paneId, '-p', '-S', `-${safeLines}`]);
    if (call === null) return null;
    const result = tmuxExec(call.args, {
      stripTmux: true,
      timeout: 5000,
    });
    // A server that is not the one that listed the pane has another pane under this id: nothing of it is read.
    if (call.marker !== null && result.includes(call.marker)) return null;
    return result;
  } catch (error) {
    console.error(`[TmuxDetector] Error capturing pane ${paneId}:`, error);
    return null;
  }
}

export function capturePaneContent(paneId: string, lines = 15, socket?: string): string {
  return capturePaneContentStrict(paneId, lines, socket) ?? '';
}

/**
 * Analyze pane content to determine if it shows a rate-limited Claude Code session
 */
export function analyzePaneContent(content: string): PaneAnalysisResult {
  if (!content.trim()) {
    return {
      hasClaudeCode: false,
      hasRateLimitMessage: false,
      isBlocked: false,
      confidence: 0,
    };
  }

  // Strip git log / diff lines so commit message text (e.g. "Fix weekly report",
  // "Update assistant config") cannot produce false-positive keyword matches.
  const cleanedContent = stripGitOutputLines(content);

  // Check for Claude Code indicators. OMC HUD footer evidence only counts as a
  // Claude pane when paired with live limit-screen wording; copied HUD footers
  // next to unrelated API/log rate-limit text must not impersonate a blocked pane.
  // A saved transcript (copied terminal output) names Claude Code without being a live pane.
  const hasClaudeText =
    !hasSavedTranscriptContext(cleanedContent) &&
    CLAUDE_CODE_PATTERNS.some((pattern) => pattern.test(cleanedContent));
  const hasLiveOmcHud = hasLiveOmcHudEvidence(cleanedContent);
  const hasClaudeCode =
    hasClaudeText || (hasLiveOmcHud && hasOmcRateLimitScreenText(cleanedContent));

  // Check for rate limit messages
  const rateLimitMatches = RATE_LIMIT_PATTERNS.filter((pattern) =>
    pattern.test(cleanedContent)
  );
  const hasRateLimitMessage = rateLimitMatches.length > 0;

  // Check if waiting for user input
  const isWaiting = WAITING_PATTERNS.some((pattern) => pattern.test(cleanedContent));

  // Determine rate limit type
  let rateLimitType: 'five_hour' | 'weekly' | 'unknown' | undefined;
  if (hasRateLimitMessage) {
    if (/5[- ]?hour/i.test(cleanedContent)) {
      rateLimitType = 'five_hour';
    } else if (WEEKLY_RATE_LIMIT_PATTERN.test(cleanedContent)) {
      rateLimitType = 'weekly';
    } else {
      rateLimitType = 'unknown';
    }
  }

  // Calculate confidence
  let confidence = 0;
  if (hasClaudeCode) confidence += 0.4;
  if (hasRateLimitMessage) confidence += 0.4;
  if (isWaiting) confidence += 0.2;
  if (rateLimitMatches.length > 1) confidence += 0.1; // Multiple matches = higher confidence

  // Determine if blocked
  const isBlocked = hasClaudeCode && hasRateLimitMessage && confidence >= 0.6;

  return {
    hasClaudeCode,
    hasRateLimitMessage,
    isBlocked,
    rateLimitType,
    confidence: Math.min(1, confidence),
  };
}

/**
 * Scan all tmux panes for blocked Claude Code sessions.
 *
 * @param lines    - Number of lines to capture from each pane
 * @param stateDir - When provided, use cursor-tracked capture (getNewPaneTail) so
 *                   repeated daemon polls only surface lines written since the last
 *                   scan. Panes whose scrollback did not grow are skipped (viewport-only
 *                   changes are not checked by default), preventing stale rate-limit
 *                   messages from re-alerting after blockers are resolved.
 *                   When omitted, falls back to a plain capturePaneContent call.
 */
export function scanForBlockedPanes(lines = 15, stateDir?: string): BlockedPane[] {
  const panes = listTmuxPanes();
  const blocked: BlockedPane[] = [];

  for (const pane of panes) {
    let content: string;
    if (stateDir) {
      // Cursor-tracked: only lines appended since the last scan are returned.
      // An empty result means nothing new — skip to avoid stale re-alerts.
      content = getNewPaneTail(pane.id, stateDir, lines);
      if (!content) continue;
    } else {
      content = capturePaneContent(pane.id, lines);
    }
    const analysis = analyzePaneContent(content);

    if (analysis.isBlocked) {
      blocked.push({
        ...pane,
        analysis,
        firstDetectedAt: new Date(),
        resumeAttempted: false,
      });
    }
  }

  return blocked;
}

/**
 * Revalidate persisted pane candidates before sending resume keys.
 * Returns null when tmux could not provide a complete scan, so callers can retry
 * without discarding recovery state. A successful scan only returns panes whose
 * current output still shows a rate-limit screen and a live first resume option.
 */
export function revalidateBlockedPanes(
  trackedPanes: BlockedPane[],
  lines = 15,
): BlockedPane[] | null {
  if (trackedPanes.length === 0) return [];

  const livePanes = listTmuxPanesStrict();
  if (livePanes === null) return null;

  const resumable: BlockedPane[] = [];
  for (const tracked of trackedPanes) {
    if (!isValidPaneId(tracked.id)) continue;
    const current = livePanes.find((pane) =>
      pane.id === tracked.id &&
      pane.session === tracked.session &&
      pane.windowIndex === tracked.windowIndex &&
      pane.paneIndex === tracked.paneIndex
    );
    if (!current) continue;

    const content = capturePaneContentStrict(current.id, lines);
    if (content === null) return null;

    const analysis = analyzePaneContent(content);
    const recentLines = content
      .split(/\r?\n/)
      .filter((line) => line.trim() &&
        !OMC_HUD_STATUS_LINE_PATTERN.test(line) &&
        !OMC_HUD_MODE_LINE_PATTERN.test(line))
      .join('\n');
    const recentLineList = recentLines.split('\n');
    const hasLivePrompt = hasLiveResumeMenuPrompt(recentLineList) ||
      hasLiveWaitAndContinuePrompt(recentLineList);
    if (
      !analysis.isBlocked ||
      !LIVE_RESUME_OPTION_PATTERN.test(recentLines) ||
      !hasLivePrompt
    ) continue;

    resumable.push({
      ...current,
      analysis,
      firstDetectedAt: tracked.firstDetectedAt,
      resumeAttempted: tracked.resumeAttempted,
      resumeSuccessful: tracked.resumeSuccessful,
    });
  }

  return resumable;
}

/**
 * Send resume sequence to a tmux pane
 *
 * This sends "1" followed by Enter to select the first option (usually "Continue"),
 * then waits briefly and sends "continue" if needed.
 *
 * @param paneId - The tmux pane ID
 * @returns Whether the command was sent successfully
 */
export function sendResumeSequence(paneId: string, socket?: string): boolean {
  if (!isTmuxAvailable()) {
    return false;
  }

  // Herdr panes (wN:pM) are resumed through sendHerdrResumeSequence.
  if (isHerdrPaneId(paneId)) {
    return false;
  }

  // Validate pane ID to prevent command injection
  if (!isValidPaneId(paneId)) {
    console.error(`[TmuxDetector] Invalid pane ID format: ${paneId}`);
    return false;
  }

  try {
    // Send "1" to select the first option (typically "Continue" or similar)
    tmuxExec(onSocket(socket, ['send-keys', '-t', paneId, '1', 'Enter']), {
      stripTmux: true,
      timeout: 2000,
    });

    // Wait a moment for the response
    // Note: In real usage, we should verify the pane state changed
    return true;
  } catch (error) {
    console.error(`[TmuxDetector] Error sending resume to pane ${paneId}:`, error);
    return false;
  }
}

/**
 * What happened to text typed into a pane: it went in with its Enter (`delivered`), nothing was sent and the same
 * call can safely be repeated (`not_attempted`), or part of it may have gone in or the outcome is not known
 * (`unconfirmed`: the text was typed and the Enter failed, or a call timed out or died).
 */
export type PaneSendOutcome = 'delivered' | 'not_attempted' | 'unconfirmed';

// A tmux call that ran and exited non-zero, or that never started, sent nothing. A timeout, a signal or an error of
// unknown shape can have come after the key was typed.
function tmuxCallSentNothing(error: unknown): boolean {
  const failure = error as { status?: unknown; signal?: unknown; code?: unknown } | null;
  if (typeof failure?.status === 'number' && failure.status !== 0 && !failure.signal) return true;
  return failure?.code === 'ENOENT' || failure?.code === 'EACCES';
}

/**
 * Send custom text to a tmux pane and report all three outcomes (see PaneSendOutcome). The text and the Enter
 * are two tmux calls, so a failure of the second leaves the text typed in the pane: that is `unconfirmed`, never
 * `not_attempted`.
 */
export function sendToPaneOutcome(paneId: string, text: string, pressEnter = true, socket?: string, server?: string): PaneSendOutcome {
  if (!isTmuxAvailable()) {
    return 'not_attempted';
  }

  // Herdr panes (wN:pM) are addressed through the herdr agent surface.
  if (isHerdrPaneId(paneId)) {
    return 'not_attempted';
  }

  // Validate pane ID to prevent command injection
  if (!isValidPaneId(paneId)) {
    console.error(`[TmuxDetector] Invalid pane ID format: ${paneId}`);
    return 'not_attempted';
  }

  try {
    // Send text with -l flag (literal) to avoid key interpretation issues in TUI apps.
    // `--` ends tmux's option parsing, so text that starts with a hyphen is typed, not read as a flag.
    const call = tmuxCall(socket, server, ['send-keys', '-t', paneId, '-l', '--', text]);
    if (call === null) return 'not_attempted';
    const printed = tmuxExec(call.args, {
      stripTmux: true,
      timeout: 2000,
    });
    // The guard did not hold: another server run owns this pane id, and nothing was typed.
    if (call.marker !== null && printed.includes(call.marker)) return 'not_attempted';
  } catch (error) {
    console.error(`[TmuxDetector] Error sending to pane ${paneId}:`, error);
    return tmuxCallSentNothing(error) ? 'not_attempted' : 'unconfirmed';
  }
  // Send Enter as a separate command so it is interpreted as a key press
  if (pressEnter) {
    try {
      const call = tmuxCall(socket, server, ['send-keys', '-t', paneId, 'Enter']);
      if (call === null) return 'unconfirmed';
      const printed = tmuxExec(call.args, {
        stripTmux: true,
        timeout: 2000,
      });
      // The text was typed in the pane of the earlier server run; whether it was submitted is not known.
      if (call.marker !== null && printed.includes(call.marker)) return 'unconfirmed';
    } catch (error) {
      console.error(`[TmuxDetector] Error sending to pane ${paneId}:`, error);
      return 'unconfirmed';
    }
  }
  return 'delivered';
}

/**
 * Send custom text to a tmux pane
 */
export function sendToPane(paneId: string, text: string, pressEnter = true): boolean {
  return sendToPaneOutcome(paneId, text, pressEnter) === 'delivered';
}

// ---------------------------------------------------------------------------
// Herdr arm
// ---------------------------------------------------------------------------

/**
 * Whether the herdr panes should be scanned. Conservative gate: only when the
 * multiplexer setting elects herdr (env OMC_TEAM_MULTIPLEXER or
 * team.ops.multiplexer). Ambient scanning is not enabled for herdr because a
 * scan implies the headless Herdr server (spawned on demand); default tmux
 * behavior is unchanged.
 */
export function isHerdrDetectorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const backend = resolveTeamMultiplexer(undefined, env);
  return backend === 'herdr' || backend === 'herdr-core';
}

async function listDetectorAgents(): Promise<HerdrAgentLikeInfo[]> {
  return resolveTeamMultiplexer() === 'herdr-core'
    ? listHerdrCoreAgents()
    : listHerdrAgents();
}

/** BlockedPane view of a live herdr agent pane. Pane ids are stable and never
 * reused, so the id (not window/pane indexes) is the identity that matters. */
function herdrBlockedPane(agent: HerdrAgentLikeInfo, analysis: PaneAnalysisResult): BlockedPane {
  const paneId = agent.pane_id as string;
  let session = paneId;
  try {
    session = herdrWorkspaceIdFromPaneId(paneId);
  } catch {
    // keep the pane id as the session label if the grammar surprises us
  }
  return {
    id: paneId,
    session,
    windowIndex: 0,
    windowName: agent.name ?? agent.agent ?? '',
    paneIndex: 0,
    isActive: true,
    analysis,
    firstDetectedAt: new Date(),
    resumeAttempted: false,
  };
}

/**
 * Scan live herdr agent panes for blocked Claude Code sessions. Only panes
 * hosting a recognized agent are considered (the live-agent inventory is the
 * liveness proof; plain shell tabs are not agents). Returns [] when the
 * inventory cannot be read.
 */
export async function scanForBlockedHerdrPanes(lines = 15): Promise<BlockedPane[]> {
  let agents: HerdrAgentLikeInfo[];
  try {
    agents = await listDetectorAgents();
  } catch {
    return [];
  }

  const blocked: BlockedPane[] = [];
  for (const agent of agents) {
    const paneId = agent.pane_id as string;
    let content: string;
    try {
      content = await captureHerdrWorkerPane(paneId, Math.max(1, Math.min(100, Math.floor(lines))));
    } catch {
      continue;
    }
    const analysis = analyzePaneContent(content);
    if (analysis.isBlocked) {
      blocked.push(herdrBlockedPane(agent, analysis));
    }
  }
  return blocked;
}

/**
 * Revalidate persisted herdr pane candidates before sending resume keys.
 * Mirrors revalidateBlockedPanes: null means "inconclusive" (the inventory
 * could not be read — callers retain state and retry), otherwise only panes
 * whose live agent still shows a rate-limit screen with a live resume menu
 * are returned.
 */
export async function revalidateBlockedHerdrPanes(
  trackedPanes: BlockedPane[],
  lines = 15,
): Promise<BlockedPane[] | null> {
  if (trackedPanes.length === 0) return [];

  let agents: HerdrAgentLikeInfo[];
  try {
    agents = await listDetectorAgents();
  } catch {
    return null;
  }
  const liveIds = new Set(agents.map((agent) => agent.pane_id as string));

  const resumable: BlockedPane[] = [];
  for (const tracked of trackedPanes) {
    if (!isHerdrPaneId(tracked.id)) continue;
    if (!liveIds.has(tracked.id)) continue;

    let content: string;
    try {
      content = await captureHerdrWorkerPane(tracked.id, lines);
    } catch {
      return null;
    }

    const analysis = analyzePaneContent(content);
    const recentLines = content
      .split(/\r?\n/)
      .filter((line) => line.trim() &&
        !OMC_HUD_STATUS_LINE_PATTERN.test(line) &&
        !OMC_HUD_MODE_LINE_PATTERN.test(line))
      .join('\n');
    const recentLineList = recentLines.split('\n');
    const hasLivePrompt = hasLiveResumeMenuPrompt(recentLineList) ||
      hasLiveWaitAndContinuePrompt(recentLineList);
    if (
      !analysis.isBlocked ||
      !LIVE_RESUME_OPTION_PATTERN.test(recentLines) ||
      !hasLivePrompt
    ) continue;

    resumable.push({
      ...tracked,
      analysis,
    });
  }

  return resumable;
}

/**
 * Send the resume confirmation to a herdr agent pane.
 *
 * tmux sends "1" + Enter to pick the first menu option. The herdr agent
 * surface types only semantic keys, so this confirms with Enter alone: the
 * live-menu revalidation above requires option 1 ("continue"/"wait") to be
 * the first resume option, and Claude's limit screen preselects it, making
 * Enter the equivalent of "1" + Enter.
 */
export async function sendHerdrResumeSequence(paneId: string): Promise<boolean> {
  if (!isHerdrPaneId(paneId)) {
    console.error(`[TmuxDetector] Not a herdr pane ID: ${paneId}`);
    return false;
  }
  try {
    await herdrSendKey(paneId, 'enter');
    return true;
  } catch (error) {
    console.error(`[TmuxDetector] Error sending herdr resume to pane ${paneId}:`, error);
    return false;
  }
}

/**
 * Get a summary of blocked panes for display
 */
export function formatBlockedPanesSummary(blockedPanes: BlockedPane[]): string {
  if (blockedPanes.length === 0) {
    return 'No blocked Claude Code sessions detected.';
  }

  const lines: string[] = [
    `Found ${blockedPanes.length} blocked Claude Code session(s):`,
    '',
  ];

  for (const pane of blockedPanes) {
    const location = `${pane.session}:${pane.windowIndex}.${pane.paneIndex}`;
    const confidence = Math.round(pane.analysis.confidence * 100);
    const limitType = pane.analysis.rateLimitType || 'unknown';
    const status = pane.resumeAttempted
      ? pane.resumeSuccessful
        ? ' [RESUMED]'
        : ' [RESUME FAILED]'
      : '';

    lines.push(`  • ${location} (${pane.id}) - ${limitType} limit, ${confidence}% confidence${status}`);
  }

  return lines.join('\n');
}

/**
 * tmux adapter for the opt-in worker panel quota wait (OMC_PANEL_QUOTA_WAIT=1).
 * Strict capture: a pane that cannot be read is skipped, not treated as an empty screen.
 */
export const panelQuotaTmux = {
  // null when the inventory cannot be read (tmux missing, server unreachable, timeout): the pass keeps its saved waits.
  listPanes: (): TmuxPane[] | null => listPanelQuotaPanes(),
  capture: (pane: TmuxPane, lines: number): string | null => capturePaneContentStrict(pane.id, lines, pane.socket, pane.server),
  sendContinue: (pane: TmuxPane): PaneSendOutcome => sendToPaneOutcome(pane.id, 'continue', true, pane.socket, pane.server),
  providerRunning: (pane: TmuxPane): boolean | null => paneProviderRunning(pane.id, pane.socket, pane.server),
  providerIdentity: (pane: TmuxPane): string | null => paneProviderIdentity(pane.id, pane.socket, pane.server),
};

/**
 * Whether the provider still runs in a pane. After the provider exits the pane keeps running the user's
 * shell, which shows the old error in its scrollback and would take a typed key as a command. False for a
 * dead pane or for the shell at its own prompt, true when something else runs in the foreground, null when
 * that cannot be told.
 *
 * A provider started through a shell wrapper script shows the shell as `pane_current_command`, so a shell
 * name alone does not mean the provider is gone: the terminal's foreground process group tells. At the
 * prompt it is the shell's own group; while a wrapper script or the provider runs it is another group.
 *
 * Native Windows has no process groups, so a shell there is read through the process table (see windowsShellRunsProvider):
 * it runs the provider when the provider is in the tree under its only child, and has exited otherwise.
 */
function paneProviderRunning(paneId: string, socket?: string, server?: string): boolean | null {
  if (!isTmuxAvailable() || !isValidPaneId(paneId)) {
    return null;
  }
  try {
    const call = tmuxCall(socket, server, ['display-message', '-t', paneId, '-p', '#{pane_dead} #{pane_pid} #{pane_current_command}']);
    if (call === null) return null;
    const status = tmuxExec(call.args, { stripTmux: true, stdio: 'pipe', timeout: 3000 }).trim();
    // Another server run owns this pane id: nothing can be told about the pane that was listed.
    if (call.marker !== null && status.includes(call.marker)) return null;
    const [dead, panePid, ...commandParts] = status.split(/\s+/);
    if (dead === '1') {
      return false;
    }
    // A login shell may be reported as "-bash".
    const command = commandParts.join(' ').replace(/^-+/, '');
    if (command === '') {
      return null;
    }
    if (!paneCurrentCommandLooksReady(command)) {
      return true;
    }
    if (process.platform === 'win32') return windowsShellRunsProvider(panePid);
    return shellHasForegroundJob(panePid);
  } catch {
    return null;
  }
}

/**
 * Whether the provider still runs in a pane of the server on `socket` (see paneProviderRunning): true, false for a pane
 * that shows its shell with nothing else in the foreground or a dead pane, null when that cannot be told.
 */
export function providerRunningInPane(paneId: string, socket?: string): boolean | null {
  return paneProviderRunning(paneId, socket);
}

/**
 * Async providerRunningInPane: the same answer, read without blocking the event loop. Callers on the event loop use this one.
 * Without tmux the exec fails, which reads as null, as the sync reader does.
 */
export async function providerRunningInPaneAsync(paneId: string, socket?: string): Promise<boolean | null> {
  if (!isValidPaneId(paneId)) return null;
  try {
    const call = tmuxCall(socket, undefined, ['display-message', '-t', paneId, '-p', '#{pane_dead} #{pane_pid} #{pane_current_command}']);
    if (call === null) return null;
    const { stdout } = await tmuxExecAsync(call.args, { stripTmux: true, timeout: 3000 });
    const [dead, panePid, ...commandParts] = stdout.trim().split(/\s+/);
    if (dead === '1') return false;
    // A login shell may be reported as "-bash".
    const command = commandParts.join(' ').replace(/^-+/, '');
    if (command === '') return null;
    if (!paneCurrentCommandLooksReady(command)) return true;
    if (process.platform === 'win32') return windowsShellRunsProviderAsync(panePid);
    return shellHasForegroundJobAsync(panePid);
  } catch {
    return null;
  }
}

/**
 * Whether tmux says the pane's process has exited (`#{pane_dead}`, set by remain-on-exit). Only an explicit answer counts:
 * a tmux error, a timeout or an unknown pane is 'unknown', never a death.
 */
export function paneLiveness(paneId: string, socket?: string): 'alive' | 'dead' | 'unknown' {
  if (!isTmuxAvailable() || !isValidPaneId(paneId)) {
    return 'unknown';
  }
  try {
    const call = tmuxCall(socket, undefined, ['display-message', '-t', paneId, '-p', '#{pane_dead}']);
    if (call === null) return 'unknown';
    const flag = tmuxExec(call.args, { stripTmux: true, stdio: 'pipe', timeout: 3000 }).trim();
    if (call.marker !== null && flag.includes(call.marker)) return 'unknown';
    if (flag === '1') return 'dead';
    return flag === '0' ? 'alive' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * What identifies the program that holds the pane's terminal: its process group (the foreground group of the pane's
 * terminal) and the start time of that group's leader. Two reads give the same value only while the same program runs
 * in the foreground; null when it cannot be told (dead pane, no terminal, ps unavailable).
 */
export function paneProviderIdentity(paneId: string, socket?: string, server?: string): string | null {
  if (!isTmuxAvailable() || !isValidPaneId(paneId)) {
    return null;
  }
  try {
    const call = tmuxCall(socket, server, ['display-message', '-t', paneId, '-p', '#{pane_dead} #{pane_pid}']);
    if (call === null) return null;
    const status = tmuxExec(call.args, { stripTmux: true, stdio: 'pipe', timeout: 3000 }).trim();
    if (call.marker !== null && status.includes(call.marker)) return null;
    const [dead, panePid] = status.split(/\s+/);
    if (dead === '1' || !/^\d+$/.test(panePid ?? '')) return null;
    if (process.platform === 'win32') return windowsProgramIdentity(Number(panePid));
    const foreground = execFileSync('ps', ['-o', 'tpgid=', '-p', panePid], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    if (!/^\d+$/.test(foreground) || Number(foreground) <= 0) return null;
    let started = '';
    try {
      // The start time is wall-clock text in the timezone and locale of the caller, and a wait outlives the process that
      // recorded it (a daemon restarted detached drops TZ): the same live process must read the same text, so the lookup
      // runs under a fixed timezone and locale.
      started = execFileSync('ps', ['-o', 'lstart=', '-p', foreground], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
        env: { ...process.env, TZ: 'UTC', LC_ALL: 'C', LANG: 'C' },
      }).trim();
    } catch (error) {
      // The group leader may have exited while its group lives on (ps finds no such process and exits with status 1): the
      // group id alone identifies it. Any other failure (a timeout, a missing ps, a signal) says nothing about the
      // leader, so the identity cannot be told now and the caller tries again; an empty start time there would look
      // like a replaced program.
      if ((error as { status?: unknown })?.status !== 1) return null;
    }
    return `${foreground}:${started}`;
  } catch {
    return null;
  }
}

/**
 * The program that holds a pane on native Windows, which has no process groups: the one direct child of the pane's root
 * process, as `<pid>:<start ticks>` (Win32_Process, see windows-process-table.ts). A pane with no child, with more than
 * one, or with a child whose start time is unknown is not told apart, so null: no wait starts for it, and a key is not sent
 * to a program that cannot be named.
 */
function windowsProgramIdentity(panePid: number): string | null {
  const children = readWindowsChildrenSync(panePid);
  if (children === null || children.length !== 1) return null;
  const [child] = children;
  return `${child.pid}:${child.startTicks}`;
}

/**
 * Whether a shell in the pane runs the provider on native Windows. The shell must have exactly one child, and the provider must
 * be that child or one below it: a worker launch leaves the provider under its runtime CLI and a supervising cmd (see
 * windowsTreeRunsProvider). False when the shell has no child, several children, or one child whose tree holds no provider (a
 * background job, or a launcher whose provider has exited): no key is sent to a shell that runs something else. Null when the
 * process table cannot tell: unreadable, the shell not listed or without a start time, or a child without one.
 */
function windowsShellRunsProvider(shellPid: string): boolean | null {
  if (!/^\d+$/.test(shellPid)) return null;
  const table = readWindowsProcessTableSync();
  return table === null ? null : windowsShellVerdict(table, Number(shellPid));
}

/** Async windowsShellRunsProvider: the same verdict, from a process table read without blocking the event loop. */
async function windowsShellRunsProviderAsync(shellPid: string): Promise<boolean | null> {
  if (!/^\d+$/.test(shellPid)) return null;
  const table = await readWindowsProcessTable();
  return table === null ? null : windowsShellVerdict(table, Number(shellPid));
}

/** The verdict on one shell from a process table; see windowsShellRunsProvider. */
function windowsShellVerdict(table: WindowsProcessTable, shellPid: number): boolean | null {
  const children = knownChildrenOf(table, shellPid);
  if (children === null) return null;
  return children.length === 1 && windowsTreeRunsProvider(table, children[0].pid);
}

/**
 * Whether the process, or a process below it through trusted parent links (see knownChildrenOf), is the provider. Null when
 * the walk met a process whose children cannot be listed and found no provider: such a child may be the provider.
 */
function windowsTreeRunsProvider(table: WindowsProcessTable, rootPid: number): boolean | null {
  const seen = new Set<number>();
  const pending = [rootPid];
  let unknown = false;
  for (let pid = pending.pop(); pid !== undefined; pid = pending.pop()) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    const entry = table.get(pid);
    if (entry === undefined) continue;
    if (isWindowsProviderProcess(entry)) return true;
    const children = knownChildrenOf(table, pid);
    if (children === null) {
      unknown = true;
    } else {
      for (const child of children) pending.push(child.pid);
    }
  }
  return unknown ? null : false;
}

// What starts the provider on native Windows: the program claude.exe; node running the script of npm's package
// (@anthropic-ai/claude-code/cli.js); or a cmd or PowerShell line that runs the claude shim (claude.cmd, claude.ps1, or bare
// claude, which cmd resolves through PATHEXT). Each is read from the program and its arguments, never from a word anywhere in
// the line: a folder named claude, a file named CLAUDE.md or a user called Claude does not start the provider.
const WINDOWS_PROVIDER_PROGRAM = /^claude\.exe$/i;
const WINDOWS_NODE_PROGRAM = /^node(\.exe)?$/i;
const WINDOWS_SHELL_PROGRAM = /^(cmd|powershell|pwsh)(\.exe)?$/i;
const WINDOWS_PROVIDER_CLI = /[\\/]@anthropic-ai[\\/]claude-code[\\/]cli\.js$/i;
const WINDOWS_PROVIDER_SHIM = /(?:^|[\\/])claude(?:\.(?:cmd|ps1|exe))?$/i;

function isWindowsProviderProcess(entry: { name: string; commandLine: string }): boolean {
  if (WINDOWS_PROVIDER_PROGRAM.test(entry.name)) return true;
  if (WINDOWS_NODE_PROGRAM.test(entry.name)) {
    // The script is the first argument that is not an option; word 0 is node itself.
    const script = windowsCommandLineWords(entry.commandLine).slice(1).find((word) => !word.startsWith('-'));
    return script !== undefined && WINDOWS_PROVIDER_CLI.test(script);
  }
  if (WINDOWS_SHELL_PROGRAM.test(entry.name)) {
    const script = windowsShellScript(entry.name, entry.commandLine);
    return script !== null && WINDOWS_PROVIDER_SHIM.test(script);
  }
  return false;
}

/** The words of a command line: a quoted run is one word without its quotes, any other word ends at a space. */
function windowsCommandLineWords(commandLine: string): string[] {
  return [...commandLine.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]);
}

/**
 * The program or script a cmd or PowerShell line runs: the word after /c or /k for cmd (cmd /s keeps one more pair of quotes
 * around a quoted path, so those are skipped), the word after -File for PowerShell. Null when the line names none.
 */
function windowsShellScript(name: string, commandLine: string): string | null {
  if (/^cmd(\.exe)?$/i.test(name)) {
    const command = /\s\/[ck]\s+([\s\S]*)$/i.exec(commandLine);
    if (command === null) return null;
    const quoted = /^"+([^"]*)/.exec(command[1]);
    return quoted ? quoted[1] : (/^\S*/.exec(command[1])?.[0] ?? '');
  }
  const words = windowsCommandLineWords(commandLine);
  const file = words.findIndex((word) => /^-file$/i.test(word));
  return file === -1 ? null : (words[file + 1] ?? null);
}

/**
 * Whether the shell was started with a script or a `-c` command, not as a plain interactive shell. Arguments are read from the
 * start. `-i` (also inside a cluster such as `-ci`) and `--rcfile`, `--init-file`, `--emulate` mean an interactive shell. `-o`,
 * `+o`, `-O` and `+O` take the next argument as their value (`-euo pipefail` included), which is skipped and not read as a
 * script. Any child of such a shell counts as its provider, so a background job of the shell counts too.
 */
function shellRunsCommand(shellPid: string): boolean {
  return shellArgvRunsCommand(
    execFileSync('ps', ['-o', 'args=', '-p', shellPid], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }),
  );
}

/** Reads a shell's argument list, `ps -o args=` output with the program first; see shellRunsCommand. */
function shellArgvRunsCommand(psArgs: string): boolean {
  const argv = psArgs.trim().split(/\s+/).slice(1);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    // The first operand that is not an option is the script the shell runs.
    if (!/^[-+]/.test(arg)) return true;
    if (/^--(rcfile|init-file|emulate)(=|$)/.test(arg)) return false;
    if (arg.startsWith('--')) continue;
    const letters = arg.slice(1);
    if (letters.includes('i')) return false;
    if (arg.startsWith('-') && letters.includes('c')) return true;
    // -o and -O take the next argument as their value, so that argument is not read as a script.
    if (/[oO]/.test(letters)) i += 1;
  }
  return false;
}

/** Whether any process has the shell as its parent. */
function shellHasChild(shellPid: string): boolean {
  return listingHasChild(
    execFileSync('ps', ['-A', '-o', 'ppid='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }),
    shellPid,
  );
}

/** Whether a `ps -A -o ppid=` listing has a process whose parent is `shellPid`. */
function listingHasChild(ppidListing: string, shellPid: string): boolean {
  return ppidListing.split('\n').some((line) => line.trim() === shellPid);
}

/** True when a job other than the shell itself holds the terminal of the pane's shell; null when ps cannot tell. */
function shellHasForegroundJob(shellPid: string): boolean | null {
  if (!/^\d+$/.test(shellPid)) {
    return null;
  }
  try {
    const groups = parseProcessGroups(
      execFileSync('ps', ['-o', 'pgid=,tpgid=', '-p', shellPid], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
      }),
    );
    if (groups === null) return null;
    if (groups.tpgid !== groups.pgid) return true;
    // A script or `-c` shell runs its child in its own group, so the terminal's group does not show the child.
    return shellRunsCommand(shellPid) && shellHasChild(shellPid);
  } catch {
    return null;
  }
}

/**
 * Reads the process group and the terminal's foreground group from `ps -o pgid=,tpgid=`. Null when ps gave no two ids, or when
 * the process has no controlling terminal (tpgid -1).
 */
function parseProcessGroups(output: string): { pgid: string; tpgid: string } | null {
  const [pgid = '', tpgid = ''] = output.trim().split(/\s+/);
  if (!/^\d+$/.test(pgid) || !/^-?\d+$/.test(tpgid) || Number(tpgid) < 0) return null;
  return { pgid, tpgid };
}

/** Async shellHasForegroundJob: the same answer, read without blocking the event loop. */
async function shellHasForegroundJobAsync(shellPid: string): Promise<boolean | null> {
  if (!/^\d+$/.test(shellPid)) return null;
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'pgid=,tpgid=', '-p', shellPid], { encoding: 'utf8', timeout: 3000 });
    const groups = parseProcessGroups(stdout);
    if (groups === null) return null;
    if (groups.tpgid !== groups.pgid) return true;
    return (await shellRunsCommandAsync(shellPid)) && (await shellHasChildAsync(shellPid));
  } catch {
    return null;
  }
}

/** Async shellRunsCommand. */
async function shellRunsCommandAsync(shellPid: string): Promise<boolean> {
  const { stdout } = await execFileAsync('ps', ['-o', 'args=', '-p', shellPid], { encoding: 'utf8', timeout: 3000 });
  return shellArgvRunsCommand(stdout);
}

/** Async shellHasChild. */
async function shellHasChildAsync(shellPid: string): Promise<boolean> {
  const { stdout } = await execFileAsync('ps', ['-A', '-o', 'ppid='], { encoding: 'utf8', timeout: 3000 });
  return listingHasChild(stdout, shellPid);
}