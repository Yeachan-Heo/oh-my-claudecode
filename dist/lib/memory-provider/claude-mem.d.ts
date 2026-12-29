/**
 * The claude-mem dialect of the external memory provider: one GET of the context endpoint per call, for the recall hook
 * (scope agent, with the prompt as the query) and for session start (scope session-start). The answer is a text of at
 * most 6 KB, returned as the untrusted envelope. One request, no retries, no redirects, a 1 MiB answer cap, and a timeout.
 * The token goes only in the Authorization header; a missing token sends nothing.
 *
 * Source of the request shape and of the empty answer rule: claude-mem (Apache-2.0), cowork/PRO-ENDPOINT-SPEC.md, section 2
 * (GET /api/hooks/context, `{"context": ""}` for no memory).
 */
import type { ClaudeMemConfig } from './config.js';
/** The context text of one answer, in bytes. */
export declare const CONTEXT_BYTES: number;
export type ClaudeMemScope = 'session-start' | 'agent';
/**
 * The context text of the service for one scope, at most CONTEXT_BYTES, or null when the service is not reached, answers
 * with an error, or has no memory for the scope. `fetchImpl` is the test seam; the global fetch by default.
 */
export declare function claudeMemContext(config: ClaudeMemConfig, env: NodeJS.ProcessEnv, input: {
    scope: ClaudeMemScope;
    query?: string;
}, fetchImpl?: typeof fetch): Promise<string | null>;
/** The untrusted envelope of a claude-mem context, as one JSON line; `<` is written as \u003c so it cannot close a frame. */
export declare function claudeMemEnvelope(context: string): string;
