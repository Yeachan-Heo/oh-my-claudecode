/**
 * `omc secrets check`: plain-text notification secrets in the user's config file.
 *
 * Reads .omc-config.json in the Claude config directory and reports the JSON path of every non-empty botToken,
 * webhookUrl, appToken, appSecret or signingSecret, the webhook url and its credential headers, under `notifications`,
 * `notificationProfiles` and the legacy `stopHookCallbacks` block. Values are never printed. With --helper
 * the secrets helper is run once and any status other than ok is an error. Exit codes: 0 clean, 1 plain text found,
 * 2 error.
 */
export interface SecretsCheckOptions {
    json?: boolean;
    helper?: boolean;
}
/** Runs the check and prints the result. Returns the exit code: 0 clean, 1 plain text found, 2 error. */
export declare function secretsCheckCommand(options: SecretsCheckOptions): number;
