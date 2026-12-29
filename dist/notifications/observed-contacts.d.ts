/**
 * Directory of the chats and people the reply listener has seen (OMC_CHANNELS_OPS=1). The file holds
 * platform identifiers and a label, never message text. It is rewritten through a temporary file with
 * owner-only permissions, keeps the newest 500 entries and drops entries older than 365 days.
 */
export declare const MAX_OBSERVED_CONTACTS = 500;
export declare const OBSERVED_RETENTION_MS: number;
export type ContactPlatform = "telegram" | "discord" | "slack";
/** "group": a chat or channel. "peer": a direct conversation. */
export type ContactKind = "peer" | "group";
export interface ObservedContact {
    platform: ContactPlatform;
    kind: ContactKind;
    chatId: string;
    userId?: string;
    label: string;
    lastSeen: string;
}
export interface ContactSighting {
    platform: ContactPlatform;
    kind: ContactKind;
    chatId: string;
    userId?: string;
    /** A name the platform already gave. Without one the label is the ID until a lookup replaces it. */
    label?: string;
}
export declare function observedContactsPath(): string;
export declare function readObservedContacts(file?: string): ObservedContact[];
/**
 * Records a sighting. The newest entry comes first; entries older than the retention window are dropped and
 * the file keeps at most MAX_OBSERVED_CONTACTS entries. A sighting without a label keeps the known label.
 */
export declare function observeContact(sighting: ContactSighting, now?: number, file?: string): ObservedContact;
/**
 * Replaces the label of a contact with the name `lookup` returns. Each contact is looked up once per process;
 * the returned promise settles in the background and never throws. A failed lookup keeps the ID as label.
 */
export declare function scheduleLabelLookup(contact: ObservedContact, lookup: () => Promise<string | undefined>, file?: string): Promise<void>;
/** Contacts of one kind seen within the last `freshSeconds`, most recent first. */
export declare function directoryEntries(kind: ContactKind, freshSeconds: number, now?: number, file?: string): ObservedContact[];
/** Display name of a Slack user from users.info, or undefined when Slack gives none. Throws on transport errors. */
export declare function lookupSlackUserName(botToken: string, userId: string, fetchImpl?: typeof fetch): Promise<string | undefined>;
