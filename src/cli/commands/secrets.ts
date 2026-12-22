/**
 * `omc secrets check`: plain-text notification secrets in the user's config file.
 *
 * Reads .omc-config.json in the Claude config directory and reports the JSON path of every non-empty botToken,
 * webhookUrl, appToken, appSecret or signingSecret, and every webhook url and header value, under `notifications`,
 * `notificationProfiles` and the legacy `stopHookCallbacks` block. Values are never printed. With --helper
 * the secrets helper is run once and any status other than ok is an error. Exit codes: 0 clean, 1 plain text found,
 * 2 error.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { loadSecretsHelper } from '../../notifications/secrets-helper.js';

const SECRET_KEYS: ReadonlySet<string> = new Set(['botToken', 'webhookUrl', 'appToken', 'appSecret', 'signingSecret']);

export interface SecretsCheckOptions {
  json?: boolean;
  helper?: boolean;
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
        if (isFilled(header)) out.push(`${childPath}.${name}`);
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

/** Runs the check and prints the result. Returns the exit code: 0 clean, 1 plain text found, 2 error. */
export function secretsCheckCommand(options: SecretsCheckOptions): number {
  try {
    if (options.helper) {
      const { status } = loadSecretsHelper(Number.POSITIVE_INFINITY);
      if (status !== 'ok') throw new SecretsCheckError(`secrets helper ${status}`);
    }
    const raw = readConfig();
    const findings = raw ? plainSecretPaths(raw) : [];
    if (options.json) {
      console.log(JSON.stringify({ ok: findings.length === 0, findings: findings.map((path) => ({ path })) }, null, 2));
    } else if (findings.length === 0) {
      console.log('secrets check: no plain-text notification secret found');
    } else {
      for (const path of findings) console.log(`plain-text secret: ${path}`);
    }
    return findings.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(`secrets check: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}
