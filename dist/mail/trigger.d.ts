import type { IngressResult, IngressRoute } from '../ingress/http.js';
import { type LeaseOwner } from '../mcp/channel-lease.js';
import { type EmailEnvelope } from '../mcp/sources/email-message.js';
import { type AdmitConfig, type MailauthLoader } from './admit.js';
type RunHimalaya = (args: readonly string[]) => Promise<string>;
/** The owner's bot channels that a reply can go to. */
export type NotifyPlatform = 'telegram' | 'discord-bot';
export interface TriggerConfig {
    admit: AdmitConfig;
    /** `isolated`: one claude run per mail. `inject`: the envelope goes to the session. */
    delivery: 'isolated' | 'inject';
    /** Sends the reply of an isolated run to the owner's Telegram or Discord bot. */
    deliver: boolean;
    /** Local receiver for POST /hook/mail. Absent: no receiver. */
    ingress?: {
        port: number;
        token: string;
    };
}
/** One admitted mail as the session gets it. The mailbox source builds the channel event from it. */
export interface SessionMail {
    /** Mailbox id of the mail. Absent for a pushed mail, which has no mailbox entry and so no attachments. */
    envelopeId: number | undefined;
    hasAttachment: boolean;
    /** The event id in the session. */
    eventId: string;
    sender: string;
    subject: string;
    messageId: string | undefined;
    references: string;
    /** Builds the content from the attachments directory, when the attachments were saved. */
    content: (attachments: string | undefined) => string;
}
export interface MailTrigger {
    /** Lowercase address of the mailbox. It names the state files, and it is the own address that is never admitted. */
    account: string;
    /** `<claude config dir>/.omc/mail`. */
    stateDir: string;
    config: TriggerConfig;
    /** Sends one admitted mail to the session by the source's path. False: the channel gate refused it. */
    session: (mail: SessionMail) => Promise<boolean>;
    /** The normal path of the source for one envelope, for the mail that the trigger hands over. */
    passThrough: (envelope: EmailEnvelope) => Promise<void>;
    /** The lastId of the project's `email/state.json` from before the account cursor. Read only while that cursor does not exist. */
    legacyCursor: () => number | undefined;
    /** The owner's enabled bot channels. Throws when none is enabled. */
    platforms: () => NotifyPlatform[];
    /** Sends one piece of text to the owner over one channel. Throws when that channel does not deliver. */
    notify: (text: string, platform: NotifyPlatform) => Promise<void>;
    log: (line: string) => void;
    /** Wait between two attempts of a failed job. Absent: RETRY_DELAY_MS. */
    retryDelayMs?: number;
    /** The owner of the account lease. Absent: the process. Tests give each session its own. */
    lease?: LeaseOwner;
}
export declare function mailStateDir(): string;
/**
 * Reads `<stateDir>/trigger.json`. It is absent until the owner writes it, and then the trigger does nothing. Unknown or
 * malformed values are refused with the name of the field. Token values never appear in an error message. `min` verified
 * needs the mailauth package: the check loads it through `load`, the same import that admission uses.
 */
export declare function readTriggerConfig(stateDir: string, authservId: string | undefined, load?: MailauthLoader): Promise<TriggerConfig | undefined>;
/** True while a mail job of this session runs or waits in its queue. The mailbox source keeps the account lease until then. */
export declare function mailJobsPending(trigger: MailTrigger): boolean;
/**
 * One poll of the mailbox. The stored cursor is the account's cursor, shared with the normal path, so a mail that the normal
 * path already handled is not handled again, and a mail that waited while no session ran is not lost. The cursor moves only
 * on a renumbering; the waiting mail of the pending list is queued first, then each UID above the cursor. The poll returns
 * before any mail runs, so a claude run never holds the tick or the account lock.
 */
export declare function runTriggerPoll(trigger: MailTrigger, envelopes: readonly EmailEnvelope[], run: RunHimalaya): Promise<void>;
/** Cuts a text into pieces of at most `limit` UTF-16 units, never inside a character. Empty text gives no piece. */
export declare function splitReply(text: string, limit: number): string[];
/** The owner's bot channels that are enabled. Throws when none is. */
export declare function enabledNotifyPlatforms(): NotifyPlatform[];
/**
 * Sends one text to the owner over one bot channel. Throws when that channel is not enabled or does not deliver, and sends
 * nothing from an off-record session.
 */
export declare function notifyOwner(text: string, platform: NotifyPlatform): Promise<void>;
/** The push route: POST /hook/mail, for a relay that posts new mail as JSON. */
export declare function mailWebhookRoute(trigger: MailTrigger): IngressRoute;
/**
 * Takes the mail of one push. A mail already handled, or already queued, answers 200 and runs nothing. New mail, and mail that
 * waits in the pending list but is not queued, is written to the list and queued, and answers 202. It is admitted and delivered
 * in the queue, and only then recorded as handled.
 */
export declare function acceptPush(trigger: MailTrigger, body: unknown): Promise<IngressResult>;
export declare function assertSafeAccount(account: string): void;
/** Serializes the short state-file updates of one account. A mail run never holds it. */
export declare function withAccountLock<T>(account: string, task: () => Promise<T>): Promise<T>;
export {};
