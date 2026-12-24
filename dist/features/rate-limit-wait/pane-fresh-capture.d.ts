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
/** Reset saved pane cursors so a new usage profile can recapture live prompts. */
export declare function resetPaneTailPositions(stateDir: string): void;
/**
 * Get the current scrollback history size for a tmux pane.
 * Returns null when the pane is dead, does not exist, the ID is not a pane ID,
 * or tmux is unavailable.
 */
export declare function getPaneHistorySize(paneId: string): number | null;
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
export declare function getNewPaneTail(paneId: string, stateDir: string, maxLines?: number, options?: PaneTailOptions): string;
