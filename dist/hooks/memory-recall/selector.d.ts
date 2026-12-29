/**
 * Model selector of the async recall worker (OMC_MEMORY_SELECTOR=model). The model reads the question and the title and
 * summary of each approved item, and answers with the identifiers of the items that answer it. The identifiers must all
 * be in the list: one unknown identifier rejects the whole answer. The model call itself is made by the caller (the worker
 * runs the claude child), so this module stays free of process handling.
 */
import type { Candidate } from './candidates.js';
/** The model answers with text: the caller returns it, or null when the call failed or timed out. */
export type ModelRunner = (prompt: string) => Promise<string | null>;
export type SelectorFailure = 'no-answer' | 'invalid-answer' | 'unknown-id';
export type Selection = {
    ok: true;
    ids: string[];
} | {
    ok: false;
    reason: SelectorFailure;
};
/** OMC_MEMORY_SELECTOR: model selects with the model; anything else is off (the scored selection). */
export declare function selectorModel(env?: NodeJS.ProcessEnv): boolean;
/** The prompt for the model: the question and the notes it may pick from, with their identifiers. */
export declare function selectorPrompt(question: string, pool: Candidate[]): string;
/** The selection in the model's answer. Null, a broken answer, or one identifier outside the list rejects the whole answer. */
export declare function parseSelectorAnswer(answer: string | null, pool: Candidate[]): Selection;
/** One selection over the pool. An empty pool is no call and an empty selection. */
export declare function selectWithModel(question: string, pool: Candidate[], runModel: ModelRunner): Promise<Selection>;
