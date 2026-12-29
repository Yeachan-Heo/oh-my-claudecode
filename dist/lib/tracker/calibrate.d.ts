/**
 * Calibration of the duplicate verdict: a logistic regression (gradient descent with an L2 penalty) over issues labelled
 * `duplicate`. Each such issue is a draft; the issue it names as `duplicate of #N` is the positive pair, and the
 * highest-scored other issue that is not a duplicate of the same original is the negative. The model is kept in .omc/tracker/fit.json of the worktree root and read
 * by dupcheck.
 */
import { type GhRunner } from './gh.js';
/** Order of the values in featureVector (score.ts). A model with another order is refused. */
export declare const FEATURE_NAMES: string[];
export declare const MIN_DUPLICATE_PAIRS = 10;
export interface LogisticModel {
    features: string[];
    weights: number[];
    bias: number;
    samples: number;
    trainedAt: string;
}
export interface Sample {
    x: number[];
    y: 0 | 1;
}
export declare function sigmoid(z: number): number;
export declare function predict(model: LogisticModel, x: number[]): number;
export declare function fitLogistic(samples: Sample[]): {
    weights: number[];
    bias: number;
};
export declare function trainModel(samples: Sample[], now?: Date): LogisticModel;
/** Share of samples on the right side of 0.5. */
export declare function accuracy(model: LogisticModel, samples: Sample[]): number;
/** The model file under the state directory of the worktree that holds cwd, so a calibration run from a subdirectory is read back. */
export declare function fitPath(cwd: string): string;
export declare function saveModel(cwd: string, model: LogisticModel): string;
/** The stored model, or undefined when there is none. A model with other features is refused, not used silently. */
export declare function loadModel(cwd: string): LogisticModel | undefined;
export interface CalibrationData {
    samples: Sample[];
    duplicatePairs: number;
}
/**
 * Pairs from the repository: for each issue labelled `duplicate` whose original is among the first CALIBRATION_LIMIT
 * issues, the original is the positive and the negative is the highest-scored issue that is not labelled `duplicate`
 * and does not name the same original. The draft is the duplicate
 * itself, scored against all other issues, so the references in its body are not used as a feature.
 */
export declare function collectSamples(run: GhRunner): Promise<CalibrationData>;
export declare function calibrate(run: GhRunner, cwd: string): Promise<{
    model: LogisticModel;
    file: string;
    duplicatePairs: number;
    accuracy: number;
}>;
