/**
 * Notification and factory secrets from a user-configured helper, read from the `secrets` key of the user's
 * .omc-config.json. Two sources, each behind its own switch:
 *
 * - `command` (OMC_SECRETS_HELPER=1): an argv array that prints KEY=VALUE lines. A successful run is kept for the
 *   process; a failed or timed-out run is tried again after 5 s, a timed-out one at once for a caller with a larger
 *   limit.
 * - `op` (OMC_SECRETS_OP=1): a map from variable name to a 1Password reference (op://vault/item/field), read with
 *   `op read` under a service account (see ../secrets/onepassword.ts). Each value is kept for 300 s, then read again;
 *   a failed or skipped read is tried again after 5 s. A name that a run did not reach is read first in the next run.
 *
 * Only the names below are taken from either source. A value that comes from `op` replaces one from `command` for the
 * same name. A value fills a variable only when that variable is unset or empty (unless overrideExisting is true).
 * Failures never block the caller: they are reported as a status and a warning without the helper's stderr or a value.
 */
import { type OpReadStatus } from "../secrets/onepassword.js";
export declare const SECRETS_HELPER_SWITCH = "OMC_SECRETS_HELPER";
export declare const SECRETS_OP_SWITCH = "OMC_SECRETS_OP";
/** Budget for a helper run from a hook: the session-end notification budget is 2 s, the hook 1.5 s. */
export declare const HOOK_BUDGET_MS = 1000;
/** No budget beyond the configured helperTimeoutSeconds: for tool calls (MCP), which have no hook deadline. */
export declare const NO_HOOK_BUDGET_MS: number;
export type SecretsHelperStatus = "disabled" | "not-configured" | "config-error" | "ok" | "timeout" | "failed" | "skipped" | OpReadStatus;
export interface SecretsHelperResult {
    status: SecretsHelperStatus;
    values: Record<string, string>;
    overrideExisting: boolean;
    /** One entry per name read through `op`: its status. Never a value. */
    opAttempts: {
        name: string;
        status: SecretsHelperStatus;
    }[];
}
/**
 * Runs the enabled sources and keeps each result for its window (see the header). `budgetMs` caps one call: the
 * effective limit is the smaller of the configured helperTimeoutSeconds and the budget. The command and every `op` read
 * of a call share that limit, so their sum stays within it.
 */
export declare function loadSecretsHelper(budgetMs?: number): SecretsHelperResult;
/**
 * The process environment with the helper's values merged in. Returns process.env itself when both switches are off,
 * so the common path does not copy it. process.env is never changed. `budgetMs` is the hook budget by default.
 */
export declare function secretsEnvironment(budgetMs?: number): NodeJS.ProcessEnv;
