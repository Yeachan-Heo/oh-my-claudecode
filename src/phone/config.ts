/**
 * Phone settings: the `phone` object of calls.json. The voice-call reader ignores that object, so these settings never
 * change a classic, realtime, fast or stream call. Five keys fall back to the top level of calls.json when the `phone`
 * object does not name them. Provider secrets are never stored here.
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { callsConfigPath } from '../voice/calls/config.js';

export const PHONE_MODELS = ['agent'] as const;
export type PhoneModel = (typeof PHONE_MODELS)[number];

export interface PhoneConfig {
  /** Twilio Account SID. Empty until setup writes it. */
  accountId: string;
  /** Caller ID of outgoing calls, E.164. Empty until setup writes it. */
  from: string;
  /** The owner's own number, E.164. Empty until setup writes it. */
  ownerNumber: string;
  /** Fish voice of the spoken answers. Empty until setup writes it. */
  fishVoiceId: string;
  /** Speech language, such as pl-PL. Empty until setup writes it. */
  language: string;
  /** LiveKit server address, ws:// or wss://. Empty until setup writes it. */
  livekitUrl: string;
  /** Twilio SIP trunk, written by setup. */
  trunkId?: string;
  /** Port of the voice process, on 127.0.0.1. */
  port: number;
  model: PhoneModel;
  session: { model: string; effort: string };
  /** Project directories the session may read and change. Absolute paths. */
  directories: string[];
  /** Journal file the session reads to report on work in progress. Absolute path. */
  journal?: string;
  ownerName?: string;
  greeting?: string;
  addressForm?: string;
  /**
   * Words the speech recognition is given as hints. Empty by default: the language pack has the default words, and a
   * non-empty list in the file replaces them.
   */
  keywords: string[];
  /** Spoken form of an abbreviation, keyed by the written form. */
  pronunciation: Record<string, string>;
  /** Whether the text of each turn is kept in calls/turns.jsonl. Off unless setup or calls.json sets it to true. */
  storeText: boolean;
  /** Twilio edge the SIP trunk address names, such as frankfurt. */
  twilioEdge?: string;
  /** Two-letter ISO 3166-1 country code of the destination, for LiveKit Cloud. */
  destinationCountry?: string;
  /** Whether a call from the owner's number is answered with a callback. */
  missedCall: boolean;
}

const DEFAULT_PORT = 8092;
const DEFAULT_SESSION = { model: 'sonnet', effort: 'medium' } as const;
const E164 = /^\+[1-9][0-9]{6,14}$/;
const LANGUAGE_TAG = /^[a-z]{2}-[A-Z]{2}$/;
const COUNTRY_CODE = /^[A-Z]{2}$/;

export function phoneEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_PHONE === '1';
}

/** Reads the phone settings. A key that setup has not written yet reads as an empty string, so setup can ask for it. */
export function readPhoneConfig(file: string = callsConfigPath()): PhoneConfig {
  return parsePhone(readCallsFile(file));
}

/**
 * Writes the keys given into the `phone` object and leaves every other key of calls.json as it was, including keys this
 * code does not know. A value of undefined removes its key. The whole result is checked before anything is written.
 */
export function writePhoneConfig(patch: Partial<PhoneConfig>, file: string = callsConfigPath()): void {
  const top = readCallsFile(file);
  const phone: Record<string, unknown> = { ...phoneObject(top) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete phone[key];
    else phone[key] = value;
  }
  const next = { ...top, phone };
  parsePhone(next);
  atomicWriteJsonSync(file, next);
}

type Raw = Record<string, unknown>;

/** One value read from calls.json, with the name a message uses for it. */
interface Source {
  name: string;
  value: unknown;
}

function isObject(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readCallsFile(file: string): Raw {
  if (!existsSync(file)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // The parser's message quotes the file, so it is not passed on.
    throw new Error('calls.json is not valid JSON');
  }
  if (!isObject(parsed)) throw new Error('calls.json must be a JSON object');
  return parsed;
}

function phoneObject(top: Raw): Raw {
  const phone = top.phone;
  if (phone === undefined) return {};
  if (!isObject(phone)) throw new Error('calls.json phone must be an object');
  return phone;
}

function parsePhone(top: Raw): PhoneConfig {
  const phone = phoneObject(top);
  const own = (key: string): Source => ({ name: `phone.${key}`, value: phone[key] });
  // The phone object wins; a key it lacks is read from the top level, under the top-level name.
  const inherited = (key: string): Source =>
    phone[key] !== undefined ? { name: `phone.${key}`, value: phone[key] } : { name: key, value: top[key] };
  const session = sessionOf(phone);
  return {
    accountId: textOf(inherited('accountId')) ?? '',
    from: e164Of(inherited('from')) ?? '',
    ownerNumber: e164Of(inherited('ownerNumber')) ?? '',
    fishVoiceId: textOf(inherited('fishVoiceId')) ?? '',
    language: languageOf(inherited('language')) ?? '',
    livekitUrl: websocketUrlOf(own('livekitUrl')) ?? '',
    trunkId: textOf(own('trunkId')),
    port: portOf(own('port')),
    model: modelOf(own('model')),
    session,
    directories: absolutePathsOf(own('directories')),
    journal: absolutePathOf(own('journal')),
    ownerName: textOf(own('ownerName')),
    greeting: textOf(own('greeting')),
    addressForm: textOf(own('addressForm')),
    keywords: listOf(own('keywords'), []),
    pronunciation: pronunciationOf(own('pronunciation')),
    storeText: booleanOf(own('storeText'), false),
    twilioEdge: textOf(own('twilioEdge')),
    destinationCountry: countryOf(own('destinationCountry')),
    missedCall: booleanOf(own('missedCall'), false),
  };
}

function sessionOf(phone: Raw): PhoneConfig['session'] {
  const value = phone.session;
  if (value === undefined) return { ...DEFAULT_SESSION };
  if (!isObject(value)) throw new Error('calls.json phone.session must be an object');
  return {
    model: textOf({ name: 'phone.session.model', value: value.model }) ?? DEFAULT_SESSION.model,
    effort: textOf({ name: 'phone.session.effort', value: value.effort }) ?? DEFAULT_SESSION.effort,
  };
}

function textOf(source: Source): string | undefined {
  if (source.value === undefined) return undefined;
  if (typeof source.value !== 'string' || source.value.length === 0) {
    throw new Error(`calls.json ${source.name} must be a non-empty string`);
  }
  return source.value;
}

function e164Of(source: Source): string | undefined {
  const value = textOf(source);
  if (value !== undefined && !E164.test(value)) throw new Error(`calls.json ${source.name} must be an E.164 number`);
  return value;
}

function languageOf(source: Source): string | undefined {
  const value = textOf(source);
  if (value !== undefined && !LANGUAGE_TAG.test(value)) throw new Error(`calls.json ${source.name} must be a language tag such as pl-PL`);
  return value;
}

function countryOf(source: Source): string | undefined {
  const value = textOf(source);
  if (value !== undefined && !COUNTRY_CODE.test(value)) {
    throw new Error(`calls.json ${source.name} must be a two-letter ISO country code`);
  }
  return value;
}

function absolutePathOf(source: Source): string | undefined {
  const value = textOf(source);
  if (value !== undefined && !isAbsolute(value)) throw new Error(`calls.json ${source.name} must be an absolute path`);
  return value;
}

function absolutePathsOf(source: Source): string[] {
  if (source.value === undefined) return [];
  if (!Array.isArray(source.value) || !source.value.every((item) => typeof item === 'string' && isAbsolute(item))) {
    throw new Error(`calls.json ${source.name} must be a list of absolute paths`);
  }
  return [...source.value];
}

/** Only wss:// and ws:// addresses: the phone speaks to LiveKit over a socket, never over plain HTTP. */
function websocketUrlOf(source: Source): string | undefined {
  const value = textOf(source);
  if (value === undefined) return undefined;
  let protocol: string;
  try {
    protocol = new URL(value).protocol;
  } catch {
    throw new Error(`calls.json ${source.name} must be a ws:// or wss:// address`);
  }
  if (protocol !== 'ws:' && protocol !== 'wss:') throw new Error(`calls.json ${source.name} must be a ws:// or wss:// address`);
  return value;
}

function portOf(source: Source): number {
  if (source.value === undefined) return DEFAULT_PORT;
  const value = source.value;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 65535) {
    throw new Error(`calls.json ${source.name} must be a port number`);
  }
  return value;
}

function modelOf(source: Source): PhoneModel {
  if (source.value === undefined) return 'agent';
  if (!(PHONE_MODELS as readonly unknown[]).includes(source.value)) {
    throw new Error(`calls.json ${source.name} must be one of ${PHONE_MODELS.join(', ')}`);
  }
  return source.value as PhoneModel;
}

function booleanOf(source: Source, fallback: boolean): boolean {
  if (source.value === undefined) return fallback;
  if (typeof source.value !== 'boolean') throw new Error(`calls.json ${source.name} must be true or false`);
  return source.value;
}

function listOf(source: Source, fallback: readonly string[]): string[] {
  if (source.value === undefined) return [...fallback];
  if (!Array.isArray(source.value) || !source.value.every((item) => typeof item === 'string' && item.length > 0)) {
    throw new Error(`calls.json ${source.name} must be a list of non-empty strings`);
  }
  return [...source.value];
}

function pronunciationOf(source: Source): Record<string, string> {
  if (source.value === undefined) return {};
  const value = source.value;
  if (!isObject(value) || !Object.entries(value).every(([key, spoken]) => key.length > 0 && typeof spoken === 'string' && spoken.length > 0)) {
    throw new Error(`calls.json ${source.name} must be an object of non-empty strings`);
  }
  return { ...(value as Record<string, string>) };
}
