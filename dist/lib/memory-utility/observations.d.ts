/**
 * The observation store: one JSON line per observation in .omc/memory/utility/observations.jsonl. Rows carry memory
 * ids, labels and evidence tiers only; no memory text, prompt or tool output is stored.
 */
import { type UtilityObservation } from './types.js';
/** OMC_MEMORY_UTILITY=1 turns the observation hooks, the owner feedback and the ranking effect on. Default off. */
export declare function utilityEnabled(env?: NodeJS.ProcessEnv): boolean;
export declare function utilityDir(root: string): string;
export declare function observationsPath(root: string): string;
/** sha256 of the JSON of the parts: the same parts give the same id. */
export declare function observationId(parts: readonly unknown[]): string;
/** A row the store and the reducer accept. The id count must fit the scope: one for item, at least one for set. */
export declare function isUtilityObservation(value: unknown): value is UtilityObservation;
export declare function appendObservation(root: string, observation: UtilityObservation): void;
/** Every valid row in file order. A damaged or foreign line is skipped, not an error. */
export declare function readObservations(root: string): UtilityObservation[];
