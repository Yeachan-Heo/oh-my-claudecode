import { type ImportedMessage, type QuarantineRecord } from './types.js';
export declare const isRecord: (value: unknown) => value is Record<string, unknown>;
/** One line of tool evidence: a single line, bounded in length. */
export declare function boundEvidence(text: string): string;
export declare class ConversationBuilder {
    #private;
    readonly messages: ImportedMessage[];
    readonly quarantine: QuarantineRecord[];
    /** Every quarantined record, including those past the kept cap. */
    quarantined: number;
    /** Records mapped into the conversation. */
    mapped: number;
    /** `***` markers the masking added to imported text. */
    redactions: number;
    redact(input: string): string;
    /** Keeps the newest evidence: past a limit the oldest line is dropped, so the last calls before the reply stay. */
    addEvidence(line: string): void;
    /** Add visible text. A user turn always starts a new message; consecutive assistant text is one message. */
    pushMessage(role: 'user' | 'assistant', rawText: string): void;
    quarantineRecord(record: number, line: string, reason: QuarantineRecord['reason']): void;
    /** Attach the open evidence and return the messages. */
    finish(): ImportedMessage[];
}
