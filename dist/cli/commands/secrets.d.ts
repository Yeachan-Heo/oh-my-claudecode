/**
 * `omc secrets check`: plain-text notification secrets in the user's config file.
 *
 * Reads .omc-config.json in the Claude config directory and reports the JSON path of every non-empty botToken,
 * webhookUrl, appToken, appSecret or signingSecret, the webhook url and its credential headers, under `notifications`,
 * `notificationProfiles` and the legacy `stopHookCallbacks` block. Values are never printed. With --helper the secrets
 * helper is run once: each name read from 1Password (`secrets.op`) is listed with its status, and any helper status
 * other than ok, or a helper slower than the hook budget, is an error. Exit codes: 0 clean, 1 plain text found, 2 error
 * or helper failure.
 *
 * `omc secrets audit --op` lists the decisions taken for 1Password items (never a value).
 */
export interface SecretsCheckOptions {
    json?: boolean;
    helper?: boolean;
}
export interface SecretsAuditOptions {
    op?: boolean;
}
/** Runs the check and prints the result. Returns the exit code: 0 clean, 1 plain text found, 2 error or helper failure. */
export declare function secretsCheckCommand(options: SecretsCheckOptions): number;
/** `omc secrets audit --op`: the decisions taken for 1Password items, oldest first. Returns the exit code. */
export declare function secretsAuditCommand(options: SecretsAuditOptions): number;
