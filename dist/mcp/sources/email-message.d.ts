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
    /** UIDVALIDITY of the mailbox when the list shows it. Absent otherwise. */
    uidValidity?: number;
}
export declare function parseMessage(raw: string): EmailMessage;
export declare function headerValue(headers: readonly EmailHeader[], name: string): string | undefined;
/** The address in a header value: the one in angle brackets when there is one. Lowercase. */
export declare function addressOf(value: string): string | undefined;
export declare function senderAddress(headers: readonly EmailHeader[]): string | undefined;
/** Why mail is dropped before it reaches the session, or undefined when it may pass. */
export declare function dropReason(headers: readonly EmailHeader[], ownAddress: string): string | undefined;
/** Parses the output of `himalaya envelope list --output json`. Ids may be numbers or digit strings. */
export declare function parseEnvelopeList(text: string): EmailEnvelope[];
/**
 * The text of a message: its text/plain part, or when there is none its text/html part with the tags removed.
 * Parts are decoded from their transfer encoding and charset. Attachments are not text.
 */
export declare function bodyText(raw: string): string;
/** Removes markup from HTML and decodes the common entities. Block tags become line breaks. */
export declare function stripHtml(html: string): string;
/** The subject of a reply: exactly one `Re:` in front of the subject, whatever the original already carries. */
export declare function replySubject(subject: string): string;
export interface ReplyInput {
    from: string;
    to: string;
    subject: string;
    /** Message-ID of the mail being answered; absent when that mail had none. */
    inReplyTo: string | undefined;
    references: string;
    body: string;
}
/** The MIME message that `himalaya template send` reads. Header values come from the thread, never from the body. */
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
