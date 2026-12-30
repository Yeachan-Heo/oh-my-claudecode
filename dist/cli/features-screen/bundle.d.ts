/**
 * Bundle views of the `omc features` screen: the looks and counters of a bundle, its line in the home list, its rows and
 * its detail page.
 */
import type { BundleView } from '../../features/feature-panel/types.js';
import { type Body, type Line, type Look, type Page } from './layout.js';
import { type ScreenState, type View } from './state.js';
/** The state words of a bundle. A bundle that needs setup is on; a feature that needs a check may work all the same. */
export declare const BUNDLE_LOOKS: Record<BundleView['state'], Look>;
/** What Space does on a bundle, for the keys at the bottom. */
export declare function bundleAction(state: ScreenState, view: BundleView): string;
/**
 * One line of a bundle in the home list: sign, title, state, counter. The counter goes first when the line gets short, then the
 * state word. `side`: the description stands next to the list, which leaves no room for the counter.
 */
export declare function bundleLine(state: ScreenState, view: BundleView, selected: boolean, width: number, side: boolean): Line;
/**
 * A bundle among the results of a search, in a list of `width` columns: the state, the title, then the word `bundle` when the title
 * and the word both fit beside the state. The title takes what is left, so the word never runs past the edge of the list.
 */
export declare function foundBundleLine(state: ScreenState, view: BundleView, selected: boolean, width: number): Line;
/** The bundle view: a line for the about row, the headings, each switch of the bundle and each `more`. */
export declare function bundleBody(state: ScreenState, view: Extract<View, {
    name: 'bundle';
}>, width: number, height: number): Body;
/** The whole description of a bundle: how it stands, what it is for, what turning it on does, and how to make it smaller. */
export declare function bundleDetailsPage(page: Page, state: ScreenState, id: string): void;
/** The state of a bundle in words, for example '◑ partly 1 of 2 · 0 of 9 add-ons'. The counter goes when the words need more than `room`. */
export declare function bundleState(state: ScreenState, view: BundleView, room: number): Line;
