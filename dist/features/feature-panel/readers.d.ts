/**
 * The second source of a switch: the state of a feature when no layer sets its variable. Each reader calls the function the
 * feature itself uses to decide, so the panel and the feature cannot disagree. The reader gets the environment without the
 * switch variable, so only the second source can answer.
 *
 * A reader that returns `null` cannot tell from what it has; the panel then shows the feature's `whenUnset` state. A reader
 * that is not in READERS is not reachable from here yet, and its feature shows `whenUnset` too.
 */
import type { ReaderName, Source } from './types.js';
/** The value a variable has in the first layer that sets it, with the source of that layer. Undefined when no layer does. */
export type ReaderLookup = (name: string) => {
    value: unknown;
    source: Source;
} | undefined;
export interface ReaderContext {
    /** The process environment without the switch variable. */
    env: NodeJS.ProcessEnv;
    /** The layers of the panel. A reader that combines several variables names the source of its answer from here. */
    lookup: ReaderLookup;
    /** The project directory the panel runs in. */
    cwd: string;
    /** The home directory that holds the feature's own files. */
    home: string;
}
export interface ReaderOutcome {
    on: boolean;
    /** Where the answer comes from. `default` when the answer is a rule of the code, not a file. */
    source: Source;
}
/** `null` when the reader cannot tell: the panel then shows the feature's `whenUnset` state. */
export type Reader = (context: ReaderContext) => ReaderOutcome | null;
export declare const READERS: Partial<Record<ReaderName, Reader>>;
