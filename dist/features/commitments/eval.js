/**
 * Scores recorded model answers against the sources that should have been proposed. Each answer goes through the
 * same check as `scan`, so the score measures the model and the checks together. Precision and recall are summed
 * over all samples, and a ratio with no items in its denominator is null.
 */
import { parseAnswer } from "./scan.js";
import { CommitmentError, EXIT_REFUSED } from "./store.js";
/** Reads the samples file: `{"samples":[{"messages":[...],"modelOutput":"...","expected":["tg:1:42"]}]}`. */
export function loadSamples(text) {
    const data = JSON.parse(text);
    if (!Array.isArray(data.samples)) {
        throw new CommitmentError('eval file must hold {"samples": [...]}', EXIT_REFUSED);
    }
    return data.samples.map((sample) => {
        if (!Array.isArray(sample.messages) ||
            typeof sample.modelOutput !== "string" ||
            !Array.isArray(sample.expected) ||
            !sample.expected.every((source) => typeof source === "string")) {
            throw new CommitmentError("each eval sample needs messages, modelOutput and expected", EXIT_REFUSED);
        }
        return { messages: sample.messages, modelOutput: sample.modelOutput, expected: sample.expected };
    });
}
export function evaluate(samples) {
    let invalidAnswers = 0;
    let expectedTotal = 0;
    let predictedTotal = 0;
    let truePositives = 0;
    for (const sample of samples) {
        const expected = new Set(sample.expected);
        expectedTotal += expected.size;
        let predicted = new Set();
        try {
            predicted = new Set(parseAnswer(sample.modelOutput, sample.messages).proposals.map((item) => item.source));
        }
        catch (error) {
            if (!(error instanceof CommitmentError))
                throw error;
            invalidAnswers++;
        }
        predictedTotal += predicted.size;
        for (const source of predicted) {
            if (expected.has(source))
                truePositives++;
        }
    }
    return {
        samples: samples.length,
        invalidAnswers,
        expected: expectedTotal,
        predicted: predictedTotal,
        truePositives,
        precision: predictedTotal === 0 ? null : truePositives / predictedTotal,
        recall: expectedTotal === 0 ? null : truePositives / expectedTotal,
    };
}
