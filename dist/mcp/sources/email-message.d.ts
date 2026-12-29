/**
 * Parsing of mail for the email channel source: headers, the sender address, the filter for automatic mail, the
 * envelope list that himalaya prints, and the plain text of a message. Pure functions, no I/O.
 */
export interface EmailHeader {
    /** Lowercase header name. */
    name: string;
    /** Value with folded lines joined by one space. */
    value: string;
}
export interface EmailMessage {
    headers: EmailHeader[];
    /** Everything after the first blank line, undecoded. */
    body: string;
}
export interface EmailEnvelope {
    id: number;
    /** Lowercase address of the sender, when the list shows one. */
    from: string | undefined;
    subject: string;
    hasAttachment: boolean;
    /** When the list shows the date the mail was sent, in ms. Undefined when the list has no readable date. */
    sentMs?: number;
}
export declare function parseMessage(raw: string): EmailMessage;
export declare function headerValue(headers: readonly EmailHeader[], name: string): string | undefined;
/**
 * The one address that a header value names, lowercase. A display name, a comment or a quoted string never counts as the
 * address. A value with more than one mailbox, or one that does not read as a single mailbox, has no address.
 */
export declare function addressOf(value: string): string | undefined;
/** The sender: the address of the single From header. Two From headers, or two mailboxes in one, leave no sender. */
export declare function senderAddress(headers: readonly EmailHeader[]): string | undefined;
/** Why mail is dropped before it reaches the session, or undefined when it may pass. */
export declare function dropReason(headers: readonly EmailHeader[], ownAddress: string): string | undefined;
/** One page of `himalaya envelope list --json`: its envelopes, and the page token of the next page when there is one. */
export interface EnvelopeListPage {
    envelopes: EmailEnvelope[];
    nextPage: string | undefined;
}
/** Parses the output of `himalaya envelope list --json`. Ids are the digit strings of the backend, IMAP UIDs for this source. */
export declare function parseEnvelopeList(text: string): EnvelopeListPage;
/** An entry of `errors` in a himalaya listing: one envelope the listing could not list. The id is the message id, when the backend gave one. */
export interface UnlistedEntry {
    id: number | undefined;
    code: string | undefined;
}
/** The `errors` of a himalaya listing: the entries it could not list. A listing without the array has none. */
export declare function parseItemErrors(text: string): UnlistedEntry[];
/**
 * The text of a message: its text/plain part, or when there is none its text/html part with the tags removed.
 * Parts are decoded from their transfer encoding and charset. Attachments are not text.
 */
export declare function bodyText(raw: string): string;
/** Removes markup from HTML and decodes the common entities. Block tags become line breaks. */
export declare function stripHtml(html: string): string;
/** The subject of a reply: exactly one `Re:` in front of the subject, whatever the original already carries. */
export declare function replySubject(subject: string): string;
/** A Message-ID in the form `<local@domain>`, without spaces or quotes, at most 255 characters. Anything else has no id. */
export declare function messageIdOf(value: string | undefined): string | undefined;
/** Decodes the RFC 2047 encoded words of a header value, `=?charset?B?...?=` and `=?charset?Q?...?=`. Other text stays. */
export declare function decodeHeaderWords(value: string): string;
export interface ReplyInput {
    from: string;
    to: string;
    subject: string;
    /** Message-ID of the mail being answered; absent when that mail had none. */
    inReplyTo: string | undefined;
    references: string;
    body: string;
}
/** The MIME message that `himalaya message send` reads from standard input. Header values come from the thread, never from the body. */
export declare function replyMessage(input: ReplyInput): string;
export interface AuthenticationCheck {
    ok: boolean;
    reason: string;
}
/**
 * Checks the sender with the topmost Authentication-Results header of the pinned authserv-id. The header passes when it
 * shows dmarc=pass, or spf=pass or dkim=pass for the domain of the From address. A header written by the sender does
 * not carry the pinned id, so it does not count.
 */
export declare function authenticationResult(headers: readonly EmailHeader[], authservId: string, sender: string): AuthenticationCheck;
