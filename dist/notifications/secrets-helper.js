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
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { getClaudeConfigDir } from "../utils/config-dir.js";
// The shared runner and reader are CommonJS under scripts/lib, next to the provider key helper that uses them.
import { readEnvLines, runSecretCommand } from "../../scripts/lib/secret-command.cjs";
import { isOpReference, opRead } from "../secrets/onepassword.js";
export const SECRETS_HELPER_SWITCH = "OMC_SECRETS_HELPER";
export const SECRETS_OP_SWITCH = "OMC_SECRETS_OP";
/** Budget for a helper run from a hook: the session-end notification budget is 2 s, the hook 1.5 s. */
export const HOOK_BUDGET_MS = 1000;
/** No budget beyond the configured helperTimeoutSeconds: for tool calls (MCP), which have no hook deadline. */
export const NO_HOOK_BUDGET_MS = Number.POSITIVE_INFINITY;
const DEFAULT_HELPER_TIMEOUT_SECONDS = 3;
/** How long values read through `op` stay in the process before they are read again. */
const OP_CACHE_MS = 300_000;
/** How long a failed, timed-out or skipped run stays in the process before it is tried again. */
const FAILURE_CACHE_MS = 5_000;
/**
 * The only variables the helper may provide: notification tokens and URLs, the Feishu app secret, the factory HMAC
 * secret, the credentials of the GitHub identity profile, and the keys of the voice calls (provider tokens, realtime,
 * Fish Audio and Deepgram).
 */
const HELPER_NAMES = [
    "OMC_GITHUB_BOT_TOKEN",
    "OMC_GITHUB_APP_PRIVATE_KEY",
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
    "OMC_FISH_API_KEY",
    "OMC_DEEPGRAM_API_KEY",
];
/** Names that config.ts reads as alternatives for one value. A value set under any name of a group fills the group. */
const ALIAS_GROUPS = [["OMC_TELEGRAM_BOT_TOKEN", "OMC_TELEGRAM_NOTIFIER_BOT_TOKEN"]];
let commandMemo;
const opMemo = new Map();
let configErrorWarned = false;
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
    const { command, op, helperTimeoutSeconds, overrideExisting } = secrets;
    // The op map is checked only while its switch is on: an entry the switch does not use must not stop the command helper.
    const opOn = process.env[SECRETS_OP_SWITCH] === "1";
    let argv;
    if (command !== undefined) {
        if (!Array.isArray(command) || command.length === 0)
            return "config-error";
        if (!command.every((part) => typeof part === "string" && part.trim() !== ""))
            return "config-error";
        argv = command;
    }
    let refs;
    if (op !== undefined && opOn) {
        if (!op || typeof op !== "object" || Array.isArray(op))
            return "config-error";
        refs = {};
        for (const [name, ref] of Object.entries(op)) {
            if (!HELPER_NAMES.includes(name))
                return "config-error";
            if (typeof ref !== "string" || !isOpReference(ref))
                return "config-error";
            refs[name] = ref;
        }
    }
    if (argv === undefined && refs === undefined && op === undefined)
        return "config-error";
    const seconds = helperTimeoutSeconds ?? DEFAULT_HELPER_TIMEOUT_SECONDS;
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0)
        return "config-error";
    if (overrideExisting !== undefined && typeof overrideExisting !== "boolean")
        return "config-error";
    return {
        argv,
        op: refs,
        timeoutMs: Math.round(seconds * 1000),
        overrideExisting: overrideExisting === true,
    };
}
function failure(status) {
    return { status, values: {}, overrideExisting: false, opAttempts: [] };
}
function runCommand(argv, timeoutMs) {
    const run = runSecretCommand(argv, timeoutMs);
    if (run.ok) {
        const values = {};
        for (const [name, value] of Object.entries(readEnvLines(run.stdout))) {
            if (HELPER_NAMES.includes(name))
                values[name] = value;
        }
        return { values, status: "ok", expiresAt: Number.POSITIVE_INFINITY, limitMs: timeoutMs };
    }
    const status = run.timedOut ? "timeout" : "failed";
    console.warn(`[notifications] secrets helper ${status} (exit ${run.status ?? "none"}, signal ${run.signal ?? "none"})`);
    return { values: {}, status, expiresAt: Date.now() + FAILURE_CACHE_MS, limitMs: timeoutMs };
}
/**
 * Runs the enabled sources and keeps each result for its window (see the header). `budgetMs` caps one call: the
 * effective limit is the smaller of the configured helperTimeoutSeconds and the budget. The command and every `op` read
 * of a call share that limit, so their sum stays within it.
 */
export function loadSecretsHelper(budgetMs = HOOK_BUDGET_MS) {
    const helperOn = process.env[SECRETS_HELPER_SWITCH] === "1";
    const opOn = process.env[SECRETS_OP_SWITCH] === "1";
    if (!helperOn && !opOn)
        return failure("disabled");
    const settings = readSettings();
    if (settings === "not-configured" || settings === "config-error") {
        if (settings === "config-error" && !configErrorWarned) {
            configErrorWarned = true;
            console.warn("[notifications] secrets helper: the secrets setting in the config file is invalid");
        }
        return failure(settings);
    }
    const useCommand = helperOn && settings.argv !== undefined;
    const useOp = opOn && settings.op !== undefined;
    if (!useCommand && !useOp)
        return failure("disabled");
    const now = Date.now();
    const timeoutMs = Math.min(settings.timeoutMs, budgetMs);
    // The deadline is fixed before the first run, so a run that is cut at its limit leaves no time for the names after it.
    const deadline = now + timeoutMs;
    const values = {};
    let status = "ok";
    if (useCommand && settings.argv) {
        const kept = commandMemo && commandMemo.expiresAt > now && !(commandMemo.status === "timeout" && timeoutMs > commandMemo.limitMs);
        const command = kept && commandMemo ? commandMemo : (commandMemo = runCommand(settings.argv, timeoutMs));
        Object.assign(values, command.values);
        status = command.status;
    }
    const opAttempts = [];
    if (useOp && settings.op) {
        const refs = settings.op;
        const outcome = new Map();
        const pending = [];
        for (const name of Object.keys(refs)) {
            const entry = opMemo.get(name);
            if (entry && entry.ref === refs[name] && entry.expiresAt > now) {
                if (entry.value !== undefined)
                    values[name] = entry.value;
                outcome.set(name, entry.status);
            }
            else {
                pending.push(name);
            }
        }
        // A name with no fresh entry goes first, the least recently tried first among those. So a slow read cannot keep
        // the names after it out of every run.
        pending.sort((a, b) => (opMemo.get(a)?.at ?? 0) - (opMemo.get(b)?.at ?? 0));
        for (const name of pending) {
            const left = deadline - Date.now();
            if (left <= 0) {
                outcome.set(name, "skipped");
                console.warn(`[notifications] secrets op read skipped for ${name}: the helper budget is spent`);
                continue;
            }
            const read = opRead(refs[name], { deadlineMs: left });
            const at = Date.now();
            if (read.ok) {
                values[name] = read.value;
                opMemo.set(name, { ref: refs[name], value: read.value, status: "ok", at, expiresAt: at + OP_CACHE_MS });
                outcome.set(name, "ok");
            }
            else {
                opMemo.set(name, { ref: refs[name], status: read.status, at, expiresAt: at + FAILURE_CACHE_MS });
                outcome.set(name, read.status);
                console.warn(`[notifications] secrets op read ${read.status} for ${name}`);
            }
        }
        for (const name of Object.keys(refs)) {
            const attempt = outcome.get(name) ?? "skipped";
            opAttempts.push({ name, status: attempt });
            if (status === "ok" && attempt !== "ok")
                status = attempt === "skipped" ? "timeout" : attempt;
        }
    }
    return { status, values, overrideExisting: settings.overrideExisting, opAttempts };
}
/**
 * The process environment with the helper's values merged in. Returns process.env itself when both switches are off,
 * so the common path does not copy it. process.env is never changed. `budgetMs` is the hook budget by default.
 */
export function secretsEnvironment(budgetMs = HOOK_BUDGET_MS) {
    if (process.env[SECRETS_HELPER_SWITCH] !== "1" && process.env[SECRETS_OP_SWITCH] !== "1")
        return process.env;
    const helper = loadSecretsHelper(budgetMs);
    const merged = { ...process.env };
    let changed = false;
    for (const name of HELPER_NAMES) {
        const value = helper.values[name];
        if (value === undefined)
            continue;
        const aliases = ALIAS_GROUPS.find((names) => names.includes(name)) ?? [];
        const setInEnv = Boolean(process.env[name]) || aliases.some((alias) => Boolean(process.env[alias]));
        if (helper.overrideExisting || !setInEnv) {
            merged[name] = value;
            changed = true;
        }
    }
    return changed ? merged : process.env;
}
