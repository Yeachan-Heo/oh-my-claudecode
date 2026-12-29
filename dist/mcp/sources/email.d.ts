import { type ChannelSourceContext } from '../channel-sources.js';
import { type MailTrigger } from '../../mail/trigger.js';
import { type LeaseOwner } from '../channel-lease.js';
export interface EmailConfig {
    /** The agent's own address, lowercase. Mail from it is never sent to the session. */
    address: string;
    pollMs: number;
    /** Authserv-id whose Authentication-Results header is trusted. Required unless trustFrom is set. */
    authservId: string | undefined;
    /** Skips the sender authentication check. */
    trustFrom: boolean;
    skipAttachments: boolean;
}
/**
 * Reads the source settings. OMC_EMAIL_ADDRESS is required; the poll interval is a whole number of seconds.
 * Without OMC_EMAIL_AUTHSERV_ID every mail is dropped, unless OMC_EMAIL_TRUST_FROM=1 turns the check off.
 */
export declare function readEmailConfig(env: NodeJS.ProcessEnv): EmailConfig;
/** A himalaya command that printed its result and exited 3: some of its items failed. `stdout` is the printed result. */
export declare class HimalayaPartial extends Error {
    readonly command: string;
    readonly stdout: string;
    constructor(command: string, stdout: string);
}
/** Runs himalaya with the arguments as a list, without a shell, and writes `stdin` to it when given. */
export declare function runHimalaya(args: readonly string[], stdin?: string): Promise<string>;
export type HimalayaRunner = (args: readonly string[], stdin?: string) => Promise<string>;
export interface MailboxPoll {
    config: EmailConfig;
    /** The OMC root of the project: attachments are saved under it. */
    omcRoot: string;
    /** The global state directory of the mailbox: the threads and the pending events. */
    mailboxDir: string;
    /** `<claude config dir>/.omc/mail`, where the account cursor, the handled keys and the lease live. */
    stateDir: string;
    run: HimalayaRunner;
    /** The sender gate. Mail from a sender it refuses is not read further: no attachment is saved and no thread kept. */
    admits: (sender: string) => boolean;
    emit: ChannelSourceContext['emit'];
    log: (line: string) => void;
    /** The mail trigger, on when OMC_MAIL_TRIGGER=1 and trigger.json exists. It takes the whole mailbox while it is on. */
    trigger?: MailTrigger;
    /** The lease holder of this poll. Sessions use their own process; tests inject another owner. */
    lease?: LeaseOwner;
}
/**
 * Gives up the account lease of this session when the source stops, so another session takes the account at once. Otherwise
 * the lease is kept for the life of the source: each poll takes or refreshes it, and a timer refreshes it between polls.
 */
export declare function releaseAccountLease(stateDir: string, account: string, owner?: LeaseOwner): void;
/**
 * One poll. A message that cannot be read stops the poll and keeps the cursor; after MAX_READ_FAILURES reads it is given
 * up. Any other failure of one message is logged and skipped. The cursor moves past each envelope that is handled or
 * given up; a failed list leaves it where it was, so the next poll retries.
 */
export declare function pollMailbox(poll: MailboxPoll): Promise<void>;
/** Fails with one readable line unless the himalaya on PATH is the 3.x line. The source calls it once, at start. */
export declare function checkHimalaya(run: HimalayaRunner): Promise<void>;
/** True when OMC_EMAIL=1 asks for the mailbox source. The server registers it only then. */
export declare function emailSourceEnabled(env: NodeJS.ProcessEnv): boolean;
/** Registers the source. Called by the server only when OMC_EMAIL=1. */
export declare function registerEmailSource(): void;
