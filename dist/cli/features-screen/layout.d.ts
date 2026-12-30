/**
 * Shared layout for the `omc features` screen: the line and colour primitives, the scrolling Page, the words and signs of a
 * switch, and the description and effect helpers that the pages and the frame share.
 */
import type { Effect, FeatureView } from '../../features/feature-panel/types.js';
import type { About } from './rows.js';
import { type Control, type Layout, type ScreenState } from './state.js';
/** Below this many columns there are no descriptions and the states use short words. */
export declare const WIDE = 60;
export type Tone = 'dim' | 'strong' | 'good' | 'warn' | 'bad' | 'accent';
export type Span = string | readonly [text: string, ...tones: Tone[]];
export type Line = readonly Span[];
/** One line of plain text: no escape sequence, control character or bidirectional mark reaches the terminal. */
export declare function clean(text: string): string;
export declare function widthOf(line: Line): number;
/** The line cut or filled to exactly `width` columns. */
export declare function fit(line: Line, width: number): Line;
/** Turns a line into text of at most `width` columns. The text is cut first and coloured after, so a cut never leaves a colour open. */
export declare function painter(color: boolean): (line: Line, width: number) => string;
export declare function wrap(text: string, width: number): string[];
/** A line with something at its right edge. The left part is cut when both do not fit. */
export declare function bar(left: Line, right: Line, width: number): Line;
/** The first `count` lines of a wrapped text. The last one ends with `…` when something is left out. */
export declare function clip(wrapped: string[], count: number, width: number): string[];
/** The body of a view starts one column in, so it stands two columns narrower than the terminal. */
export declare function isWide(width: number): boolean;
/** The lines of a view that scrolls. */
export declare class Page {
    readonly width: number;
    readonly lines: Line[];
    readonly anchors: number[];
    constructor(width: number);
    get wide(): boolean;
    /** The next line is a switch or a menu option. */
    anchor(): void;
    line(...spans: Span[]): void;
    blank(): void;
    /** Wrapped text at `indent`. `lead` stands in front of the first line, or above it when it is too wide. */
    text(text: string, indent: number, lead?: Line, ...tones: Tone[]): void;
}
export interface Look {
    sign: string;
    word: string;
    /** For a narrow terminal. */
    short: string;
    tones: Tone[];
}
export declare const LOOKS: {
    on: {
        sign: string;
        word: string;
        short: string;
        tones: "good"[];
    };
    check: {
        sign: string;
        word: string;
        short: string;
        tones: "warn"[];
    };
    off: {
        sign: string;
        word: string;
        short: string;
        tones: "dim"[];
    };
    depends: {
        sign: string;
        word: string;
        short: string;
        tones: never[];
    };
    custom: {
        sign: string;
        word: string;
        short: string;
        tones: "accent"[];
    };
};
/** How a switch looks. A feature that is on but lacks something never gets the look of one that works. */
export declare function lookOf(control: Pick<Control, 'view' | 'feature' | 'isOption'>): Look;
export declare const STATE_WIDTH = 15;
export declare const SHORT_STATE_WIDTH = 10;
/** The sign and the word of a switch, or of the change that waits for it. */
export declare function stateCell(state: ScreenState, control: Control, wide: boolean): Span;
export declare const APPLIES_TEXT: Record<FeatureView['appliesAfter'], string>;
export declare function pointer(selected: boolean): Span;
export declare function titleSpan(text: string, selected: boolean): Span;
export interface Body {
    lines: Line[];
    layout: Omit<Layout, 'fits'>;
    /** Shown at the right end of the title. */
    position: string;
}
/** The longest title of a feature, and of a group plus one space. */
export declare const TITLE_WIDTH = 40;
/** A note next to a title needs this many columns to say anything. */
export declare const NOTE_WIDTH = 28;
/** The description under a list: `height` lines without blank ones. */
export declare function aboutBelow(about: About, width: number, height: number): Line[];
/** The description next to a list: the title, then each part under its heading. */
export declare function aboutBeside(about: About, width: number, height: number): Line[];
export declare function effectLines(page: Page, effects: readonly Effect[], indent: number): void;
