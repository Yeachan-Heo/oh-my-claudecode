/**
 * Incoming calls of the phone: a call from the owner's number to the Twilio number reaches the phone agent.
 *
 * `enableIncomingCall` needs the PIN and the SIP address of the LiveKit Cloud project, checks the number and the trunk, and saves
 * a copy of the number's trunk before anything changes. Then it creates the LiveKit trunk and rule of the owner's number
 * (incoming_rule.py), routes the number to the phone's Twilio trunk, and only then writes incomingCall to calls.json. A failed
 * step undoes the steps before it. When the undo fails too, the copy stays, and `disableIncomingCall` finishes the job, unless
 * the failure came before Twilio changed anything (see `undoEnable`).
 * `disableIncomingCall` removes the LiveKit rule first, puts the number back on the trunk its copy names, and writes incomingCall
 * off. Twilio, LiveKit and the Python step are injected, so the tests run without them.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { readPhoneConfig, writePhoneConfig } from './config.js';
import { keysForLivekit } from './livekit.js';
import { phonePaths } from './paths.js';
import { phoneUnitInstalled } from './process.js';
import { runProgram, writeRuntimeFile } from './python-env.js';
import { INCOMING_PIN_NAME, INCOMING_PIN_RULE, readSecrets } from './secrets.js';

const TWILIO_API = 'https://api.twilio.com';
const TRUNKS_URL = 'https://trunking.twilio.com/v1/Trunks';
/** The Twilio trunk that twilio_trunk.py makes in setup. Its termination side carries the outgoing calls. */
const TRUNK_NAME = 'omc-phone';
/** The friendly name of the origination URLs this module adds to that trunk. Only URLs with this name are ever changed. */
const ORIGINATION_NAME = 'omc-phone-incoming';
const LIVEKIT_CLOUD = '.livekit.cloud';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PAGES = 100;

const HINT_ALREADY_ON = 'The incoming calls are already on. Turn them off first.';
const HINT_MISSED_CALL = 'The missed call is on, and it cannot be on with the incoming calls. Turn it off first.';
const HINT_AGENT_MODEL = 'The agent model takes no incoming call. Choose a direct model first.';
export const HINT_NOT_SET = 'The incoming calls need the Twilio account, the number and the owner number. Run omc phone setup first.';
const HINT_LIVEKIT_ADDRESS = 'The incoming calls need a LiveKit Cloud address, https://<project>.livekit.cloud.';
const HINT_LIVEKIT_SIP =
  'The incoming calls need the SIP address of your LiveKit Cloud project. Copy the SIP URI from the Project settings page ' +
  '(https://cloud.livekit.io/projects/p_/settings/project), or run lk project list --json and take the ProjectId without its p_ ' +
  'prefix: sip:<id>.sip.livekit.cloud. Put it in calls.json as phone.livekitSipUri, then run omc phone incoming-call on again. ' +
  'Docs: https://docs.livekit.io/telephony/start/sip-trunk-setup/';
const HINT_APP = 'A Twilio application answers this number, so the incoming calls cannot take it. Remove the application first.';
const HINT_NO_NUMBER = 'The phone number is not in the Twilio account. Check phone.from in calls.json.';
const HINT_NO_TRUNK = 'The Twilio trunk omc-phone is not in the account. Run omc phone setup first.';
const HINT_PIN_MISSING =
  `The incoming calls need a PIN of 6 to 12 digits in ${INCOMING_PIN_NAME}. Set it in the environment or in secrets.env of the phone, ` +
  'then run omc phone incoming-call on again.';
const HINT_PIN_FORMAT = `${INCOMING_PIN_NAME} must be 6 to 12 digits. Set it in the environment or in secrets.env of the phone, then run omc phone incoming-call on again.`;
const HINT_PIN_SERVICE =
  `The phone service reads ${INCOMING_PIN_NAME} only from secrets.env of the phone, not from the shell, and it needs a PIN of 6 to 12 ` +
  'digits there. Put the PIN in secrets.env; its value is not printed.';

export type IncomingCallRefusal =
  | 'pin'
  | 'already_on'
  | 'missed_call'
  | 'agent_model'
  | 'not_set'
  | 'livekit_address'
  | 'livekit_sip'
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
  /** The number with that E.164 spelling, or null when the account has no such number. */
  number(number: string): Promise<IncomingNumber | null>;
  /** The sid of the phone's trunk, or null when the account has none. */
  trunk(): Promise<string | null>;
  /** Whether the trunk with that sid is in the account. */
  trunkExists(trunkSid: string): Promise<boolean>;
  /** Puts the number on the trunk. */
  attach(trunkSid: string, numberSid: string): Promise<void>;
  /** Takes the number off the trunk. */
  detach(trunkSid: string, numberSid: string): Promise<void>;
  /** Adds the origination URL of the LiveKit address to the trunk, unless it is there. Earlier URLs of this module for another address go. */
  route(trunkSid: string, sipUrl: string): Promise<void>;
  /** Removes every origination URL this module added to the trunk, whatever address it names. No other URL is touched. */
  unroute(trunkSid: string): Promise<void>;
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

/** The trunk the number was on before the incoming calls moved it: '' when it was on none. Kept for the number with that sid only. */
interface NumberCopy {
  sid: string;
  trunkSid: string;
}

/** True while a copy of the number is kept: the incoming calls are on, or a run left them half done. */
export function incomingCallPending(): boolean {
  return existsSync(numberFilePath());
}

/** A refused Twilio request. Its message names the status and never the token. */
class TwilioStatusError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`twilio request failed with HTTP ${status}`);
    this.status = status;
  }
}

/** True for a LiveKit Cloud address: its project has a SIP address of its own, which phone.livekitSipUri names. */
function isLivekitCloud(livekitUrl: string): boolean {
  let host: string;
  try {
    host = new URL(livekitUrl).hostname;
  } catch {
    return false;
  }
  return host.endsWith(LIVEKIT_CLOUD) && host.length > LIVEKIT_CLOUD.length;
}

/**
 * The origination URL Twilio sends the incoming calls to: the SIP address of the LiveKit Cloud project, as its settings show it.
 * The SIP address is not derived from the URL, since the project ID behind the URL differs. Null for an own LiveKit server or
 * when no SIP address is set.
 */
export function sipAddressOf(livekitUrl: string, livekitSipUri: string): string | null {
  if (!isLivekitCloud(livekitUrl) || livekitSipUri === '') return null;
  return `${livekitSipUri};transport=tcp`;
}

/**
 * Why the PIN of the phone service is not usable, or null when it is. The installed unit starts the voice process without the
 * variables of a shell, so the PIN must be in secrets.env. Its value is never part of the text.
 */
export function servicePinProblem(): string | null {
  const value = readSecrets()[INCOMING_PIN_NAME]?.trim() ?? '';
  return INCOMING_PIN_RULE.test(value) ? null : HINT_PIN_SERVICE;
}

/** Why the PIN of the incoming calls is not usable, or null when it is. It is read from the environment, then from secrets.env. */
function incomingPinProblem(): string | null {
  if (phoneUnitInstalled()) return servicePinProblem();
  const fromEnvironment = process.env[INCOMING_PIN_NAME]?.trim();
  const value = fromEnvironment !== undefined && fromEnvironment !== '' ? fromEnvironment : readSecrets()[INCOMING_PIN_NAME]?.trim();
  if (value === undefined || value === '') return HINT_PIN_MISSING;
  return INCOMING_PIN_RULE.test(value) ? null : HINT_PIN_FORMAT;
}

/**
 * Turns the incoming calls on. A refusal leaves the config as it was. A failed step is undone; a step whose undo fails too
 * leaves the copy of the number, and `disableIncomingCall` finishes the job.
 */
export async function enableIncomingCall(deps: IncomingCallDeps): Promise<IncomingCallOutcome> {
  const pinProblem = incomingPinProblem();
  if (pinProblem !== null) return refuse('pin', pinProblem);
  const before = readPhoneConfig();
  if (before.incomingCall) return refuse('already_on', HINT_ALREADY_ON);
  if (before.missedCall) return refuse('missed_call', HINT_MISSED_CALL);
  if (before.model === 'agent') return refuse('agent_model', HINT_AGENT_MODEL);
  if (before.accountId === '' || before.from === '' || before.ownerNumber === '') return refuse('not_set', HINT_NOT_SET);
  const sipUrl = sipAddressOf(before.livekitUrl, before.livekitSipUri);
  if (sipUrl === null) {
    return isLivekitCloud(before.livekitUrl) ? refuse('livekit_sip', HINT_LIVEKIT_SIP) : refuse('livekit_address', HINT_LIVEKIT_ADDRESS);
  }

  let number: IncomingNumber | null;
  try {
    number = await deps.twilio.number(before.from);
  } catch (error) {
    return refuse('number', `The Twilio number could not be read: ${reasonOf(error)}`);
  }
  if (number === null) return refuse('number', HINT_NO_NUMBER);
  if (number.appManaged) return refuse('app_managed', HINT_APP);

  let trunk: string | null;
  try {
    trunk = await deps.twilio.trunk();
  } catch (error) {
    return refuse('twilio', `The Twilio trunk could not be read: ${reasonOf(error)}`);
  }
  if (trunk === null) return refuse('twilio', HINT_NO_TRUNK);

  // Read before anything changes: a copy that cannot be read refuses the run with nothing changed.
  let copy: NumberCopy | null;
  try {
    copy = readNumberCopy();
  } catch (error) {
    return refuse('twilio', `The saved settings of the number could not be read: ${reasonOf(error)}`);
  }

  // Saved before the LiveKit rule or the number changes, so an interrupted run leaves it for off or a rerun. A copy for this number
  // is kept, so a rerun saves no trunk that this run set; a copy for another number is replaced.
  const kept = copy !== null && copy.sid === number.sid ? copy : null;
  const saved: NumberCopy = kept ?? { sid: number.sid, trunkSid: number.trunkSid === trunk ? '' : number.trunkSid };
  if (kept === null) {
    try {
      writeNumberCopy(saved);
    } catch (error) {
      return refuse('restore', `The saved settings of the number could not be written: ${reasonOf(error)}`);
    }
  }

  let step: IncomingCallRefusal = 'livekit';
  try {
    // The LiveKit step connects to the address runtime.json names, so runtime.json follows calls.json first. Without a trunk the
    // runtime file may belong to an unfinished setup, which setup and remove read as it is, so it is left alone then.
    if (before.trunkId !== undefined) writeRuntimeFile(before);
    await deps.livekit.ensure(before.ownerNumber, before.from);
    step = 'twilio';
    await deps.twilio.route(trunk, sipUrl);
    if (number.trunkSid !== trunk) {
      if (number.trunkSid !== '') await deps.twilio.detach(number.trunkSid, number.sid);
      await deps.twilio.attach(trunk, number.sid);
    }
    writePhoneConfig({ incomingCall: true });
  } catch (error) {
    return undoEnable(deps, before.from, saved, step, reasonOf(error), kept !== null);
  }
  return { ok: true, hint: '' };
}

/**
 * Undoes the steps of an enable that failed: the LiveKit rule goes, the number gets its copy back, the origination URL goes. The
 * copy goes only when the undo succeeds; otherwise it stays, and the next off or enable finishes the undo. The one exception: a
 * LiveKit step that fails before Twilio is changed, with a copy this run saved, leaves nothing to restore, so the copy goes even
 * when the LiveKit rule cannot be removed. A kept copy may belong to a run that did change Twilio, so it always stays.
 */
async function undoEnable(
  deps: IncomingCallDeps,
  from: string,
  saved: NumberCopy,
  reason: IncomingCallRefusal,
  problem: string,
  copyKept: boolean,
): Promise<IncomingCallOutcome> {
  const undoFailed = (error: unknown): IncomingCallOutcome =>
    refuse(
      'restore',
      `The incoming calls were not turned on (${problem}), and the steps already done could not be undone (${reasonOf(error)}). ` +
        'Run omc phone incoming-call off to finish.',
    );
  try {
    await deps.livekit.remove();
  } catch (error) {
    if (reason !== 'livekit' || copyKept) return undoFailed(error);
    removeNumberCopy();
    return refuse(
      'livekit',
      `The incoming calls were not turned on (${problem}), and the LiveKit rule was not removed (${reasonOf(error)}). ` +
        'Twilio was not changed. An entry named omc-phone-incoming may remain in the LiveKit project: run omc phone incoming-call off ' +
          'to remove it, once LiveKit answers.',
    );
  }
  try {
    await restoreNumber(deps.twilio, from, saved);
  } catch (error) {
    return undoFailed(error);
  }
  removeNumberCopy();
  return refuse(reason, `The incoming calls were not turned on (${problem}). The steps already done were undone.`);
}

/**
 * Turns the incoming calls off: the LiveKit rule goes first, then the number gets its copy back. Runs on a rerun too. The account
 * comes with deps, so calls.json may name none here: remove takes it from the runtime file.
 */
export async function disableIncomingCall(deps: IncomingCallDeps): Promise<IncomingCallOutcome> {
  const before = readPhoneConfig();
  if (before.from === '' || before.ownerNumber === '') return refuse('not_set', HINT_NOT_SET);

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

  let hint: string;
  try {
    hint = await restoreNumber(deps.twilio, before.from, copy);
  } catch (error) {
    return refuse('restore', `The Twilio number was not restored: ${reasonOf(error)}. Run omc phone incoming-call off again to finish.`);
  }

  writePhoneConfig({ incomingCall: false });
  removeNumberCopy();
  return { ok: true, hint };
}

/**
 * Puts the number back on the trunk its copy names, and takes it off the phone trunk. The copy applies only to the number it was
 * saved for. Without one, the number keeps its trunk, except the phone trunk, which it leaves. A trunk that is gone from Twilio is
 * not restored to; the number is left where it is and the hint says so. Returns that hint, or '' when nothing was skipped.
 */
async function restoreNumber(twilio: IncomingTwilio, from: string, copy: NumberCopy | null): Promise<string> {
  const number = await twilio.number(from);
  const trunk = await twilio.trunk();
  let hint = '';
  if (number !== null) {
    const onPhoneTrunk = trunk !== null && number.trunkSid === trunk;
    let target = onPhoneTrunk ? '' : number.trunkSid;
    if (copy !== null && copy.sid === number.sid) {
      if (copy.trunkSid === '' || (await twilio.trunkExists(copy.trunkSid))) {
        target = copy.trunkSid;
      } else {
        hint = 'The trunk the number was on before the incoming calls is no longer in Twilio, so the number is not moved back to it.';
      }
    }
    if (trunk !== null && onPhoneTrunk && target !== trunk) await twilio.detach(trunk, number.sid);
    if (target !== '' && target !== number.trunkSid) await twilio.attach(target, number.sid);
  }
  if (trunk !== null) await twilio.unroute(trunk);
  return hint;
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
    if (!response.ok) throw new TwilioStatusError(response.status);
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
        const parsed: URL = new URL(following, next);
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
      if (!isRecord(found) || typeof found.sid !== 'string') return null;
      return {
        sid: found.sid,
        trunkSid: textOf(found.trunk_sid),
        appManaged: textOf(found.voice_application_sid) !== '',
      };
    },
    async trunk() {
      const trunk = (await listAll(TRUNKS_URL, 'trunks')).find((item) => item.friendly_name === TRUNK_NAME);
      return trunk !== undefined && typeof trunk.sid === 'string' ? trunk.sid : null;
    },
    async trunkExists(trunkSid) {
      try {
        await call(trunkUrl(trunkSid), 'GET');
        return true;
      } catch (error) {
        if (error instanceof TwilioStatusError && error.status === 404) return false;
        throw error;
      }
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
      // The project's SIP address may have changed: an URL this module added for another address goes.
      for (const item of urls) {
        if (item.friendly_name === ORIGINATION_NAME && item.sip_url !== sipUrl && typeof item.sid === 'string') {
          await call(`${url}/${encodeURIComponent(item.sid)}`, 'DELETE');
        }
      }
      if (urls.some((item) => item.sip_url === sipUrl)) return;
      await call(
        url,
        'POST',
        new URLSearchParams({ FriendlyName: ORIGINATION_NAME, SipUrl: sipUrl, Priority: '1', Weight: '1', Enabled: 'true' }),
      );
    },
    async unroute(trunkSid) {
      const url = `${trunkUrl(trunkSid)}/OriginationUrls`;
      for (const item of await listAll(url, 'origination_urls')) {
        if (item.friendly_name === ORIGINATION_NAME && typeof item.sid === 'string') {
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

/** The LiveKit address the runtime file names, or undefined when the file is missing, unreadable or names none. */
function runtimeLivekitUrl(): string | undefined {
  const file = phonePaths().runtimeFile;
  if (!existsSync(file)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const value = isRecord(parsed) ? textOf(parsed.livekitUrl) : '';
    return value === '' ? undefined : value;
  } catch {
    return undefined;
  }
}

function livekitRule(python: string, dir: string): IncomingLiveKit {
  // The Twilio token and the PIN stay out: the LiveKit step reads neither. The Python step connects to the address of runtime.json,
  // so the address and the keys are chosen each time the step runs, after runtime.json names it. calls.json is the fallback when the
  // runtime file names none.
  const run = async (script: string, args: string[]): Promise<void> => {
    const livekitUrl = runtimeLivekitUrl() ?? readPhoneConfig().livekitUrl;
    const secrets = keysForLivekit(livekitUrl, { ...readSecrets() });
    delete secrets.OMC_TWILIO_AUTH_TOKEN;
    delete secrets[INCOMING_PIN_NAME];
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, OMC_PHONE_RUNTIME: phonePaths().runtimeFile, ...secrets };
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
