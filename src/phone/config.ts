/**
 * Phone settings: the `phone` object of calls.json. The voice-call reader ignores that object, so these settings never
 * change a classic, realtime, fast or stream call. Four keys fall back to the top level of calls.json when the `phone`
 * object does not name them. The Twilio account is read from the `phone` object only: the trunk and the number belong to it,
 * and the top level can name another account. Provider secrets are never stored here.
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { atomicWriteJsonSync, userFileWriteTarget } from '../lib/atomic-write.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../lib/file-lock.js';
import { callsConfigPath } from '../voice/calls/config.js';

export const PHONE_MODELS = ['openai', 'claude-api', 'claude-p', 'agent'] as const;
export type PhoneModel = (typeof PHONE_MODELS)[number];

export interface PhoneConfig {
  /** Twilio Account SID, read from the phone object only. Empty until setup writes it. */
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
  /** SIP address of the LiveKit Cloud project, sip:<id>.sip.livekit.cloud. Empty until set by hand in calls.json. */
  livekitSipUri: string;
  /** Twilio SIP trunk, written by setup. */
  trunkId?: string;
  /** Port of the voice process, on 127.0.0.1. */
  port: number;
  model: PhoneModel;
  /** OpenAI model of the openai call model. Unset: the default of scripts/phone/models.py. */
  openaiModel?: string;
  /** Reasoning effort of the openai call model. Unset: the default of scripts/phone/models.py. */
  openaiEffort?: string;
  /** Claude model of the claude-api and claude-p call models. Unset: the default of each model. */
  claudeModel?: string;
  /** Effort of the claude-p call model. Unset: the default of scripts/phone/models.py. */
  claudeEffort?: string;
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
  /** Public address of the missed-call receiver: https, or http on the loopback address. Unset: none. */
  publicBaseUrl?: string;
  /** Port of the missed-call receiver, on 127.0.0.1. Must differ from port while the missed call is on or both ports are written. */
  missedCallPort: number;
  /** Whether calls from the owner's number are answered by a direct model. Off unless set to true. Cannot be on with missedCall. */
  incomingCall: boolean;
  /** Whether a note of each call is written to calls/notes when the call ends. Off unless set to true. */
  callNote: boolean;
}

const DEFAULT_PORT = 8092;
const DEFAULT_MISSED_CALL_PORT = 8093;
const DEFAULT_SESSION = { model: 'sonnet', effort: 'medium' } as const;
/** How long a write of calls.json waits for the lock the feature panel and setup take on the same file. */
export const CALLS_LOCK_TIMEOUT_MS = 2_000;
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
 *
 * The read and the write run under the lock the feature panel takes on the same file. Setup holds that lock for its whole
 * run and writes from inside it: a lock that names this process as its holder is therefore taken as held here, and the
 * write goes ahead without a second acquire. Writes of this process run one after another, so none is mid-change then.
 * A symbolic link is followed, so the link stays and its target gets the write.
 */
export function writePhoneConfig(patch: Partial<PhoneConfig>, file: string = callsConfigPath()): void {
  const target = userFileWriteTarget(file);
  const lockPath = lockPathFor(target);
  const change = (): void => {
    const top = readCallsFile(target);
    const phone: Record<string, unknown> = { ...phoneObject(top) };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete phone[key];
      else phone[key] = value;
    }
    const next = { ...top, phone };
    parsePhone(next);
    atomicWriteJsonSync(target, next);
  };
  if (lockHeldByThisProcess(lockPath)) {
    change();
    return;
  }
  const handle = acquireFileLockSync(lockPath, { timeoutMs: CALLS_LOCK_TIMEOUT_MS });
  if (handle === null) throw new Error('calls.json is being written by another command.');
  try {
    change();
  } finally {
    releaseFileLockSync(handle);
  }
}

/** True when the lock file names this process as its holder. An unreadable or foreign lock is not this process's. */
function lockHeldByThisProcess(lockPath: string): boolean {
  if (!existsSync(lockPath)) return false;
  try {
    const payload = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: unknown } | null;
    return payload?.pid === process.pid;
  } catch {
    return false;
  }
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
  const port = portOf(own('port'));
  const missedCallPort = portOf(own('missedCallPort'), DEFAULT_MISSED_CALL_PORT);
  const missedCall = booleanOf(own('missedCall'), false);
  const incomingCall = booleanOf(own('incomingCall'), false);
  if (incomingCall && missedCall) throw new Error('calls.json phone.incomingCall and phone.missedCall cannot both be on');
  // A default missed-call port equal to the voice port is fine while the missed call is off.
  const bothNamed = phone.port !== undefined && phone.missedCallPort !== undefined;
  if (missedCallPort === port && (missedCall || bothNamed)) {
    throw new Error('calls.json phone.missedCallPort must differ from phone.port');
  }
  return {
    accountId: textOf(own('accountId')) ?? '',
    from: e164Of(inherited('from')) ?? '',
    ownerNumber: ownerNumberOfSource(inherited('ownerNumber')) ?? '',
    fishVoiceId: textOf(inherited('fishVoiceId')) ?? '',
    language: languageOf(inherited('language')) ?? '',
    livekitUrl: websocketUrlOf(own('livekitUrl')) ?? '',
    livekitSipUri: livekitSipUriOf(own('livekitSipUri')) ?? '',
    trunkId: textOf(own('trunkId')),
    port,
    missedCallPort,
    publicBaseUrl: publicBaseUrlOf(own('publicBaseUrl')),
    model: modelOf(own('model')),
    openaiModel: textOf(own('openaiModel')),
    openaiEffort: textOf(own('openaiEffort')),
    claudeModel: textOf(own('claudeModel')),
    claudeEffort: textOf(own('claudeEffort')),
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
    missedCall,
    incomingCall,
    callNote: booleanOf(own('callNote'), false),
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

/**
 * The owner's number in E.164 form, read as scripts/phone/phone_numbers.py reads it: spaces, dashes and brackets are
 * ignored; a Polish number is +48 and nine digits (also 48 and nine digits, or nine digits alone); any other number is +
 * and 8 to 15 digits. Null when no spelling matches.
 */
export function ownerNumberOf(value: string): string | null {
  const compact = value.replace(/[\s\-()]/g, '');
  if (!compact.startsWith('+')) {
    if (/^[0-9]{9}$/.test(compact)) return `+48${compact}`;
    return /^48[0-9]{9}$/.test(compact) ? `+${compact}` : null;
  }
  const digits = compact.slice(1);
  if (digits.startsWith('48')) return /^48[0-9]{9}$/.test(digits) ? compact : null;
  return /^[1-9][0-9]{7,14}$/.test(digits) ? compact : null;
}

function ownerNumberOfSource(source: Source): string | undefined {
  const value = textOf(source);
  if (value === undefined) return undefined;
  const owner = ownerNumberOf(value);
  if (owner === null) throw new Error(`calls.json ${source.name} must be an E.164 number`);
  return owner;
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

/** The SIP host of a LiveKit Cloud project, as its project settings show it: <id>.sip.livekit.cloud or <id>.<region>.sip.livekit.cloud, with or without sip:. */
const LIVEKIT_SIP_HOST = /^(?:sip:)?([a-z0-9-]+(?:\.[a-z0-9-]+)?\.sip\.livekit\.cloud)$/;

/** The SIP address of the LiveKit Cloud project, stored with its sip: prefix. */
function livekitSipUriOf(source: Source): string | undefined {
  const value = textOf(source);
  if (value === undefined) return undefined;
  const match = LIVEKIT_SIP_HOST.exec(value.toLowerCase());
  if (match === null) {
    throw new Error(`calls.json ${source.name} must be the SIP address of the LiveKit project, such as sip:vjnxecm0tjk.sip.livekit.cloud`);
  }
  return `sip:${match[1]}`;
}

/**
 * The public address as the receiver and Twilio use it: https, or http on the loopback address, with no login, password,
 * query, fragment or trailing slash. Null otherwise.
 */
export function publicAddressOf(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.search !== '' || url.hash !== '') return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function publicBaseUrlOf(source: Source): string | undefined {
  const value = textOf(source);
  if (value === undefined) return undefined;
  const address = publicAddressOf(value);
  if (address === null) throw new Error(`calls.json ${source.name} must be an https address`);
  return address;
}

function portOf(source: Source, fallback: number = DEFAULT_PORT): number {
  if (source.value === undefined) return fallback;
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
