/**
 * Human-ask answer rules shared by the answer CLI, the file-backed prompter
 * and the runner. Pure: no I/O. A filepath field is checked through the
 * caller's `fileOf`, so each side decides how a file is resolved and trusted.
 */
import type { GraphHumanAnswer, GraphHumanAnswerFile, GraphHumanAskField } from "./types.js";
/** Rejected answer. The message always starts with the `invalid_request` code. */
export declare class HumanAnswerInvalidError extends Error {
    readonly code = "invalid_request";
    constructor(message: string);
}
/**
 * Checks an answer object against the node's fields: unknown keys and missing
 * required fields are refused; every value must match its field type. Filepath
 * values are handed to `fileOf` and must come back as `{path, sha256}`.
 */
export declare function checkHumanAnswer(fields: readonly GraphHumanAskField[], value: unknown, fileOf: (field: GraphHumanAskField, raw: unknown) => GraphHumanAnswerFile): GraphHumanAnswer;
/**
 * Stored-file check for answers read back from a decision artifact: the value
 * must be `{path, sha256}` with an absolute path inside one of `roots`.
 */
export declare function storedFileValue(roots: readonly string[]): (field: GraphHumanAskField, raw: unknown) => GraphHumanAnswerFile;
/** True when `path` names something strictly below `root` (both already resolved). */
export declare function isInsideRoot(root: string, path: string): boolean;
