/**
 * The external memory service as a source of the recall hook: one search for the turn, at most five items, returned
 * as the untrusted envelope. Only when autoRecall is configured and the working directory is inside the configured
 * repository root. The caller decides whether the prompt may be searched at all (the gate and the on mode).
 * The claude-mem provider answers with a context text instead of records; it is used for the prompt and for session start.
 */
/** The envelope text for one prompt, or null when the service is off, out of scope, failing, or empty. */
export declare function externalRecallText(root: string, query: string, env: NodeJS.ProcessEnv, mask?: (text: string) => string): Promise<string | null>;
/**
 * The claude-mem context of a session start, as the envelope text; null when the service is off, out of scope, or empty.
 * The switch counts from the working directory, from the project root and from the configured repository root and the
 * project root of that repository root.
 */
export declare function externalSessionStartText(cwd: string, env: NodeJS.ProcessEnv): Promise<string | null>;
