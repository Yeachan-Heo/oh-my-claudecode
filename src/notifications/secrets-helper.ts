/**
 * Notification and factory secrets from a user-configured helper command.
 *
 * The helper is the `secrets` key of the user's .omc-config.json: `command` is an argv array that prints KEY=VALUE
 * lines. It runs at most once per process (a timeout is remembered with its limit), only when OMC_SECRETS_HELPER=1. Only the names below are taken from its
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
] as const;

/** Names that config.ts reads as alternatives for one value. A value set under any name of a group fills the group. */
const ALIAS_GROUPS: readonly (readonly string[])[] = [["OMC_TELEGRAM_BOT_TOKEN", "OMC_TELEGRAM_NOTIFIER_BOT_TOKEN"]];

export type SecretsHelperStatus =
  | "disabled"
  | "not-configured"
  | "config-error"
  | "ok"
  | "timeout"
  | "failed";

export interface SecretsHelperResult {
  status: SecretsHelperStatus;
  values: Record<string, string>;
  overrideExisting: boolean;
}

interface HelperSettings {
  argv: string[];
  timeoutMs: number;
  overrideExisting: boolean;
}

let memo: SecretsHelperResult | undefined;
/** The longest limit that timed out: a run with no larger limit would time out again, so it is not started. */
let timedOut: { limitMs: number; result: SecretsHelperResult } | undefined;

function readSettings(): HelperSettings | "not-configured" | "config-error" {
  const file = join(getClaudeConfigDir(), ".omc-config.json");
  if (!existsSync(file)) return "not-configured";
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return "config-error";
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "config-error";
  const secrets = (raw as Record<string, unknown>).secrets;
  if (secrets === undefined) return "not-configured";
  if (!secrets || typeof secrets !== "object" || Array.isArray(secrets)) return "config-error";
  const { command, helperTimeoutSeconds, overrideExisting } = secrets as Record<string, unknown>;

  if (!Array.isArray(command) || command.length === 0) return "config-error";
  if (!command.every((part) => typeof part === "string" && part.trim() !== "")) return "config-error";

  const seconds = helperTimeoutSeconds ?? DEFAULT_HELPER_TIMEOUT_SECONDS;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return "config-error";

  if (overrideExisting !== undefined && typeof overrideExisting !== "boolean") return "config-error";

  return {
    argv: command as string[],
    timeoutMs: Math.round(seconds * 1000),
    overrideExisting: overrideExisting === true,
  };
}

function failure(status: SecretsHelperStatus): SecretsHelperResult {
  return { status, values: {}, overrideExisting: false };
}

/**
 * Runs the helper once per process and remembers the result. `budgetMs` caps the run: the effective limit is the
 * smaller of the configured timeout and the budget. A timeout is remembered with its limit: a later call runs the helper again only with a larger one.
 */
export function loadSecretsHelper(budgetMs: number = HOOK_BUDGET_MS): SecretsHelperResult {
  if (process.env[SECRETS_HELPER_SWITCH] !== "1") return failure("disabled");
  if (memo) return memo;

  const settings = readSettings();
  if (settings === "not-configured" || settings === "config-error") {
    memo = failure(settings);
    if (settings === "config-error") {
      console.warn("[notifications] secrets helper: the secrets setting in the config file is invalid");
    }
    return memo;
  }

  const limitMs = Math.min(settings.timeoutMs, budgetMs);
  if (timedOut !== undefined && limitMs <= timedOut.limitMs) return timedOut.result;
  const run = runSecretCommand(settings.argv, limitMs);
  if (!run.ok) {
    const status: SecretsHelperStatus = run.timedOut ? "timeout" : "failed";
    console.warn(
      `[notifications] secrets helper ${status} (exit ${run.status ?? "none"}, signal ${run.signal ?? "none"})`,
    );
    if (status === "timeout") {
      timedOut = { limitMs, result: failure(status) };
      return timedOut.result;
    }
    memo = failure(status);
    return memo;
  }

  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(readEnvLines(run.stdout))) {
    if ((HELPER_NAMES as readonly string[]).includes(name)) values[name] = value;
  }
  memo = { status: "ok", values, overrideExisting: settings.overrideExisting };
  return memo;
}

/**
 * The process environment with the helper's values merged in. Returns process.env itself when the switch is off,
 * so the common path does not copy it. process.env is never changed. `budgetMs` caps the helper run as in loadSecretsHelper.
 */
export function secretsEnvironment(budgetMs: number = HOOK_BUDGET_MS): NodeJS.ProcessEnv {
  if (process.env[SECRETS_HELPER_SWITCH] !== "1") return process.env;
  const helper = loadSecretsHelper(budgetMs);
  if (helper.status !== "ok") return process.env;
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const name of HELPER_NAMES) {
    const value = helper.values[name];
    if (value === undefined) continue;
    const aliases = ALIAS_GROUPS.find((names) => names.includes(name)) ?? [];
    const setInEnv = Boolean(process.env[name]) || aliases.some((alias) => Boolean(process.env[alias]));
    if (helper.overrideExisting || !setInEnv) merged[name] = value;
  }
  return merged;
}
