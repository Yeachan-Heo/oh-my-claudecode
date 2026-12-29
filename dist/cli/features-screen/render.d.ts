/**
 * Draws the `omc features` screen: a state and a size give the lines of one frame. Nothing here writes to the terminal.
 *
 * Every state has a sign and a word, so it reads the same without colour. A frame leaves the last column free: a character there
 * makes some terminals wrap the line or lose the character.
 */
import type { PanelModel } from '../../features/feature-panel/types.js';
import { type Layout, type ScreenState } from './state.js';
export interface Size {
    columns: number;
    rows: number;
}
export interface Frame {
    /** One text per terminal row. */
    lines: string[];
    layout: Layout;
}
/** The lines of one frame, exactly `size.rows` of them, and what the state must know about it. */
export declare function render(state: ScreenState, size: Size, options: {
    color: boolean;
}): Frame;
/** What the normal screen shows after the features screen is closed. Empty when nothing was tried. */
export declare function closingLines(state: ScreenState, options: {
    columns: number;
    color: boolean;
}): string[];
/** The list as plain text, for a terminal that cannot show the screen. */
export declare function plainLines(model: PanelModel): string[];
