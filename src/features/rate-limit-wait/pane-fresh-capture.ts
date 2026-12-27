/**
 * Pane Fresh Capture
 *
 * Tracks per-pane scrollback position (history_size) and a fingerprint of the
 * visible pane tail in a state file. Returns only pane lines that are new since
 * the last scan, preventing stale pane history from re-alerting after blockers
 * are resolved. Output that does not move history_size (viewport redraws, a
 * saturated scrollback, clear-history) is detected through the tail fingerprint
 * only when the caller opts in (`detectViewportChanges`).
 *
 * Security: pane IDs are validated before use in shell commands.
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmuxExec } from '../../cli/tmux-utils.js';

const STATE_FILE = 'pane-tail-positions.json';

/** State key suffix that stores the tail fingerprint next to a pane's history_size. */
const TAIL_KEY_SUFFIX = ':tail';

/** Default maximum new lines to surface per capture. */
const DEFAULT_MAX_LINES = 15;

/** Valid tmux pane ID format: %0, %1, %123, etc. */
function isValidPaneId(paneId: string): boolean {
  return /^%\d+$/.test(paneId);
}

type PaneTailState = Record<string, number>;

function readPaneTailState(stateDir: string): PaneTailState {
  const path = join(stateDir, STATE_FILE);
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as PaneTailState;
      }
    }
  } catch {
    // corrupt or missing — start fresh
  }
  return {};
}

function writePaneTailState(stateDir: string, state: PaneTailState): void {
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, STATE_FILE), JSON.stringify(state), { mode: 0o600 });
  } catch {
    // best-effort — never block alert path on write failure
  }
}

/** Reset saved pane cursors so a new usage profile can recapture live prompts. */
export function resetPaneTailPositions(stateDir: string): void {
  writePaneTailState(stateDir, {});
}

/**
 * Get the current scrollback history size for a tmux pane.
 * Returns null when the pane is dead, does not exist, the ID is not a pane ID,
 * or tmux is unavailable.
 */
export function getPaneHistorySize(paneId: string): number | null {
  if (!isValidPaneId(paneId)) {
    return null;
  }
  try {
    const raw = tmuxExec(
      ['display-message', '-t', paneId, '-p', '#{pane_dead} #{history_size}'],
      { stripTmux: true, timeout: 3000 },
    ).trim();

    const parts = raw.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      const [paneDeadRaw, historySizeRaw] = parts;
      if (paneDeadRaw === '1') {
        return null;
      }
      const n = parseInt(historySizeRaw ?? '', 10);
      return Number.isFinite(n) && n >= 0 ? n : null;
    }

    // Backward-compatible fallback if tmux returns only history_size.
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * Capture the pane content, including `lines` lines of scrollback above the screen.
 * Returns null when tmux fails or times out, so a failed read is not taken for an empty screen.
 */
function capturePaneLines(paneId: string, lines: number): string | null {
  try {
    const safeLines = Math.max(1, Math.min(500, Math.floor(lines)));
    return tmuxExec(
      ['capture-pane', '-t', paneId, '-p', '-S', `-${safeLines}`],
      { stripTmux: true, timeout: 5000 },
    ) ?? '';
  } catch {
    return null;
  }
}

/**
 * Keep the newest `count` non-blank lines of captured pane content.
 * Each returned line ends with a newline. Blank rows that tmux pads below the
 * cursor are dropped, and the result never exceeds `count` lines.
 */
function newestLines(captured: string, count: number): string {
  const keep = Math.max(1, Math.floor(count));
  const lines = captured.split('\n').filter((line) => line.trim() !== '');
  return lines.slice(-keep).map((line) => `${line}\n`).join('');
}

/** Short numeric fingerprint of pane text, so the state file keeps one numeric shape. */
function fingerprint(text: string): number {
  return parseInt(createHash('sha256').update(text).digest('hex').slice(0, 12), 16);
}

/** Options for getNewPaneTail. */
export interface PaneTailOptions {
  /**
   * Also return the tail when the visible screen changed while history_size stayed
   * the same (viewport redraws, a saturated scrollback, clear-history). Off by default:
   * a live footer such as the HUD changes on every tick and would re-surface old lines.
   */
  detectViewportChanges?: boolean;
}

/**
 * Return the pane tail (the newest `maxLines` non-blank lines) when the pane has new
 * output since the last successful scan for this pane ID.
 *
 * Returns an empty string when:
 * - The pane no longer exists (terminated / superseded session)
 * - The capture failed (the saved position is kept, so the next scan compares with
 *   the last screen that was read)
 * - No new output since the last scan (stale): history_size did not grow and,
 *   unless `detectViewportChanges` is set, nothing else is checked
 * - The pane ID format is invalid
 *
 * On the very first scan for a pane, returns the recent tail (up to
 * `maxLines`) so the first stop-event notification always carries context.
 * When history_size grew, the whole bounded tail is returned, because a menu
 * redrawn in place can add only one history row. With `detectViewportChanges`,
 * the tail is also returned when history_size did not grow but the visible tail changed.
 *
 * @param paneId   tmux pane ID (e.g. "%3")
 * @param stateDir directory for persisting per-pane positions
 * @param maxLines maximum new lines to surface (default 15)
 * @param options  see PaneTailOptions
 */
export function getNewPaneTail(
  paneId: string,
  stateDir: string,
  maxLines: number = DEFAULT_MAX_LINES,
  options: PaneTailOptions = {},
): string {
  if (!isValidPaneId(paneId)) {
    return '';
  }

  const currentSize = getPaneHistorySize(paneId);
  if (currentSize === null) {
    // Pane gone or tmux unavailable — silently skip rather than replay stale content.
    return '';
  }

  const state = readPaneTailState(stateDir);
  const lastSize = state[paneId] ?? -1;
  const lastFingerprint = state[paneId + TAIL_KEY_SUFFIX];

  const captured = capturePaneLines(paneId, maxLines);
  if (captured === null) {
    // Capture failed: keep the saved position and fingerprint. Storing a fingerprint of
    // an empty read would make the next unchanged screen look new.
    return '';
  }
  const tail = newestLines(captured, maxLines);
  const tailFingerprint = fingerprint(tail);

  state[paneId] = currentSize;
  state[paneId + TAIL_KEY_SUFFIX] = tailFingerprint;
  writePaneTailState(stateDir, state);

  if (lastSize < 0) {
    // First scan for this pane — emit a bounded recent tail for initial context.
    return tail;
  }

  if (currentSize > lastSize) {
    // Output reached scrollback. A menu redrawn in place can add only one history
    // row while its other rows stay on screen, so return the whole bounded tail.
    return tail;
  }

  // history_size did not grow, yet output can still reach the screen: the
  // scrollback sits at history-limit, or clear-history lowered it. Opt-in only.
  if (options.detectViewportChanges && lastFingerprint !== undefined && lastFingerprint !== tailFingerprint) {
    return tail;
  }

  // No new output since last scan — stale, suppress.
  return '';
}
