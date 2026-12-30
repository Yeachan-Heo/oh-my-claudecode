import { type AccountChange } from '../../scripts/lib/accounts-view.mjs';
export interface AccountPoolView {
    /** Account of the session, or null before its first request. */
    accountId: string | null;
    mode: 'auto' | 'soft' | 'hard';
    /** Bench of the account still in force: its reason and reset time (epoch ms). */
    benched: {
        reason: string;
        reset: number;
    } | null;
    /** Last change of account of this session; null when there was none. */
    lastChange: AccountChange | null;
    /**
     * Rate limit notice of this session (one hour old at most): the account that hit the limit, the next free one (null when none) and the command
     * that resumes the session there. `command` is null when no account is free or when the command is longer than NOTICE_COMMAND_MAX; `file` is the
     * notice file that holds the command.
     */
    notice: {
        session: string;
        account: string;
        next: string | null;
        command: string | null;
        file: string;
    } | null;
    /** True when the gateway process recorded in proxy.pid is not running (a session with the gateway marker only). */
    gatewayDown: boolean;
}
/** The state directory of an account session, or null outside one. */
export declare function accountsStateDir(env?: NodeJS.ProcessEnv): string | null;
/** The account view of one session. `accountsDir` is OMC_ACCOUNTS_STATE_DIR; the gateway state directory sits next to it. */
export declare function accountPoolView(accountsDir: string, sessionId: string | null, now: number, env?: NodeJS.ProcessEnv): AccountPoolView;
/** One line for the HUD. */
export declare function renderAccountPool(view: AccountPoolView): string;
/** The resume command of the notice, or null. The HUD prints it whole on its own line, never inside the pool line that is truncated to the width. */
export declare function noticeCommandOf(view: AccountPoolView): string | null;
