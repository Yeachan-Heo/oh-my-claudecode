/**
 * The reading pages of the `omc features` screen: details, confirmation, results, saving, diagnosis, help, menu and the
 * bundle detail page switch that gives the lines of a reading view.
 */
import { Page, type Body } from './layout.js';
import { type LogEntry, type ReadingView, type ScreenState } from './state.js';
/** What happened to each change. The ones that did not go through come first. */
export declare function resultLines(page: Page, entries: readonly LogEntry[]): void;
/** For example '2 saved, 1 refused'. */
export declare function resultCount(entries: ReadonlyArray<Pick<LogEntry, 'status'>>): string;
export declare function readingBody(state: ScreenState, view: ReadingView, width: number, height: number): Body;
