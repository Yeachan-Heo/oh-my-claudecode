/**
 * Notification and factory secrets from a user-configured helper, read from the `secrets` key of the user's
 * .omc-config.json. Two sources, each behind its own switch:
 *
 * - `command` (OMC_SECRETS_HELPER=1): an argv array that prints KEY=VALUE lines. It runs at most once per process.
 * - `op` (OMC_SECRETS_OP=1): a map from variable name to a 1Password reference (op://vault/item/field), read with
 *   `op read` under a service account (see ../secrets/onepassword.ts). Values are kept for 300 s, then read again;
 *   a result with a failed or skipped read is kept for 5 s only.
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
import { isOpReference, opRead, type OpReadResult, type OpReadStatus } from "../secrets/onepassword.js";

export const SECRETS_HELPER_SWITCH = "OMC_SECRETS_HELPER";
export const SECRETS_OP_SWITCH = "OMC_SECRETS_OP";

/** Default limit for a helper run from a hook: the session-end notification budget is 2 s, the hook 1.5 s. */
const HOOK_BUDGET_MS = 1000;
const DEFAULT_HELPER_TIMEOUT_SECONDS = 3;
/** How long values read through `op` stay in the process before they are read again. */
const OP_CACHE_MS = 300_000;
/** How long a result with a failed or skipped `op` read stays in the process: short, so a slow read is tried again soon. */
const OP_FAILURE_CACHE_MS = 5_000;

/**
 * The only variables the helper may provide: notification tokens and URLs, the Feishu app secret, the factory HMAC
 * secret, and the credentials of the GitHub identity profile.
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
] as const;

/** Names that config.ts reads as alternatives for one value. A value set under any name of a group fills the group. */
const ALIAS_GROUPS: readonly (readonly string[])[] = [["OMC_TELEGRAM_BOT_TOKEN", "OMC_TELEGRAM_NOTIFIER_BOT_TOKEN"]];

export type SecretsHelperStatus =
  | "disabled"
  | "not-configured"
  | "config-error"
  | "ok"
  | "timeout"
  | "failed"
  | "skipped"
  | OpReadStatus;

export interface SecretsHelperResult {
  status: SecretsHelperStatus;
  values: Record<string, string>;
  overrideExisting: boolean;
  /** One entry per name read through `op`: its status. Never a value. */
  opAttempts: { name: string; status: SecretsHelperStatus }[];
}

interface HelperSettings {
  argv?: string[];
  op?: Record<string, string>;
  timeoutMs: number;
  overrideExisting: boolean;
}

interface Memo {
  result: SecretsHelperResult;
  expiresAt: number;
}

let memo: Memo | undefined;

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
  const { command, op, helperTimeoutSeconds, overrideExisting } = secrets as Record<string, unknown>;
  // The op map is checked only while its switch is on: an entry the switch does not use must not stop the command helper.
  const opOn = process.env[SECRETS_OP_SWITCH] === "1";

  let argv: string[] | undefined;
  if (command !== undefined) {
    if (!Array.isArray(command) || command.length === 0) return "config-error";
    if (!command.every((part) => typeof part === "string" && part.trim() !== "")) return "config-error";
    argv = command as string[];
  }

  let refs: Record<string, string> | undefined;
  if (op !== undefined && opOn) {
    if (!op || typeof op !== "object" || Array.isArray(op)) return "config-error";
    refs = {};
    for (const [name, ref] of Object.entries(op)) {
      if (!(HELPER_NAMES as readonly string[]).includes(name)) return "config-error";
      if (typeof ref !== "string" || !isOpReference(ref)) return "config-error";
      refs[name] = ref;
    }
  }
  if (argv === undefined && refs === undefined && op === undefined) return "config-error";

  const seconds = helperTimeoutSeconds ?? DEFAULT_HELPER_TIMEOUT_SECONDS;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return "config-error";

  if (overrideExisting !== undefined && typeof overrideExisting !== "boolean") return "config-error";

  return {
    argv,
    op: refs,
    timeoutMs: Math.round(seconds * 1000),
    overrideExisting: overrideExisting === true,
  };
}

function failure(status: SecretsHelperStatus): SecretsHelperResult {
  return { status, values: {}, overrideExisting: false, opAttempts: [] };
}

/**
 * Runs the enabled sources and remembers the result. `budgetMs` caps each run: the effective limit is the smaller of the
 * configured timeout and the budget. The first call decides the budget for the process. With `secrets.op` configured the
 * result is kept for OP_CACHE_MS only, so the values are read again after that.
 */
export function loadSecretsHelper(budgetMs: number = HOOK_BUDGET_MS): SecretsHelperResult {
  const helperOn = process.env[SECRETS_HELPER_SWITCH] === "1";
  const opOn = process.env[SECRETS_OP_SWITCH] === "1";
  if (!helperOn && !opOn) return failure("disabled");
  const now = Date.now();
  if (memo && memo.expiresAt > now) return memo.result;

  const settings = readSettings();
  if (settings === "not-configured" || settings === "config-error") {
    memo = { result: failure(settings), expiresAt: Number.POSITIVE_INFINITY };
    if (settings === "config-error") {
      console.warn("[notifications] secrets helper: the secrets setting in the config file is invalid");
    }
    return memo.result;
  }

  const useCommand = helperOn && settings.argv !== undefined;
  const useOp = opOn && settings.op !== undefined;
  if (!useCommand && !useOp) {
    memo = { result: failure("disabled"), expiresAt: Number.POSITIVE_INFINITY };
    return memo.result;
  }

  const timeoutMs = Math.min(settings.timeoutMs, budgetMs);
  // One deadline for the whole call: the command and every `op read` share timeoutMs, so their sum stays within it.
  const deadline = now + timeoutMs;
  const values: Record<string, string> = {};
  let status: SecretsHelperStatus = "ok";

  if (useCommand && settings.argv) {
    const run = runSecretCommand(settings.argv, timeoutMs);
    if (!run.ok) {
      status = run.timedOut ? "timeout" : "failed";
      console.warn(
        `[notifications] secrets helper ${status} (exit ${run.status ?? "none"}, signal ${run.signal ?? "none"})`,
      );
    } else {
      for (const [name, value] of Object.entries(readEnvLines(run.stdout))) {
        if ((HELPER_NAMES as readonly string[]).includes(name)) values[name] = value;
      }
    }
  }

  const opAttempts: SecretsHelperResult["opAttempts"] = [];
  if (useOp && settings.op) {
    for (const [name, ref] of Object.entries(settings.op)) {
      const left = deadline - Date.now();
      // A name that starts after the deadline is not read: its status is skipped, and the call reports a timeout.
      if (left <= 0) {
        opAttempts.push({ name, status: "skipped" });
        if (status === "ok") status = "timeout";
        console.warn(`[notifications] secrets op read skipped for ${name}: the helper budget is spent`);
        continue;
      }
      const read: OpReadResult = opRead(ref, { deadlineMs: left });
      if (read.ok) {
        values[name] = read.value;
        opAttempts.push({ name, status: "ok" });
        continue;
      }
      opAttempts.push({ name, status: read.status });
      if (status === "ok") status = read.status;
      console.warn(`[notifications] secrets op read ${read.status} for ${name}`);
    }
  }

  const result: SecretsHelperResult = { status, values, overrideExisting: settings.overrideExisting, opAttempts };
  const allRead = opAttempts.every((attempt) => attempt.status === "ok");
  memo = { result, expiresAt: useOp ? now + (allRead ? OP_CACHE_MS : OP_FAILURE_CACHE_MS) : Number.POSITIVE_INFINITY };
  return result;
}

/**
 * The process environment with the helper's values merged in. Returns process.env itself when both switches are off,
 * so the common path does not copy it. process.env is never changed.
 */
export function secretsEnvironment(): NodeJS.ProcessEnv {
  if (process.env[SECRETS_HELPER_SWITCH] !== "1" && process.env[SECRETS_OP_SWITCH] !== "1") return process.env;
  const helper = loadSecretsHelper();
  const merged: NodeJS.ProcessEnv = { ...process.env };
  let changed = false;
  for (const name of HELPER_NAMES) {
    const value = helper.values[name];
    if (value === undefined) continue;
    const aliases = ALIAS_GROUPS.find((names) => names.includes(name)) ?? [];
    const setInEnv = Boolean(process.env[name]) || aliases.some((alias) => Boolean(process.env[alias]));
    if (helper.overrideExisting || !setInEnv) {
      merged[name] = value;
      changed = true;
    }
  }
  return changed ? merged : process.env;
}
