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

/** The PIN an incoming call asks the caller for. Only the voice process reads it, and only while incomingCall is on. */
export const INCOMING_PIN_NAME = 'OMC_PHONE_INCOMING_PIN';
/** The PIN is six to twelve digits. */
export const INCOMING_PIN_RULE = /^[0-9]{6,12}$/;

export const SECRET_NAMES = [
  'LIVEKIT_API_KEY',
  'LIVEKIT_API_SECRET',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'FISH_API_KEY',
  'OMC_PHONE_SIP_PASSWORD',
  'OMC_TWILIO_AUTH_TOKEN',
  INCOMING_PIN_NAME,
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

/** Where a secret of this run came from. */
export type SecretSource = 'environment' | 'file' | 'asked';

/** Asks a question whose answer is hidden. SetupIo.ask fits it. */
export interface SecretAsker {
  ask(question: string, options: { secret: true }): Promise<string>;
}

/**
 * A secret for this run: the environment variable envName when it is set there, else the key `name` in secrets.env, else
 * the answer to a hidden question with the text `label`. The value is trimmed and may be empty; the caller decides whether
 * an empty value is a refusal. A value asked for is not stored.
 */
export async function secretForRun(
  asker: SecretAsker,
  name: string,
  envName: string,
  label: string,
): Promise<{ value: string; source: SecretSource }> {
  const fromEnvironment = process.env[envName]?.trim();
  if (fromEnvironment) return { value: fromEnvironment, source: 'environment' };
  const stored: string | undefined = readSecrets()[name];
  if (stored?.trim()) return { value: stored.trim(), source: 'file' };
  return { value: (await asker.ask(label, { secret: true })).trim(), source: 'asked' };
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
    if (name === INCOMING_PIN_NAME && !INCOMING_PIN_RULE.test(value)) {
      throw new Error(`secret ${name} must be 6 to 12 digits`);
    }
    lines.push(`${name}=${value}`);
  }
  const paths = phonePaths();
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(paths.secretsFile, lines.map((line) => `${line}\n`).join(''), undefined, undefined, true);
}
