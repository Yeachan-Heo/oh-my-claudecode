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
    /** True when the gateway process recorded in proxy.pid is not running. */
    gatewayDown: boolean;
}
/** The state directory of an account session, or null outside one. */
export declare function accountsStateDir(env?: NodeJS.ProcessEnv): string | null;
/** The account view of one session. `accountsDir` is OMC_ACCOUNTS_STATE_DIR; the gateway state directory sits next to it. */
export declare function accountPoolView(accountsDir: string, sessionId: string | null, now: number, env?: NodeJS.ProcessEnv): AccountPoolView;
/** One line for the HUD. */
export declare function renderAccountPool(view: AccountPoolView): string;
