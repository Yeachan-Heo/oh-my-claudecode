import type { IngressResult, IngressRoute } from '../ingress/http.js';
import type { ChannelEvent } from '../mcp/channel-sources.js';
import { type EmailEnvelope } from '../mcp/sources/email-message.js';
import { type AdmitConfig } from './admit.js';
type RunHimalaya = (args: readonly string[]) => Promise<string>;
/**
 * The waits before the second, third and fourth attempt of a push that the session did not take. A push that is still
 * pending after them stays in the state file: a relay retry or a restart delivers it.
 */
export declare const PUSH_RETRY_DELAYS_MS: readonly number[];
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
/** The thread of a mail that the session took: a reply to its chat id goes to the sender, in the thread of the mail. */
export interface MailThread {
    to: string;
    subject: string;
    messageId: string | undefined;
    references: string;
}
export interface MailTrigger {
    /** Lowercase address of the mailbox. It names the cursor file. */
    account: string;
    /** `<claude config dir>/.omc/mail`. */
    stateDir: string;
    config: TriggerConfig;
    emit: (event: ChannelEvent) => Promise<boolean>;
    /** Keeps the thread of a mail that the session took, so a reply to its chat id reaches the sender. */
    remember: (chatId: string, thread: MailThread) => void;
    notify: (text: string) => Promise<void>;
    log: (line: string) => void;
    /** The waits before each retry of a push. Absent: PUSH_RETRY_DELAYS_MS. */
    retryDelaysMs?: readonly number[];
}
export declare function mailStateDir(): string;
/**
 * Reads `<stateDir>/trigger.json`. It is absent until the owner writes it, and then the trigger does nothing. Unknown or
 * malformed values are refused with the name of the field. Token values never appear in an error message.
 */
export declare function readTriggerConfig(stateDir: string, authservId: string | undefined): TriggerConfig | undefined;
/**
 * One pass over the envelopes of a poll. Returns the UIDs that the trigger owns in inject mode, the mail the session took
 * or is still owed: the mailbox source does not send those again. The cursor moves past each mail after it is handled. A
 * mail that the channel gate refuses is deferred and retried on the next polls, so it does not hold back later mail; a
 * failed mail is logged and skipped, so one bad mail does not hold the mailbox.
 */
export declare function runTriggerPoll(trigger: MailTrigger, envelopes: readonly EmailEnvelope[], run: RunHimalaya): Promise<Set<number>>;
/** One admitted mail, ready for its delivery. */
export interface MailDelivery {
    /** The envelope text of the mail, as claude or the session reads it. */
    envelope: string;
    key: string;
    sender: string;
    chatId: string;
    thread: MailThread;
    meta: Record<string, string | number>;
}
/**
 * Hands one admitted mail to the configured delivery. Inject: the session takes it with its chat id, and false means the
 * channel gate refused it. Isolated: one claude run answers it, and a run whose reply file exists is not repeated, so a
 * retry after a failed notify does not run claude again.
 */
export declare function deliverMail(trigger: MailTrigger, delivery: MailDelivery): Promise<boolean>;
/** Sends a text to the owner over the enabled Telegram and Discord bot channels. Throws when none is enabled. */
export declare function notifyOwner(text: string): Promise<void>;
/** The push route: POST /hook/mail, for a relay that posts new mail as JSON. */
export declare function mailWebhookRoute(trigger: MailTrigger): IngressRoute;
/**
 * Takes the mail of one push. A mail id already delivered answers 200 and runs nothing. New mail, or mail whose earlier
 * delivery did not settle, answers 202 and stays pending in the state file until it is delivered. The ids live in their
 * own file, so a push never creates the mailbox cursor.
 */
export declare function acceptPush(trigger: MailTrigger, body: unknown): Promise<IngressResult>;
/** Retries the mail of an earlier push that was accepted but never settled, so a restart does not lose it. */
export declare function resumePendingPushes(trigger: MailTrigger): Promise<void>;
/** Serializes the work of one account: the poll and the push route share its state files. */
export declare function withAccountLock<T>(account: string, task: () => Promise<T>): Promise<T>;
export {};
