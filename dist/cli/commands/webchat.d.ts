/**
 * `omc webchat`: moves code context to a web chat by the clipboard and applies the answer.
 *
 *   omc webchat copy [--add f]... [--read f]... [--map] "instructions"
 *   omc webchat paste [--dry-run] [--from-file f]
 *   omc webchat run [--add f]... [--read f]... [--map] "instructions"
 *
 * Off unless OMC_WEBCHAT=1. Pasting into the chat and copying its answer stay manual.
 * The flow follows an idea from the copy-paste usage docs of aider (Apache-2.0); no code is taken.
 */
import { Command } from 'commander';
import type { Readable } from 'node:stream';
export declare function webchatEnabled(env?: NodeJS.ProcessEnv): boolean;
/**
 * Lines of an input: read from the start, handed out one per call; null once the input has ended.
 * On a terminal a line typed before a call is dropped, so a stray Enter cannot answer a prompt the user has not seen yet.
 */
export declare function stdinLines(input: Readable, interactive: boolean): {
    next(): Promise<string | null>;
    closed(): boolean;
    close(): void;
};
export declare function webchatCommand(): Command;
