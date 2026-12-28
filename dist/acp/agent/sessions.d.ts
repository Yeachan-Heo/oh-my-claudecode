export interface AgentSessionRecord {
    id: string;
    cwd: string;
    /** The Claude session id the SDK reports; set once the conversation has produced a message. */
    sdkSessionId?: string;
    createdAt: string;
    updatedAt: string;
}
export declare function findAgentSession(cwd: string, id: string): AgentSessionRecord | undefined;
/**
 * The records saved for a working directory, most recently updated first. The store can be shared by
 * several working directories, so records of other directories are left out. A record without a Claude
 * session (a session that never ran) cannot be resumed, so it is left out too.
 */
export declare function listAgentSessions(cwd: string): AgentSessionRecord[];
/** Writes one record into the store of its working directory, through a temporary file. */
export declare function saveAgentSession(record: AgentSessionRecord): void;
