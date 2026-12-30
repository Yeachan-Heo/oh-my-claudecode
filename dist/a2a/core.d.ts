/**
 * The production core of the A2A server: one isolated `claude -p` run per turn. The run reads only (Read, Grep, Glob), has no
 * MCP servers, and asks no question: it runs with dontAsk, so a tool it may not use is denied and listed in permission_denials.
 * A denial means the run needs an owner decision, so the task is input-required.
 *
 * The turns of one context of one peer share one claude session. The first turn creates it (--session-id) and a later turn
 * resumes it (--resume). The session is written to disk for that reason, so this run keeps session persistence on; the rest of
 * the isolation is the same as for the guard (claude-run.ts).
 */
import type { A2aCore } from './server.js';
/** The claude session of one context of one peer: a UUID derived from both, so one peer cannot reach another peer's session. */
export declare function sessionIdFor(peer: string, contextId: string): string;
/** Runs `claude -p` for one turn with the message on stdin and returns its reply. A failed run throws. */
export declare function claudeCore(env?: NodeJS.ProcessEnv): A2aCore;
