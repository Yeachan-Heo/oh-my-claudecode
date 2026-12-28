/**
 * Notification and factory secrets from a user-configured helper command.
 *
 * The helper is the `secrets` key of the user's .omc-config.json: `command` is an argv array that prints KEY=VALUE
 * lines. It runs at most once per process, only when OMC_SECRETS_HELPER=1. Only the names below are taken from its
 * output, and a value fills a variable only when that variable is unset or empty (unless overrideExisting is true).
 * Failures never block the caller: they are reported as a status and a warning without the helper's stderr.
 */
export declare const SECRETS_HELPER_SWITCH = "OMC_SECRETS_HELPER";
/** Default limit for a helper run from a hook: the session-end notification budget is 2 s, the hook 1.5 s. */
export declare const HOOK_BUDGET_MS = 1000;
export type SecretsHelperStatus = "disabled" | "not-configured" | "config-error" | "ok" | "timeout" | "failed";
export interface SecretsHelperResult {
    status: SecretsHelperStatus;
    values: Record<string, string>;
    overrideExisting: boolean;
}
/**
 * Runs the helper once per process and remembers the result. `budgetMs` caps the run: the effective limit is the
 * smaller of the configured timeout and the budget. The first call decides the budget for the process.
 */
export declare function loadSecretsHelper(budgetMs?: number): SecretsHelperResult;
/**
 * The process environment with the helper's values merged in. Returns process.env itself when the switch is off,
 * so the common path does not copy it. process.env is never changed.
 */
export declare function secretsEnvironment(): NodeJS.ProcessEnv;
