import type { ConsultInput } from './core.js';
export declare function turnPrompt(input: ConsultInput): string;
/** Takes the line to speak from the reply. Anything else is an error. */
export declare function parseSpoken(reply: string): string;
export declare function consultTurn(input: ConsultInput, run?: (prompt: string) => Promise<string>): Promise<string>;
