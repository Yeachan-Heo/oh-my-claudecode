import { type GhRunner } from '../../features/session-pr/bind.js';
export interface PrCommandOptions {
    session?: string;
    cwd?: string;
    gh?: GhRunner;
}
export interface PrListOptions {
    session?: string;
    /** Bare pull request number, as typed on the command line. */
    pr?: string;
    cwd?: string;
}
/** Commander option parser for `--pr <number>`. */
export declare function parsePrNumberOption(value: string): number;
/** `omc pr bind <number|#N|url>`. */
export declare function prBindCommand(reference: string, options?: PrCommandOptions): number;
/** `omc pr list [--session id] [--pr n]`. Prints one line per binding; nothing when there is none. */
export declare function prListCommand(options?: PrListOptions): number;
/** `omc pr unbind <number|#N|url> [--session id]`. A number bound in two repositories needs the URL. */
export declare function prUnbindCommand(reference: string, options?: PrCommandOptions): number;
