/** Past this many replies the buffer drops the oldest ones, down to KEPT_RECORDS. An agent that far behind loses them. */
export declare const MAX_BUFFERED_RECORDS = 10000;
export declare const KEPT_RECORDS = 5000;
/** One reply as the agent reads it. reply_to_message_id is the id of the platform message it answers. */
export interface InboundRecord {
    seq: number;
    platform: string;
    chat: string;
    reply_to_message_id?: string;
    sender: string;
    sender_id: string;
    text: string;
}
/** A record before the buffer numbers it. */
export type NewInboundRecord = Omit<InboundRecord, "seq">;
export interface InboundBuffer {
    /** Names this buffer. A new buffer numbers its records from 1 again, so a reader must tell buffers apart by this id. */
    readonly id: string;
    /** Stores the record under the next sequence number and wakes any long poll. */
    append(record: NewInboundRecord): InboundRecord;
    /** Records with a sequence number above `seq`, oldest first, at most `limit`. */
    after(seq: number, limit: number): InboundRecord[];
    /** Resolves when a record above `seq` exists, when the wait ends, or when the signal aborts. */
    waitAfter(seq: number, waitMs: number, signal: AbortSignal): Promise<void>;
}
export declare function createInboundBuffer(file: string): InboundBuffer;
