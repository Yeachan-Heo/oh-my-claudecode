import type { DebugArgs } from './tool.js';
/** The text of a thrown error. The adapter's messages carry program-controlled text, so they are framed like the rest of the output. */
export declare function errorText(error: unknown): string;
export declare function runDebugAction(args: DebugArgs): Promise<string>;
/** Drops escape sequences and control characters, keeping tab, newline and carriage return. */
export declare function stripControl(text: string): string;
/** The time limit of an action in milliseconds: the timeout argument in seconds, clamped to 5 to 300. */
export declare function timeoutMs(args: DebugArgs): number;
