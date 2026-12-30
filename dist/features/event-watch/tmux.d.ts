import type { WatchEmit } from './git.js';
export interface PaneSample {
    id: string;
    /** The tail of the pane as captured; null when the read failed, and then the pane keeps its stored state. */
    content: string | null;
}
interface PaneState {
    hash: string;
    changedAtMs: number;
    staleReported: boolean;
    /** Non-empty lines delivered by the last sample. A keyword line is reported when it is not among them. */
    lines: ReadonlySet<string>;
}
export interface TmuxState {
    panes: Map<string, PaneState>;
}
export interface TmuxOptions {
    /** A pane whose tail is unchanged this long is reported once. */
    staleMs: number;
    /** A new line that contains one of these words is reported. */
    keywords: readonly string[];
}
export declare function createTmuxState(): TmuxState;
/** The panes of the tmux server now; null when tmux is not available. */
export declare function sampleTmuxPanes(): PaneSample[] | null;
/**
 * One sampling pass. A pane seen for the first time is a baseline. A pane whose
 * tail stays the same for `staleMs` is reported once as tmux-stale. Every line
 * that is not among the lines delivered by the previous sample and contains a
 * keyword is reported as tmux-keyword, with token values masked; a line that
 * nothing delivered is retried on the next sample, even when the pane did not
 * change. The keyword id holds the sampling time, so the same line that shows up
 * again later is a new event. A pane whose read failed keeps its stored state.
 */
export declare function observeTmuxPanes(state: TmuxState, panes: readonly PaneSample[], nowMs: number, options: TmuxOptions, emit: WatchEmit): Promise<void>;
export {};
