import { type MailTrigger } from '../../mail/trigger.js';
import { type ChannelSourceContext } from '../channel-sources.js';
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
/** Runs himalaya with the arguments as a list, without a shell, and writes `stdin` to it when given. */
export declare function runHimalaya(args: readonly string[], stdin?: string): Promise<string>;
export type HimalayaRunner = (args: readonly string[], stdin?: string) => Promise<string>;
export interface MailboxPoll {
    config: EmailConfig;
    omcRoot: string;
    run: HimalayaRunner;
    emit: ChannelSourceContext['emit'];
    log: (line: string) => void;
    /** The mail trigger, on when OMC_MAIL_TRIGGER=1 and trigger.json exists. It reads the same envelope list. */
    trigger?: MailTrigger;
}
/**
 * One poll. A message that cannot be read stops the poll and keeps the cursor; after MAX_READ_FAILURES reads it is given
 * up. Any other failure of one message is logged and skipped. The cursor moves past each envelope that is handled or
 * given up; a failed list leaves it where it was, so the next poll retries.
 */
export declare function pollMailbox(poll: MailboxPoll): Promise<void>;
/** True when OMC_EMAIL=1 asks for the mailbox source. The server registers it only then. */
export declare function emailSourceEnabled(env: NodeJS.ProcessEnv): boolean;
/** Registers the source. Called by the server only when OMC_EMAIL=1. */
export declare function registerEmailSource(): void;
