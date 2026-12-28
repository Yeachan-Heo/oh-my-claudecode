import type { ChatEvent } from '../types.js';
/** One JSON object per line, with the fields of ChatEvent and `ts` as an ISO time. */
export declare function parseReplayLine(raw: string, line: number): ChatEvent;
/** Reads a replay file of chat events in file order. */
export declare function readReplayFile(file: string): ChatEvent[];
