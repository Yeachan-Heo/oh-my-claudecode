/**
 * Filepath answers of human-ask nodes. A source file is resolved and hashed
 * when the answer is recorded; a published field is then copied into
 * `<runDir>/artifacts/`, so the result outlives the working tree. Copies share
 * one cap per run, and sweeping the run directory (`omc graph gc`) removes them.
 */
import type { GraphHumanAnswer, GraphHumanAnswerFile, GraphHumanAskField } from "../types.js";
import type { RunDirHandle } from "./run-dir.js";
/** Total size of published files per run. */
export declare const PUBLISH_LIMIT_BYTES: number;
/** One published artifact of a run. */
export interface RunArtifact {
    readonly name: string;
    readonly size: number;
    readonly sha256: string;
    readonly bytes: Buffer;
}
export declare function sha256Hex(bytes: Buffer): string;
/**
 * Resolves a typed path from the answer CLI: a relative path is taken from `baseDir` (the answerer's
 * directory), and the real path must be a regular file under one of `roots`, the roots the runner's
 * poll accepts (its project and the run directory). Its digest is recorded.
 */
export declare function sourceFileValue(baseDir: string, roots: readonly string[]): (field: GraphHumanAskField, raw: unknown) => GraphHumanAnswerFile;
/**
 * Copies each published field's file into `<runDir>/artifacts/` and returns the
 * answer with those fields pointing at the copies. Throws when the copies would
 * exceed the per-run cap, or when a source changed since its digest was taken.
 */
export declare function publishAnswerFiles(runDir: RunDirHandle, activationId: string, answer: GraphHumanAnswer, publish: readonly string[]): GraphHumanAnswer;
/**
 * Removes the copies that `publishAnswerFiles` made for an answer that did not
 * land (it lost the decision race). Only this answer's own published names are removed.
 */
export declare function removePublishedFiles(runDir: RunDirHandle, answer: GraphHumanAnswer, publish: readonly string[]): void;
/** Lists the run's published artifacts with their digests (empty when there are none). */
export declare function listRunArtifacts(runDir: RunDirHandle): RunArtifact[];
