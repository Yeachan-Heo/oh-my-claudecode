/**
 * The external memory service as a source of the recall hook: one search for the turn, at most five items, returned
 * as the untrusted envelope. Only when autoRecall is configured and the working directory is inside the configured
 * repository root. The caller decides whether the prompt may be searched at all (the gate and the on mode).
 */
/** The envelope text for one prompt, or null when the service is off, out of scope, failing, or empty. */
export declare function externalRecallText(root: string, query: string, env: NodeJS.ProcessEnv, mask?: (text: string) => string): Promise<string | null>;
