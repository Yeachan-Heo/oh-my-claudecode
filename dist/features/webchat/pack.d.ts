/**
 * Builds the text that `omc webchat copy` puts on the clipboard: a header with the
 * answer format, the read-only files, the editable files, an optional list of the
 * tracked files and the instructions.
 *
 * Paths are checked by the advisor input builder (verifyPath). Every piece (each file,
 * the map, the instructions) is masked on its own by maskSecrets, the masking of
 * scripts/provider/lib/advisor-input.cjs, before the pieces are joined: a secret pattern
 * cannot then span two files. The advisor input builder is a plain CommonJS file in scripts/
 * and is loaded from the package root, the same way the ask command finds its scripts.
 */
export declare const WEBCHAT_HEADER: string;
export interface WebchatPackOptions {
    /** Repository root (the git top level). Every listed path is checked against it. */
    root: string;
    /** Files the answer may change. */
    addFiles: string[];
    /** Files given as context only. */
    readFiles: string[];
    includeMap: boolean;
    instructions: string;
    env?: NodeJS.ProcessEnv;
}
/** The package text. Throws a WebchatError for a refused path, a binary file or a package over the input cap. */
export declare function buildWebchatPack(options: WebchatPackOptions): string;
