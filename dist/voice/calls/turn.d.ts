import type { CallPolicy } from './config.js';
import type { ConsultInput } from './core.js';
export declare const MAX_SPOKEN_CHARS = 400;
export declare const POLICY_LINES: Record<CallPolicy, string>;
export declare function turnPrompt(input: ConsultInput): string;
/** Takes the line to speak from the reply. Anything else is an error. */
export declare function parseSpoken(reply: string): string;
export declare function consultTurn(input: ConsultInput, run?: (prompt: string) => Promise<string>): Promise<string>;
