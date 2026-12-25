/* global process */
/**
 * 1Password references read with the `op` CLI, under a service account. Shared by the `omc secret` CLI, the notification helper,
 * the PostToolUse hook (it reads an item again to mask its value) and the owner probe.
 *
 * `opRead` runs `op read <ref>` as argv without a shell. The service token comes from `op-token` in the secrets directory
 * (`secretsDir()`, which the secret store guard covers), must not be readable by others, and reaches the child only through its
 * environment. The child gets nothing else from this process except PATH and HOME, and the two switches that keep the desktop app
 * and biometric unlock out of the call. The token and the value never reach a log, an argument or an error.
 */

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
// A static import, not a runtime require: esbuild bundles this file into bridge/cli.cjs and bridge/mcp-server.cjs, and a require
// made at run time from the bundle looks for secret-command.cjs beside the bundle, where it does not exist.
import { runSecretCommand } from './secret-command.cjs';
import { secretsDir } from './secret-store.mjs';

// op://, then at least one more character. Vault, item and field names may contain spaces, which the reference keeps as one argv
// element; control characters (a line break, a tab) are not allowed.
const OP_REFERENCE = /^op:\/\/[^\p{Cc}]+$/u;

/** True for a 1Password secret reference of the form op://vault/item/field. */
export function isOpReference(ref) {
  return OP_REFERENCE.test(ref);
}

/** The service account token file: op-token in the secrets directory, so the agent's file tools are denied it. */
export function opTokenFile() {
  return join(secretsDir(), 'op-token');
}

function readServiceToken() {
  let mode;
  try {
    mode = statSync(opTokenFile()).mode;
  } catch {
    return { ok: false, status: 'token-missing' };
  }
  if (process.platform !== 'win32' && (mode & 0o077) !== 0) return { ok: false, status: 'token-unsafe' };
  let token;
  try {
    token = readFileSync(opTokenFile(), 'utf-8').trim();
  } catch {
    return { ok: false, status: 'token-missing' };
  }
  return token === '' ? { ok: false, status: 'token-missing' } : { ok: true, token };
}

function windowsVariables() {
  const variables = {};
  for (const name of ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'TEMP']) {
    const value = process.env[name];
    if (value) variables[name] = value;
  }
  return variables;
}

/**
 * Reads one reference through `op read`, within deadlineMs. Runs `op` once per call and never retries.
 * Returns `{ ok: true, value }` or `{ ok: false, status }` with status token-missing, token-unsafe, timeout or failed.
 * A token file that is readable by others is refused before `op` starts.
 */
export function opRead(ref, { deadlineMs }) {
  if (!isOpReference(ref)) return { ok: false, status: 'failed' };
  const token = readServiceToken();
  if (!token.ok) return token;
  const run = runSecretCommand(['op', 'read', ref], deadlineMs, {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    // op.exe finds its profile and temporary files through these on Windows, where HOME is often unset.
    ...(process.platform === 'win32' ? windowsVariables() : {}),
    OP_SERVICE_ACCOUNT_TOKEN: token.token,
    OP_LOAD_DESKTOP_APP_SETTINGS: 'false',
    OP_BIOMETRIC_UNLOCK_ENABLED: 'false',
  });
  if (!run.ok) return { ok: false, status: run.timedOut ? 'timeout' : 'failed' };
  const value = run.stdout.replace(/\r?\n$/, '');
  return value === '' ? { ok: false, status: 'failed' } : { ok: true, value };
}
