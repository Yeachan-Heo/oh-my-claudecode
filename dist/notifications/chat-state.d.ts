/**
 * State of one chat under the channel state: `<state>/channels/<adapter>/<chat>/`. It holds the persona state (the
 * session generation, the runs per day and the senders), the audit log, the channel memory and the schedules. Files
 * are written atomically; the directory has mode 0700.
 */
export interface ChatState {
    /** Raised by `/clear confirm`: a new generation names a new session. */
    generation: number;
    /** Runs per local day (YYYY-MM-DD). Only the current day is kept. */
    runs: Record<string, number>;
    /** Senders in the order of their first message. */
    members: Array<{
        id: string;
        name: string;
    }>;
}
export interface AuditEntry {
    at: string;
    sender: string;
    kind: string;
    outcome: string;
    detail: string;
}
/** Bytes of channel memory read into a turn: the newest ones, from a whole line. */
export declare const MEMORY_READ_BYTES = 2000;
/** A directory name for a chat id: the readable part of the id, then a digest that keeps two ids apart. */
export declare function chatDirName(chat: string): string;
/** The directory of one chat of one adapter, created when missing. */
export declare function chatDir(stateRoot: string, adapterId: string, chat: string): string;
export declare function readChatState(dir: string): ChatState;
export declare function writeChatState(dir: string, state: ChatState): void;
/** Runs of the chat on the local day of `now`. */
export declare function runsToday(dir: string, now: Date): number;
/** Counts one run of the chat on the local day of `now`. */
export declare function recordRun(dir: string, now: Date): void;
/**
 * Counts one run against the chat's budget for the local day. Returns false, and counts nothing, when the day's runs
 * already reached the limit.
 */
export declare function consumeRun(dir: string, now: Date, maxRunsPerDay: number): boolean;
/** The session of a chat: one per chat and generation, the same for every sender in it. */
export declare function sessionKeyFor(adapterId: string, chat: string, generation: number): string;
/** Appends one entry to the audit log. The detail is cut, so a long error text cannot fill the log. */
export declare function appendAudit(dir: string, entry: Omit<AuditEntry, "at">, now: Date): void;
/** Adds a line to the channel memory. Line breaks in the text become spaces, so one entry is one line. */
export declare function appendChannelMemory(dir: string, line: string): void;
/**
 * The newest channel memory that fits MEMORY_READ_BYTES. A cut that lands inside a line drops that line, unless the
 * memory is one line without a break.
 */
export declare function readChannelMemory(dir: string): string;
/**
 * Runs `task` once every task queued before it for the same chat directory has settled. Turns of a chat and its
 * scheduled runs share this queue, so one chat runs one `claude` at a time and a session is never resumed while its
 * first run is still starting.
 */
export declare function queueChatTurn<T>(dir: string, task: () => Promise<T>): Promise<T>;
/** The last `limit` entries of the audit log, oldest first. */
export declare function readAudit(dir: string, limit: number): AuditEntry[];
