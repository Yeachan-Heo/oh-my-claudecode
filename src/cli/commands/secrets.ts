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

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { HOOK_BUDGET_MS, loadSecretsHelper } from '../../notifications/secrets-helper.js';
import { readAudit } from '../../../scripts/lib/secret-audit.mjs';
import { secretsDir } from '../../../scripts/lib/secret-store.mjs';

// accessToken, refreshToken and clientSecret are the X adapter's credentials (notifications.reply.x).
const SECRET_KEYS: ReadonlySet<string> = new Set([
  'botToken',
  'webhookUrl',
  'appToken',
  'appSecret',
  'signingSecret',
  'accessToken',
  'refreshToken',
  'clientSecret',
]);
// The webhook headers that carry a credential. Other headers (Content-Type, User-Agent) are not secrets.
const CREDENTIAL_HEADER = /authorization|token|key|secret|signature/i;

export interface SecretsCheckOptions {
  json?: boolean;
  helper?: boolean;
}

export interface SecretsAuditOptions {
  op?: boolean;
}

class SecretsCheckError extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFilled(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function findPlainSecrets(value: unknown, path: string, out: string[]): void {
  if (!isObject(value)) return;
  const inWebhook = path.endsWith('.webhook');
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (SECRET_KEYS.has(key) && isFilled(child)) out.push(childPath);
    else if (inWebhook && key === 'url' && isFilled(child)) out.push(childPath);
    else if (inWebhook && key === 'headers' && isObject(child)) {
      for (const [name, header] of Object.entries(child)) {
        if (isFilled(header) && CREDENTIAL_HEADER.test(name)) out.push(`${childPath}.${name}`);
      }
    } else findPlainSecrets(child, childPath, out);
  }
}

function plainSecretPaths(raw: Record<string, unknown>): string[] {
  const out: string[] = [];
  findPlainSecrets(raw.notifications, 'notifications', out);
  if (isObject(raw.notificationProfiles)) {
    for (const [name, profile] of Object.entries(raw.notificationProfiles)) {
      findPlainSecrets(profile, `notificationProfiles.${name}`, out);
    }
  }
  findPlainSecrets(raw.stopHookCallbacks, 'stopHookCallbacks', out);
  return out;
}

function readConfig(): Record<string, unknown> | null {
  const file = join(getClaudeConfigDir(), '.omc-config.json');
  if (!existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf-8'));
  } catch {
    throw new SecretsCheckError('the config file is not valid JSON');
  }
  if (!isObject(parsed)) throw new SecretsCheckError('the config file is not a JSON object');
  return parsed;
}

/** Runs the check and prints the result. Returns the exit code: 0 clean, 1 plain text found, 2 error or helper failure. */
export function secretsCheckCommand(options: SecretsCheckOptions): number {
  try {
    const started = Date.now();
    const helper = options.helper ? loadSecretsHelper(Number.POSITIVE_INFINITY) : undefined;
    // Hooks stop the helper at HOOK_BUDGET_MS and run without its values, so a slower helper is an error here too.
    const elapsed = Date.now() - started;
    if (helper?.status === 'ok' && elapsed > HOOK_BUDGET_MS) {
      throw new SecretsCheckError(
        `secrets helper took ${(elapsed / 1000).toFixed(1)} s; hooks stop it at ${HOOK_BUDGET_MS / 1000} s and run without its values`,
      );
    }
    const raw = readConfig();
    const findings = raw ? plainSecretPaths(raw) : [];
    const helperOk = helper === undefined || helper.status === 'ok';
    if (options.json) {
      console.log(JSON.stringify({
        ok: findings.length === 0 && helperOk,
        findings: findings.map((path) => ({ path })),
        ...(helper ? { helper: { status: helper.status, attempts: helper.opAttempts } } : {}),
      }, null, 2));
    } else {
      if (findings.length === 0) console.log('secrets check: no plain-text notification secret found');
      else for (const path of findings) console.log(`plain-text secret: ${path}`);
      if (findings.some((path) => path.includes('.webhook.'))) {
        console.log('The secrets helper does not supply webhook addresses or headers, so a webhook cannot move them out of the config file.');
      }
      if (helper) {
        console.log(`secrets helper: ${helper.status}`);
        for (const attempt of helper.opAttempts) console.log(`op ${attempt.name}: ${attempt.status}`);
      }
    }
    if (!helperOk) {
      console.error(`secrets check: secrets helper ${helper?.status}`);
      return 2;
    }
    return findings.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(`secrets check: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

/** `omc secrets audit --op`: the decisions taken for 1Password items, oldest first. Returns the exit code. */
export function secretsAuditCommand(options: SecretsAuditOptions): number {
  if (!options.op) {
    console.error('secrets audit: use --op (only 1Password item decisions are audited)');
    return 2;
  }
  try {
    const rows = readAudit(secretsDir());
    if (rows.length === 0) console.log('no 1Password decisions recorded');
    for (const row of rows) console.log(`${row.ts}  ${row.name}  ${row.decision}  ${row.reason}`);
    return 0;
  } catch (error) {
    console.error(`secrets audit: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}
