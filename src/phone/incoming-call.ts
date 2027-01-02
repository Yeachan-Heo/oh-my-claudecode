/**
 * Incoming calls of the phone: a call from the owner's number to the Twilio number reaches the phone agent.
 *
 * `enableIncomingCall` refuses while the missed call is on, checks the number and the trunk, creates the LiveKit trunk and
 * rule of the owner's number (incoming_rule.py), then routes the number to the phone's Twilio trunk, and only then writes
 * incomingCall to calls.json. The number's previous trunk is saved before it moves. `disableIncomingCall` removes the LiveKit
 * rule first, puts the number back on the trunk it had, and writes incomingCall off. Both run again after an interruption and
 * end in the same state. Twilio, LiveKit and the Python step are injected, so the tests run without them.
 */
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { readPhoneConfig, writePhoneConfig } from './config.js';
import { phonePaths } from './paths.js';
import { runProgram } from './python-env.js';
import { readSecrets } from './secrets.js';

const TWILIO_API = 'https://api.twilio.com';
const TRUNKS_URL = 'https://trunking.twilio.com/v1/Trunks';
/** The Twilio trunk that twilio_trunk.py makes in setup. Its termination side carries the outgoing calls. */
const TRUNK_NAME = 'omc-phone';
/** The name of the origination URL this module adds to that trunk. */
const ORIGINATION_NAME = 'omc-phone-incoming';
const LIVEKIT_CLOUD = '.livekit.cloud';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PAGES = 100;

const HINT_ALREADY_ON = 'The incoming calls are already on. Turn them off first.';
const HINT_MISSED_CALL = 'The missed call is on, and it cannot be on with the incoming calls. Turn it off first.';
const HINT_AGENT_MODEL = 'The agent model takes no incoming call. Choose a direct model first.';
const HINT_NOT_SET = 'The incoming calls need the Twilio account, the number and the owner number. Run omc phone setup first.';
const HINT_LIVEKIT_ADDRESS = 'The incoming calls need a LiveKit Cloud address, https://<project>.livekit.cloud.';
const HINT_APP = 'A Twilio application answers this number, so the incoming calls cannot take it. Remove the application first.';

export type IncomingCallRefusal =
  | 'already_on'
  | 'missed_call'
  | 'agent_model'
  | 'not_set'
  | 'livekit_address'
  | 'number'
  | 'app_managed'
  | 'twilio'
  | 'livekit'
  | 'restore';

export type IncomingCallOutcome = { ok: true; hint: string } | { ok: false; reason: IncomingCallRefusal; hint: string };

/** The Twilio number as Twilio holds it: its sid, the trunk it is on ('' for none), and whether an application answers it. */
export interface IncomingNumber {
  sid: string;
  trunkSid: string;
  appManaged: boolean;
}

/** The Twilio calls of the incoming calls. Each one names the trunk and the number it changes, and nothing else. */
export interface IncomingTwilio {
  /** The number with that E.164 spelling. Throws when the account has no such number. */
  number(number: string): Promise<IncomingNumber>;
  /** The sid of the phone's trunk. Throws when the account has none. */
  trunk(): Promise<string>;
  /** Puts the number on the trunk. */
  attach(trunkSid: string, numberSid: string): Promise<void>;
  /** Takes the number off the trunk. */
  detach(trunkSid: string, numberSid: string): Promise<void>;
  /** Adds the origination URL of the LiveKit address to the trunk, unless it is there. */
  route(trunkSid: string, sipUrl: string): Promise<void>;
  /** Removes the origination URLs of the trunk that name that LiveKit address. No other one is touched. */
  unroute(trunkSid: string, sipUrl: string): Promise<void>;
}

/** The LiveKit rule of the owner's number, made and removed by incoming_rule.py. */
export interface IncomingLiveKit {
  ensure(owner: string, number: string): Promise<void>;
  remove(): Promise<void>;
}

export interface IncomingCallDeps {
  twilio: IncomingTwilio;
  livekit: IncomingLiveKit;
}

/** The trunk the number was on before the incoming calls moved it: '' when it was on none. */
interface NumberCopy {
  sid: string;
  trunkSid: string;
}

/**
 * The SIP address of the LiveKit Cloud project behind the URL, as a Twilio origination URL, or null for any other address.
 * LiveKit Cloud serves SIP at <project>.sip.livekit.cloud.
 */
export function sipAddressOf(livekitUrl: string): string | null {
  let host: string;
  try {
    host = new URL(livekitUrl).hostname;
  } catch {
    return null;
  }
  if (!host.endsWith(LIVEKIT_CLOUD) || host.length === LIVEKIT_CLOUD.length) return null;
  const project = host.slice(0, -LIVEKIT_CLOUD.length);
  return `sip:${project}.sip.livekit.cloud;transport=tcp`;
}

/**
 * Turns the incoming calls on. A refusal leaves the config as it was; a LiveKit rule or a saved copy that a refusal left behind
 * is finished or replaced by the next run, so a rerun converges.
 */
export async function enableIncomingCall(deps: IncomingCallDeps): Promise<IncomingCallOutcome> {
  const before = readPhoneConfig();
  if (before.incomingCall) return refuse('already_on', HINT_ALREADY_ON);
  if (before.missedCall) return refuse('missed_call', HINT_MISSED_CALL);
  if (before.model === 'agent') return refuse('agent_model', HINT_AGENT_MODEL);
  if (before.accountId === '' || before.from === '' || before.ownerNumber === '') return refuse('not_set', HINT_NOT_SET);
  const sipUrl = sipAddressOf(before.livekitUrl);
  if (sipUrl === null) return refuse('livekit_address', HINT_LIVEKIT_ADDRESS);

  let number: IncomingNumber;
  try {
    number = await deps.twilio.number(before.from);
  } catch (error) {
    return refuse('number', `The Twilio number could not be read: ${reasonOf(error)}`);
  }
  if (number.appManaged) return refuse('app_managed', HINT_APP);

  let trunk: string;
  try {
    trunk = await deps.twilio.trunk();
  } catch (error) {
    return refuse('twilio', `The Twilio trunk could not be read: ${reasonOf(error)}`);
  }

  // Read before anything changes: a copy that cannot be read refuses the run with nothing changed.
  let copy: NumberCopy | null;
  try {
    copy = readNumberCopy();
  } catch (error) {
    return refuse('twilio', `The saved settings of the number could not be read: ${reasonOf(error)}`);
  }

  try {
    await deps.livekit.ensure(before.ownerNumber, before.from);
  } catch (error) {
    return refuse('livekit', `The LiveKit rule was not created: ${reasonOf(error)}`);
  }

  try {
    await deps.twilio.route(trunk, sipUrl);
    // Saved before the number moves, and only when no copy is kept: a rerun must not save the trunk this run set.
    if (copy === null) {
      writeNumberCopy({ sid: number.sid, trunkSid: number.trunkSid === trunk ? '' : number.trunkSid });
    }
    if (number.trunkSid !== trunk) {
      if (number.trunkSid !== '') await deps.twilio.detach(number.trunkSid, number.sid);
      await deps.twilio.attach(trunk, number.sid);
    }
  } catch (error) {
    return refuse('twilio', `The Twilio number was not moved: ${reasonOf(error)}. Turn the incoming calls on again to finish.`);
  }

  writePhoneConfig({ incomingCall: true });
  return { ok: true, hint: '' };
}

/** Turns the incoming calls off: the LiveKit rule goes first, then the number gets its saved trunk back. Runs on a rerun too. */
export async function disableIncomingCall(deps: IncomingCallDeps): Promise<IncomingCallOutcome> {
  const before = readPhoneConfig();
  if (before.accountId === '' || before.from === '' || before.ownerNumber === '') return refuse('not_set', HINT_NOT_SET);
  const sipUrl = sipAddressOf(before.livekitUrl);
  if (sipUrl === null) return refuse('livekit_address', HINT_LIVEKIT_ADDRESS);

  // Read before anything changes: a copy that cannot be read refuses the run with nothing changed.
  let copy: NumberCopy | null;
  try {
    copy = readNumberCopy();
  } catch (error) {
    return refuse('restore', `The saved settings of the number could not be read: ${reasonOf(error)}.`);
  }

  try {
    await deps.livekit.remove();
  } catch (error) {
    return refuse('livekit', `The LiveKit rule was not removed: ${reasonOf(error)}.`);
  }

  try {
    const target = copy?.trunkSid ?? '';
    const number = await deps.twilio.number(before.from);
    const trunk = await deps.twilio.trunk();
    // Only the phone's trunk is taken off. A number on another trunk, with no saved copy, is left alone.
    if (number.trunkSid === trunk) await deps.twilio.detach(trunk, number.sid);
    if (target !== '' && number.trunkSid !== target) await deps.twilio.attach(target, number.sid);
    await deps.twilio.unroute(trunk, sipUrl);
    removeNumberCopy();
  } catch (error) {
    return refuse('restore', `The Twilio number was not restored: ${reasonOf(error)}. Run omc phone incoming-call off again to finish.`);
  }

  writePhoneConfig({ incomingCall: false });
  return { ok: true, hint: '' };
}

/** The production dependencies: the account's Twilio REST calls and the LiveKit step in the venv of the installed phone. */
export function incomingCallDeps(accountSid: string, authToken: string, python: string, dir: string): IncomingCallDeps {
  return { twilio: incomingTwilio(accountSid, authToken), livekit: livekitRule(python, dir) };
}

/** The Twilio REST calls of the incoming calls, with the account's Basic authorization. The error names no token. */
export function incomingTwilio(accountSid: string, authToken: string, fetchFn: typeof fetch = fetch): IncomingTwilio {
  const account = `${TWILIO_API}/2010-04-01/Accounts/${encodeURIComponent(accountSid)}`;
  const authorization = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;

  const call = async (url: string, method: 'GET' | 'POST' | 'DELETE', body?: URLSearchParams): Promise<unknown> => {
    const headers: Record<string, string> = { Authorization: authorization };
    if (body !== undefined) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const response = await fetchFn(url, { method, headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`twilio request failed with HTTP ${response.status}`);
    const text = await response.text();
    return text === '' ? {} : JSON.parse(text);
  };

  /** Reads every page of a Trunking list. A link that leaves Twilio's host over https is refused. */
  const listAll = async (url: string, key: string): Promise<Record<string, unknown>[]> => {
    const items: Record<string, unknown>[] = [];
    const host = new URL(url).host;
    let next: string | undefined = url;
    for (let page = 0; next !== undefined; page++) {
      if (page >= MAX_PAGES) throw new Error(`Twilio has more than ${MAX_PAGES} pages of ${key}`);
      const data = await call(next, 'GET');
      const list = isRecord(data) && Array.isArray(data[key]) ? (data[key] as unknown[]) : [];
      for (const item of list) if (isRecord(item)) items.push(item);
      const following = isRecord(data) && isRecord(data.meta) ? textOf(data.meta.next_page_url) : '';
      if (following === '') {
        next = undefined;
      } else {
        const parsed = new URL(following, next);
        if (parsed.protocol !== 'https:' || parsed.host !== host) throw new Error('Twilio returned a page address outside Twilio');
        next = parsed.href;
      }
    }
    return items;
  };

  const trunkUrl = (trunkSid: string): string => `${TRUNKS_URL}/${encodeURIComponent(trunkSid)}`;

  return {
    async number(number) {
      const data = await call(`${account}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(number)}`, 'GET');
      const list = isRecord(data) && Array.isArray(data.incoming_phone_numbers) ? (data.incoming_phone_numbers as unknown[]) : [];
      const found: unknown = list[0];
      if (!isRecord(found) || typeof found.sid !== 'string') throw new Error('the number is not in this Twilio account');
      return {
        sid: found.sid,
        trunkSid: textOf(found.trunk_sid),
        appManaged: textOf(found.voice_application_sid) !== '',
      };
    },
    async trunk() {
      const trunk = (await listAll(TRUNKS_URL, 'trunks')).find((item) => item.friendly_name === TRUNK_NAME);
      if (trunk === undefined || typeof trunk.sid !== 'string') {
        throw new Error(`no Twilio trunk named ${TRUNK_NAME} on the account`);
      }
      return trunk.sid;
    },
    async attach(trunkSid, numberSid) {
      await call(`${trunkUrl(trunkSid)}/PhoneNumbers`, 'POST', new URLSearchParams({ PhoneNumberSid: numberSid }));
    },
    async detach(trunkSid, numberSid) {
      await call(`${trunkUrl(trunkSid)}/PhoneNumbers/${encodeURIComponent(numberSid)}`, 'DELETE');
    },
    async route(trunkSid, sipUrl) {
      const url = `${trunkUrl(trunkSid)}/OriginationUrls`;
      const urls = await listAll(url, 'origination_urls');
      if (urls.some((item) => item.sip_url === sipUrl)) return;
      await call(
        url,
        'POST',
        new URLSearchParams({ FriendlyName: ORIGINATION_NAME, SipUrl: sipUrl, Priority: '1', Weight: '1', Enabled: 'true' }),
      );
    },
    async unroute(trunkSid, sipUrl) {
      const url = `${trunkUrl(trunkSid)}/OriginationUrls`;
      for (const item of await listAll(url, 'origination_urls')) {
        if (item.sip_url === sipUrl && typeof item.sid === 'string') {
          await call(`${url}/${encodeURIComponent(item.sid)}`, 'DELETE');
        }
      }
    },
  };
}

/** The Python step of the LiveKit rule, run in the venv of the installed phone with the phone's settings and keys. */
const ENSURE_SCRIPT = [
  'import asyncio, os, sys, config, incoming_rule',
  'try:',
  '    asyncio.run(incoming_rule.ensure(config.load(os.environ), sys.argv[1], sys.argv[2]))',
  'except (incoming_rule.IncomingRuleError, SystemExit) as exc:',
  '    print(exc, file=sys.stderr)',
  '    sys.exit(1)',
].join('\n');

const REMOVE_SCRIPT = [
  'import asyncio, os, sys, config, incoming_rule',
  'try:',
  '    asyncio.run(incoming_rule.remove(config.load(os.environ)))',
  'except (incoming_rule.IncomingRuleError, SystemExit) as exc:',
  '    print(exc, file=sys.stderr)',
  '    sys.exit(1)',
].join('\n');

function livekitRule(python: string, dir: string): IncomingLiveKit {
  // The Twilio token stays out: the LiveKit step does not read it.
  const secrets = { ...readSecrets() };
  delete secrets.OMC_TWILIO_AUTH_TOKEN;
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, OMC_PHONE_RUNTIME: phonePaths().runtimeFile, ...secrets };
  const run = async (script: string, args: string[]): Promise<void> => {
    const result = await runProgram(python, ['-c', script, ...args], { cwd: dir, env });
    if (result.code !== 0) throw new Error(result.stderr.trim() || 'the LiveKit step failed');
  };
  return {
    ensure: (owner, number) => run(ENSURE_SCRIPT, [owner, number]),
    remove: () => run(REMOVE_SCRIPT, []),
  };
}

function numberFilePath(): string {
  return join(phonePaths().runDir, 'incoming-call-number.json');
}

/** The trunk the number was saved with. Null when no copy is kept; a copy that cannot be read throws, so it is never guessed. */
function readNumberCopy(): NumberCopy | null {
  let text: string;
  try {
    text = readFileSync(numberFilePath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (!isRecord(value) || typeof value.sid !== 'string' || typeof value.trunkSid !== 'string') {
    throw new Error('the saved settings of the number are unreadable');
  }
  return { sid: value.sid, trunkSid: value.trunkSid };
}

function writeNumberCopy(copy: NumberCopy): void {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  atomicWriteJsonSync(numberFilePath(), copy, undefined, undefined, true);
}

function removeNumberCopy(): void {
  rmSync(numberFilePath(), { force: true });
}

function refuse(reason: IncomingCallRefusal, hint: string): IncomingCallOutcome {
  return { ok: false, reason, hint };
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
