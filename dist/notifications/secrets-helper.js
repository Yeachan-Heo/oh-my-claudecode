/**
 * Notification and factory secrets from a user-configured helper command.
 *
 * The helper is the `secrets` key of the user's .omc-config.json: `command` is an argv array that prints KEY=VALUE
 * lines. It runs at most once per process, only when OMC_SECRETS_HELPER=1. Only the names below are taken from its
 * output, and a value fills a variable only when that variable is unset or empty (unless overrideExisting is true).
 * Failures never block the caller: they are reported as a status and a warning without the helper's stderr.
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { getClaudeConfigDir } from "../utils/config-dir.js";
// The shared runner and reader are CommonJS under scripts/lib, next to the provider key helper that uses them.
import { readEnvLines, runSecretCommand } from "../../scripts/lib/secret-command.cjs";
export const SECRETS_HELPER_SWITCH = "OMC_SECRETS_HELPER";
/** Default limit for a helper run from a hook: the session-end notification budget is 2 s, the hook 1.5 s. */
export const HOOK_BUDGET_MS = 1000;
const DEFAULT_HELPER_TIMEOUT_SECONDS = 3;
/** The only variables the helper may provide: notification tokens and URLs, the Feishu app secret, the factory HMAC secret. */
const HELPER_NAMES = [
    "OMC_DISCORD_NOTIFIER_BOT_TOKEN",
    "OMC_DISCORD_WEBHOOK_URL",
    "OMC_TELEGRAM_BOT_TOKEN",
    "OMC_TELEGRAM_NOTIFIER_BOT_TOKEN",
    "OMC_SLACK_WEBHOOK_URL",
    "OMC_SLACK_BOT_TOKEN",
    "OMC_SLACK_APP_TOKEN",
    "OMC_FEISHU_APP_SECRET",
    "OMC_FACTORY_HMAC_SECRET",
    "OMC_TWILIO_AUTH_TOKEN",
    "OMC_TELNYX_API_KEY",
    "OMC_PLIVO_AUTH_TOKEN",
    "OMC_VOICE_REALTIME_API_KEY",
];
/** Names that config.ts reads as alternatives for one value. A value set under any name of a group fills the group. */
const ALIAS_GROUPS = [["OMC_TELEGRAM_BOT_TOKEN", "OMC_TELEGRAM_NOTIFIER_BOT_TOKEN"]];
let memo;
function readSettings() {
    const file = join(getClaudeConfigDir(), ".omc-config.json");
    if (!existsSync(file))
        return "not-configured";
    let raw;
    try {
        raw = JSON.parse(readFileSync(file, "utf-8"));
    }
    catch {
        return "config-error";
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return "config-error";
    const secrets = raw.secrets;
    if (secrets === undefined)
        return "not-configured";
    if (!secrets || typeof secrets !== "object" || Array.isArray(secrets))
        return "config-error";
    const { command, helperTimeoutSeconds, overrideExisting } = secrets;
    if (!Array.isArray(command) || command.length === 0)
        return "config-error";
    if (!command.every((part) => typeof part === "string" && part.trim() !== ""))
        return "config-error";
    const seconds = helperTimeoutSeconds ?? DEFAULT_HELPER_TIMEOUT_SECONDS;
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0)
        return "config-error";
    if (overrideExisting !== undefined && typeof overrideExisting !== "boolean")
        return "config-error";
    return {
        argv: command,
        timeoutMs: Math.round(seconds * 1000),
        overrideExisting: overrideExisting === true,
    };
}
function failure(status) {
    return { status, values: {}, overrideExisting: false };
}
/**
 * Runs the helper once per process and remembers the result. `budgetMs` caps the run: the effective limit is the
 * smaller of the configured timeout and the budget. The first call decides the budget for the process.
 */
export function loadSecretsHelper(budgetMs = HOOK_BUDGET_MS) {
    if (process.env[SECRETS_HELPER_SWITCH] !== "1")
        return failure("disabled");
    if (memo)
        return memo;
    const settings = readSettings();
    if (settings === "not-configured" || settings === "config-error") {
        memo = failure(settings);
        if (settings === "config-error") {
            console.warn("[notifications] secrets helper: the secrets setting in the config file is invalid");
        }
        return memo;
    }
    const run = runSecretCommand(settings.argv, Math.min(settings.timeoutMs, budgetMs));
    if (!run.ok) {
        const status = run.timedOut ? "timeout" : "failed";
        console.warn(`[notifications] secrets helper ${status} (exit ${run.status ?? "none"}, signal ${run.signal ?? "none"})`);
        memo = failure(status);
        return memo;
    }
    const values = {};
    for (const [name, value] of Object.entries(readEnvLines(run.stdout))) {
        if (HELPER_NAMES.includes(name))
            values[name] = value;
    }
    memo = { status: "ok", values, overrideExisting: settings.overrideExisting };
    return memo;
}
/**
 * The process environment with the helper's values merged in. Returns process.env itself when the switch is off,
 * so the common path does not copy it. process.env is never changed.
 */
export function secretsEnvironment() {
    if (process.env[SECRETS_HELPER_SWITCH] !== "1")
        return process.env;
    const helper = loadSecretsHelper();
    if (helper.status !== "ok")
        return process.env;
    const merged = { ...process.env };
    for (const name of HELPER_NAMES) {
        const value = helper.values[name];
        if (value === undefined)
            continue;
        const aliases = ALIAS_GROUPS.find((names) => names.includes(name)) ?? [];
        const setInEnv = Boolean(process.env[name]) || aliases.some((alias) => Boolean(process.env[alias]));
        if (helper.overrideExisting || !setInEnv)
            merged[name] = value;
    }
    return merged;
}
