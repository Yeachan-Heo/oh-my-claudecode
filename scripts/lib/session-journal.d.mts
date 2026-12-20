/** Types of session-journal.mjs (the TypeScript sources import it). Only the exports the TypeScript sources use are declared. */

/**
 * session_resume: the masked row `seq` of a session's journal (at most 8192 bytes), or without `seq` the work-state block. Throws for a
 * session that has no journal and for a seq that is not one of its rows.
 */
export function sessionResume(stateRoot: string, sessionId: string, seq?: number, agentId?: string | null): string;
