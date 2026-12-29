/**
 * Commitment ledger behind OMC_FOLLOW_THROUGH=1: the owner's promises from authorized private conversations.
 *
 * The profile follows loopx docs/product/use-cases/office-operations/personal-follow-through.md (Apache-2.0): the
 * owner is recognised by platform id, quoted promises and other people's commitments are never promoted, a
 * source is never proposed twice, and a rejected source stays rejected. The ledger is its own file because a
 * commitment outlives a session, while the task list is per session.
 */
/** Exit codes shared by the CLI and the ledger. 0 is success; 1 means the switch is off (CLI only). */
export declare const EXIT_REFUSED = 2;
export declare const EXIT_INTAKE_PAUSED = 3;
/** The change was saved, but the confirmation to the source chat did not reach it. */
export declare const EXIT_REPLY_NOT_DELIVERED = 4;
export declare const SOURCE_CHANNELS: readonly ["tg", "dc", "sl", "lk"];
export type SourceChannel = (typeof SOURCE_CHANNELS)[number];
export type CommitmentStatus = "proposed" | "open" | "done" | "rejected" | "paused";
export interface SourceRef {
    channel: SourceChannel;
    chat: string;
    messageId: string;
}
export interface Revision {
    at: string;
    action: "propose" | "correct" | "accept" | "reject" | "pause" | "resume" | "done";
    text: string;
    due: string | null;
    status: CommitmentStatus;
}
export interface Commitment {
    id: string;
    text: string;
    due: string | null;
    tz: string;
    sourceRef: SourceRef;
    status: CommitmentStatus;
    revisions: Revision[];
}
export interface Store {
    version: 1;
    intakePaused: boolean;
    /** Last inbox row consumed by `scan` or `batch`; rows at or below it are not read again. */
    inboxCursor: number;
    commitments: Commitment[];
}
/** `followThrough` of .omc-config.json: the owner's platform id and the chats that may be read. */
export interface FollowThroughPolicy {
    ownerId?: string;
    /** Chat references in the form `<channel>:<chat>`, e.g. `tg:1`. */
    sources: string[];
}
export declare class CommitmentError extends Error {
    readonly exitCode: number;
    constructor(message: string, exitCode: number);
}
/** True only when OMC_FOLLOW_THROUGH is exactly "1". Default off. */
export declare function followThroughEnabled(): boolean;
export declare function commitmentsPath(): string;
export declare function emptyStore(): Store;
export declare function loadStore(path: string): Store;
/**
 * Writes the ledger through a temporary file, so a crash leaves the previous version, with mode 0600. The temporary
 * name is unique per write, so two writers never share one file.
 */
export declare function saveStore(path: string, store: Store): void;
export declare function parseSourceRef(raw: string): SourceRef;
/** Parses a `<channel>:<chat>` entry of followThrough.sources. */
export declare function parseChatRef(raw: string): string;
export declare function sourceKey(ref: SourceRef): string;
export declare function chatKey(ref: SourceRef): string;
/** True for a real calendar date written as YYYY-MM-DD. */
export declare function isCalendarDate(value: string): boolean;
/**
 * The text as the ledger and the inbox keep it: private blocks (OMC_PRIVATE_TAGS=1), stored secrets and secret-like values
 * removed. Null when the secret store cannot be read: the text cannot be masked, so it is not kept.
 */
export declare function maskKeptText(text: string): string | null;
export interface ProposeInput {
    source: string;
    text: string;
    due?: string;
    owner?: string;
    tz?: string;
}
export interface ProposeOutcome {
    /** False when the source already had an entry, whatever its status. */
    created: boolean;
    commitment: Commitment;
}
/**
 * Records a promise taken from a source message. One source yields at most one entry: a second proposal for the
 * same source returns the existing entry, and a rejected source is never proposed again.
 */
export declare function proposeEntry(store: Store, input: ProposeInput, policy: FollowThroughPolicy, now: Date): ProposeOutcome;
export declare function findEntry(store: Store, id: string): Commitment;
/** Changes the due date or the text of an entry; the id stays and a revision is added. */
export declare function correctEntry(store: Store, id: string, change: {
    due?: string;
    text?: string;
}, now: Date): Commitment;
/** A proposed entry becomes open after the owner accepts it. */
export declare function acceptEntry(store: Store, id: string, now: Date): Commitment;
/** An open commitment becomes done once the owner has kept it; the entry stays in the ledger. */
export declare function completeEntry(store: Store, id: string, now: Date): Commitment;
export declare function rejectEntry(store: Store, id: string, now: Date): Commitment;
export declare function pauseEntry(store: Store, id: string, now: Date): Commitment;
/** Restores the status an entry had before it was paused. */
export declare function resumeEntry(store: Store, id: string, now: Date): Commitment;
/** Stops or restarts intake of new commitments for every source. */
export declare function setIntakePaused(store: Store, paused: boolean): void;
