/**
 * Provider keys of the phone, in secrets.env in the phone state directory (mode 0600). One `NAME=value` line per key;
 * the names are the ones scripts/phone/config.py reads from the environment, plus OMC_TWILIO_AUTH_TOKEN, which the
 * missed-call receiver reads from this file because a service manager may start it without the shell's variables. The
 * voice process gets the keys from its supervisor. Values are never printed, and error messages name a key without its
 * value.
 */
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import type { PhoneModel } from './config.js';
import { phonePaths } from './paths.js';

export const SECRET_NAMES = [
  'LIVEKIT_API_KEY',
  'LIVEKIT_API_SECRET',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'FISH_API_KEY',
  'OMC_PHONE_SIP_PASSWORD',
  'OMC_TWILIO_AUTH_TOKEN',
] as const;

export type SecretName = (typeof SECRET_NAMES)[number];

/** A key that only one model reads. The voice process of every other model is started without it. */
const MODEL_SECRETS: ReadonlyMap<string, PhoneModel> = new Map<string, PhoneModel>([['ANTHROPIC_API_KEY', 'claude-api']]);

/** The keys a voice process running `model` is given: every key, except a key that only another model reads. */
export function secretsForModel(model: PhoneModel, values: Record<string, string>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) {
    const owner = MODEL_SECRETS.get(name);
    if (owner === undefined || owner === model) kept[name] = value;
  }
  return kept;
}

/** The keys in secrets.env, as name and value. A missing file reads as no keys. */
export function readSecrets(): Record<string, string> {
  const file = phonePaths().secretsFile;
  if (!existsSync(file)) return {};
  const values: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const cut = line.indexOf('=');
    if (cut <= 0) continue;
    values[line.slice(0, cut).trim()] = line.slice(cut + 1);
  }
  return values;
}

/**
 * Replaces the content of secrets.env with the keys given: the file ends up holding exactly these keys. Callers that
 * change one key read the file first and pass the whole set. The write is atomic and the file is mode 0600.
 */
export function writeSecrets(values: Record<string, string>): void {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (!(SECRET_NAMES as readonly string[]).includes(name)) {
      throw new Error(`secret name is not one the phone reads: ${name}`);
    }
    if (value.length === 0 || value !== value.trim() || /[\r\n]/.test(value)) {
      throw new Error(`secret ${name} must be one non-empty line without surrounding spaces`);
    }
    lines.push(`${name}=${value}`);
  }
  const paths = phonePaths();
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(paths.secretsFile, lines.map((line) => `${line}\n`).join(''), undefined, undefined, true);
}
