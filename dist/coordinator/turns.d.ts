import { type RegistryEntry } from './registry.js';
export declare function entryOf(session: string): RegistryEntry;
export declare function sendPrompt(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Record<string, unknown>;
export declare function waitTurn(args: Record<string, unknown>, env: NodeJS.ProcessEnv, afterSeq: number, timeoutMs: number): Promise<Record<string, unknown>>;
export declare function readTurn(args: Record<string, unknown>): Record<string, unknown>;
export declare function readTail(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Record<string, unknown>;
export declare function registerSession(args: Record<string, unknown>, env: NodeJS.ProcessEnv): Record<string, unknown>;
