/**
 * 1Password references read with the `op` CLI, under a service account.
 *
 * `opRead` runs `op read <ref>` as argv without a shell. The service token comes from `op-token` in the secrets directory
 * (`secretsDir()`, which the secret store guard covers), must not be readable by others, and reaches the child only through its
 * environment. The child gets nothing else from this process except PATH and HOME, and the two switches that keep
 * the desktop app and biometric unlock out of the call. The token and the value never reach a log, an argument or an error.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { secretsDir } from "../../scripts/lib/secret-store.mjs";
// The shared argv runner (no shell, stderr dropped) that the provider key helper and the notification helper use.
import { runSecretCommand } from "../../scripts/lib/secret-command.cjs";

export type OpReadStatus = "token-missing" | "token-unsafe" | "timeout" | "failed";
export type OpReadResult = { ok: true; value: string } | { ok: false; status: OpReadStatus };

const OP_REFERENCE = /^op:\/\/\S+$/;

/** True for a 1Password secret reference of the form op://vault/item/field. */
export function isOpReference(ref: string): boolean {
  return OP_REFERENCE.test(ref);
}

/** The service account token file: op-token in the secrets directory, so the agent's file tools are denied it. */
export function opTokenFile(): string {
  return join(secretsDir(), "op-token");
}

function readServiceToken(): { ok: true; token: string } | { ok: false; status: OpReadStatus } {
  let mode: number;
  try {
    mode = statSync(opTokenFile()).mode;
  } catch {
    return { ok: false, status: "token-missing" };
  }
  if (process.platform !== "win32" && (mode & 0o077) !== 0) return { ok: false, status: "token-unsafe" };
  let token: string;
  try {
    token = readFileSync(opTokenFile(), "utf-8").trim();
  } catch {
    return { ok: false, status: "token-missing" };
  }
  return token === "" ? { ok: false, status: "token-missing" } : { ok: true, token };
}

function windowsVariables(): Record<string, string> {
  const variables: Record<string, string> = {};
  for (const name of ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "TEMP"]) {
    const value = process.env[name];
    if (value) variables[name] = value;
  }
  return variables;
}

/**
 * Reads one reference through `op read`, within deadlineMs. Runs `op` once per call and never retries.
 * A token file that is readable by others is refused before `op` starts.
 */
export function opRead(ref: string, { deadlineMs }: { deadlineMs: number }): OpReadResult {
  if (!isOpReference(ref)) return { ok: false, status: "failed" };
  const token = readServiceToken();
  if (!token.ok) return token;
  const run = runSecretCommand(["op", "read", ref], deadlineMs, {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    // op.exe finds its profile and temporary files through these on Windows, where HOME is often unset.
    ...(process.platform === "win32" ? windowsVariables() : {}),
    OP_SERVICE_ACCOUNT_TOKEN: token.token,
    OP_LOAD_DESKTOP_APP_SETTINGS: "false",
    OP_BIOMETRIC_UNLOCK_ENABLED: "false",
  });
  if (!run.ok) return { ok: false, status: run.timedOut ? "timeout" : "failed" };
  const value = run.stdout.replace(/\r?\n$/, "");
  return value === "" ? { ok: false, status: "failed" } : { ok: true, value };
}
