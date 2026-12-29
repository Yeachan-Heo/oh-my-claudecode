/**
 * Scores recorded model answers against the sources that should have been proposed. Each answer goes through the
 * same check as `scan`, so the score measures the model and the checks together. Precision and recall are summed
 * over all samples, and a ratio with no items in its denominator is null.
 */
import { type BatchMessage } from "./scan.js";
export interface EvalSample {
    messages: BatchMessage[];
    /** The model answer as it was recorded; `scan` would receive the same text. */
    modelOutput: string;
    /** Sources of the owner's promises that should be proposed. */
    expected: string[];
}
export interface EvalReport {
    samples: number;
    /** Samples whose answer failed the answer check as a whole; they propose nothing. */
    invalidAnswers: number;
    expected: number;
    predicted: number;
    truePositives: number;
    precision: number | null;
    recall: number | null;
}
/** Reads the samples file: `{"samples":[{"messages":[...],"modelOutput":"...","expected":["tg:1:42"]}]}`. */
export declare function loadSamples(text: string): EvalSample[];
export declare function evaluate(samples: readonly EvalSample[]): EvalReport;
