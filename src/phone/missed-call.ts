/**
 * The missed-call receiver of the phone. A call from the owner's number to the Twilio number gets a busy reject, and the
 * owner is called back by the phone's own session MISSED_CALL_DELAY_MS later. Every other call, a hidden number included,
 * gets the busy reject and nothing else.
 *
 * `enableMissedCall` refuses while incomingCall is on. Otherwise it checks the number, starts the receiver, checks the public
 * address with a good and a bad signature, copies the number's voice settings, and only then points the number at the
 * receiver. A number that a Twilio application answers, or that is on a SIP trunk, is refused. `disableMissedCall` puts the copy back and stops the
 * receiver. Twilio and the receiver process are injected, so the tests run without either.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startIngress, type IngressRequest, type IngressResult } from '../ingress/http.js';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../lib/atomic-write.js';
import { acquireFileLock, releaseFileLock } from '../lib/file-lock.js';
import { NO_HOOK_BUDGET_MS, secretsEnvironment } from '../notifications/secrets-helper.js';
import { getProcessStartIdentitySync, isProcessAlive } from '../platform/index.js';
import { twilioSignature, verifyTwilioSignature } from '../voice/calls/twilio.js';
import type { CallResult } from './call.js';
import { publicAddressOf, readPhoneConfig, writePhoneConfig, type PhoneConfig } from './config.js';
import { phonePaths } from './paths.js';
import { readSecrets } from './secrets.js';

/** The path Twilio posts a call to. The public address of the receiver is followed by it. */
export const MISSED_CALL_PATH = '/voice/twilio';
/** The wait between the busy reject and the callback: the owner has hung up by then. */
export const MISSED_CALL_DELAY_MS = 10_000;
/** Callbacks accepted in an hour. A refused request does not count. */
export const MISSED_CALL_HOUR_LIMIT = 10;
/** Accepted CallSids kept in the counter file, so that a repeated request places nothing. */
const SEEN_LIMIT = 256;
const HOUR_MS = 3_600_000;
const REQUEST_TIMEOUT_MS = 15_000;
const TWILIO_API = 'https://api.twilio.com';
/** A number that is not the owner's, so the probe places nothing. It is Twilio's test number. */
const PROBE_FROM = '+15005550006';
const BUSY = '<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/></Response>';
/** The receiver log line that says its port is open. A start waits for it. */
const LISTENING = 'listening on 127.0.0.1:';
const READY_WAIT_MS = 30_000;
const READY_POLL_MS = 250;
const STOP_WAIT_MS = 10_000;
const STOP_POLL_MS = 250;
/** How long a start or a stop waits for the receiver lock: a start takes up to READY_WAIT_MS, a stop up to STOP_WAIT_MS. */
const RECEIVER_LOCK_WAIT_MS = 45_000;
/** How often the voice supervisor checks that the receiver runs while the missed call is on. */
export const MISSED_CALL_CHECK_MS = 10_000;
const TWILIO_TOKEN_NAME = 'OMC_TWILIO_AUTH_TOKEN';

const HINT_ALREADY_ON = 'The missed call is already on. Run omc phone missed-call off first.';
const HINT_NOT_SET = 'The missed call needs the Twilio account, the number and the owner number. Run omc phone setup first.';
const HINT_ADDRESS = 'The public address must be https://, or http:// on 127.0.0.1 or localhost, with no query or fragment.';
const HINT_APP = 'A Twilio application answers this number, so the missed call cannot take it. Remove the application first.';
const HINT_INCOMING = 'The incoming calls are on, and they cannot be on with the missed call. Run omc phone incoming-call off first, then run omc phone missed-call on again.';
const HINT_TRUNK =
  'The Twilio number is on a SIP trunk, and Twilio does not send the calls of such a number to the voice URL. If incoming calls put it there, run omc phone incoming-call off; otherwise take the number off its trunk in Twilio.';
const HINT_COPY_KEPT =
  'The saved settings of the number are kept from an earlier change. Run omc phone missed-call off first: it puts them back.';
const HINT_REPLACED =
  'The number had a voice URL before. That URL stops receiving calls until omc phone missed-call off puts it back.';
const HINT_RESUMED = 'The missed-call receiver was not running, so it is started again.';
const HINT_OTHER_ADDRESS =
  'The missed call is on with another public address. Run omc phone missed-call off first, then on with the new address.';
const HINT_NO_ADDRESS = 'The missed call is on, but its public address is not set. Run omc phone missed-call off, then on with the address.';
const NO_TOKEN_REASON =
  'The Twilio Auth Token is not in the environment, the secrets helper or secrets.env, so the receiver cannot start. Store it in secrets.env; the supervisor starts the receiver at its next check.';

/** The voice settings of the number as Twilio holds them. */
export interface NumberSettings {
  sid: string;
  voiceUrl: string;
  voiceMethod: string;
  /** The SIP trunk the number is on; empty when it is on none. Twilio does not send a trunk number's calls to its voice URL. */
  trunkSid: string;
  /** True when a Twilio application answers the number. The missed call does not take such a number. */
  appManaged: boolean;
}

/** The Twilio calls the missed call makes. The account's number is found by its E.164 spelling. */
export interface TwilioNumbers {
  /** The settings of the account's number. Throws when the account has no such number. */
  find(number: string): Promise<NumberSettings>;
  /** Sets the voice URL and method of the number with that sid. */
  update(sid: string, voice: { url: string; method: string }): Promise<void>;
}

/** The receiver as a process of its own. `start` resolves once the receiver listens; `stop` resolves once it is gone. */
export interface MissedCallReceiverProcess {
  running(): boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface MissedCallDeps {
  twilio: TwilioNumbers;
  receiver: MissedCallReceiverProcess;
  /** Checks the public address: a good signature must get 200 and a bad one 403. Rejects when either does not. */
  probe: (publicBaseUrl: string, to: string) => Promise<void>;
}

export type MissedCallRefusal =
  | 'already_on'
  | 'not_set'
  | 'address'
  | 'number'
  | 'app_managed'
  | 'trunk'
  | 'copy'
  | 'incoming_call'
  | 'receiver'
  | 'probe'
  | 'twilio'
  | 'restore';

export type MissedCallOutcome = { ok: true; hint: string } | { ok: false; reason: MissedCallRefusal; hint: string };

/** A running receiver: its port on 127.0.0.1, and its close. */
export interface MissedCallServer {
  readonly port: number;
  close(): Promise<void>;
}

/** The voice settings of the number before the change, kept until the missed call is switched off. */
interface NumberCopy {
  sid: string;
  voiceUrl: string;
  voiceMethod: string;
}

/** A callback the owner's number was answered with, as the counter file keeps it. */
interface Accepted {
  at: number;
  /** The CallSid of the request, or an empty string when the request had none. */
  callSid: string;
}

/** Turns the missed call on. Nothing of the number changes unless every earlier step passed. */
export async function enableMissedCall(publicBaseUrl: string, deps: MissedCallDeps): Promise<MissedCallOutcome> {
  const before = readPhoneConfig();
  if (before.incomingCall) return refuse('incoming_call', HINT_INCOMING);
  if (before.missedCall) return resumeReceiver(publicBaseUrl, before, deps);
  if (before.accountId === '' || before.from === '' || before.ownerNumber === '') return refuse('not_set', HINT_NOT_SET);
  const address = publicAddressOf(publicBaseUrl);
  if (address === null) return refuse('address', HINT_ADDRESS);
  // A saved copy is the only record of the settings the number had before. A new one never replaces it.
  let saved: NumberCopy | null;
  try {
    saved = readNumberCopy();
  } catch (error) {
    return refuse('copy', copyUnreadable(error));
  }
  if (saved !== null) return refuse('copy', HINT_COPY_KEPT);
  let number: NumberSettings;
  try {
    number = await deps.twilio.find(before.from);
  } catch (error) {
    return refuse('number', `The Twilio number could not be read: ${reasonOf(error)}`);
  }
  if (number.appManaged) return refuse('app_managed', HINT_APP);
  if (number.trunkSid) return refuse('trunk', HINT_TRUNK);

  // The receiver reads the address and the switch from calls.json when it starts, so both are written before it starts.
  writePhoneConfig({ publicBaseUrl: address, missedCall: true });
  const fail = async (reason: MissedCallRefusal, hint: string): Promise<MissedCallOutcome> => {
    const stopped = await deps.receiver.stop().then(
      () => '',
      (error: unknown) => ` The receiver did not stop: ${reasonOf(error)}.`,
    );
    writePhoneConfig({ publicBaseUrl: before.publicBaseUrl, missedCall: false });
    return refuse(reason, hint + stopped);
  };
  try {
    await deps.receiver.start();
  } catch (error) {
    return fail('receiver', `The missed-call receiver did not start: ${reasonOf(error)}`);
  }
  try {
    await deps.probe(address, before.from);
  } catch (error) {
    return fail('probe', `The public address did not pass the signature check: ${reasonOf(error)}`);
  }
  try {
    writeNumberCopy({ sid: number.sid, voiceUrl: number.voiceUrl, voiceMethod: number.voiceMethod });
  } catch (error) {
    return fail('twilio', `The saved settings of the number could not be written, so the number was not changed: ${reasonOf(error)}`);
  }
  try {
    await deps.twilio.update(number.sid, { url: address + MISSED_CALL_PATH, method: 'POST' });
  } catch (error) {
    if (error instanceof TwilioRejectedError) {
      // Twilio refused the change with a 4xx status, so it applied nothing: the copy is of no use and goes.
      removeNumberCopy();
      return fail('twilio', `The Twilio number was not changed: ${reasonOf(error)}`);
    }
    // No answer may still have changed the number: the copy stays, and missed-call off puts the settings back.
    return fail('twilio', `The Twilio number may have changed, so its saved settings are kept. Run omc phone missed-call off to put them back: ${reasonOf(error)}`);
  }
  return { ok: true, hint: number.voiceUrl !== '' ? HINT_REPLACED : '' };
}

/**
 * The missed call is on: a receiver that does not run is started again with the token it has, and the number keeps the
 * settings it has. The public address must be the one the switch was turned on with.
 */
async function resumeReceiver(publicBaseUrl: string, before: PhoneConfig, deps: MissedCallDeps): Promise<MissedCallOutcome> {
  if (deps.receiver.running()) return refuse('already_on', HINT_ALREADY_ON);
  const address = publicAddressOf(publicBaseUrl);
  if (address === null) return refuse('address', HINT_ADDRESS);
  if (address !== before.publicBaseUrl) return refuse('address', HINT_OTHER_ADDRESS);
  try {
    await deps.receiver.start();
  } catch (error) {
    return refuse('receiver', `The missed-call receiver did not start: ${reasonOf(error)}`);
  }
  return { ok: true, hint: HINT_RESUMED };
}

/** Turns the missed call off: the number gets its saved settings back, then the receiver stops. */
export async function disableMissedCall(deps: Pick<MissedCallDeps, 'twilio' | 'receiver'>): Promise<MissedCallOutcome> {
  let copy: NumberCopy | null;
  try {
    copy = readNumberCopy();
  } catch (error) {
    return refuse('restore', `${copyUnreadable(error)} The missed call stays on.`);
  }
  if (copy !== null) {
    try {
      await deps.twilio.update(copy.sid, { url: copy.voiceUrl, method: copy.voiceMethod });
    } catch (error) {
      return refuse('restore', `The Twilio number was not restored: ${reasonOf(error)}. The missed call stays on.`);
    }
    removeNumberCopy();
  }
  try {
    await deps.receiver.stop();
  } catch (error) {
    return refuse('receiver', `The missed-call receiver did not stop: ${reasonOf(error)}.`);
  }
  writePhoneConfig({ publicBaseUrl: undefined, missedCall: false });
  return { ok: true, hint: copy === null ? 'No saved settings of the number were found, so the number was not changed.' : '' };
}

/** Whether the missed call is on in calls.json, and whether its receiver process runs now. */
export function missedCallStatus(deps: Pick<MissedCallDeps, 'receiver'>): { on: boolean; receiverRunning: boolean } {
  return { on: readPhoneConfig().missedCall, receiverRunning: deps.receiver.running() };
}

function refuse(reason: MissedCallRefusal, hint: string): MissedCallOutcome {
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

/**
 * The voice settings the number had, and the sid they belong to. Null when no copy is kept. Throws when the file is there but
 * is not a copy: a change is then refused, so nothing is written over it.
 */
function readNumberCopy(): NumberCopy | null {
  let text: string;
  try {
    text = readFileSync(numberFilePath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('the file is not valid JSON');
  }
  if (
    !isRecord(value) ||
    typeof value.sid !== 'string' ||
    value.sid === '' ||
    typeof value.voiceUrl !== 'string' ||
    typeof value.voiceMethod !== 'string'
  ) {
    throw new Error('the file holds no settings of the number');
  }
  return { sid: value.sid, voiceUrl: value.voiceUrl, voiceMethod: value.voiceMethod };
}

function copyUnreadable(error: unknown): string {
  return `The saved settings of the number are unreadable (${reasonOf(error)}). Check the number in Twilio, then delete the file missed-call-number.json in the phone's run folder.`;
}

function writeNumberCopy(copy: NumberCopy): void {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  atomicWriteJsonSync(numberFilePath(), copy, undefined, undefined, true);
}

function removeNumberCopy(): void {
  rmSync(numberFilePath(), { force: true });
}

/** True while a copy of the number is kept: the missed call is on, or a run left it half done. */
export function missedCallPending(): boolean {
  return existsSync(numberFilePath());
}

function numberFilePath(): string {
  return join(phonePaths().runDir, 'missed-call-number.json');
}

function countFilePath(): string {
  return join(phonePaths().runDir, 'missed-call-count.json');
}

/** The probe of the public address: a signed request must get 200, and the same request with another token must get 403. */
export function probeAddress(
  authToken: string,
  fetchFn: typeof fetch = fetch,
): (publicBaseUrl: string, to: string) => Promise<void> {
  return async (publicBaseUrl, to) => {
    const url = publicBaseUrl + MISSED_CALL_PATH;
    const params = { From: PROBE_FROM, To: to };
    const send = (token: string) =>
      fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Twilio-Signature': twilioSignature(token, url, params),
        },
        body: new URLSearchParams(params),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    const good = await send(authToken);
    await good.text();
    const bad = await send(`${authToken}-not-the-token`);
    await bad.text();
    if (good.status !== 200) throw new Error(`the address answered HTTP ${good.status} to a good signature`);
    if (bad.status !== 403) throw new Error(`the address answered HTTP ${bad.status} to a bad signature`);
  };
}

/** A Twilio request that Twilio refused with a 4xx status. Twilio applied nothing. */
export class TwilioRejectedError extends Error {}

/** The Twilio REST calls of the number, with the account's Basic authorization. The error names no token. */
export function twilioNumbers(accountSid: string, authToken: string, fetchFn: typeof fetch = fetch): TwilioNumbers {
  const account = `${TWILIO_API}/2010-04-01/Accounts/${encodeURIComponent(accountSid)}`;
  const authorization = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;
  const call = async (url: string, method: 'GET' | 'POST', body?: URLSearchParams): Promise<Response> => {
    const response = await fetchFn(url, {
      method,
      headers: body === undefined ? { Authorization: authorization } : { Authorization: authorization, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      const message = `twilio request failed with HTTP ${response.status}`;
      // A 5xx answer does not say whether the change applied, so it is not a refusal.
      if (response.status >= 400 && response.status < 500) throw new TwilioRejectedError(message);
      throw new Error(message);
    }
    return response;
  };
  return {
    async find(number) {
      const response = await call(`${account}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(number)}`, 'GET');
      const data: unknown = await response.json();
      const list = isRecord(data) && Array.isArray(data.incoming_phone_numbers) ? (data.incoming_phone_numbers as unknown[]) : [];
      const found = list[0];
      if (!isRecord(found) || typeof found.sid !== 'string') throw new Error('the number is not in this Twilio account');
      return {
        sid: found.sid,
        voiceUrl: textOf(found.voice_url),
        voiceMethod: textOf(found.voice_method) || 'POST',
        trunkSid: textOf(found.trunk_sid),
        appManaged: textOf(found.voice_application_sid) !== '',
      };
    },
    async update(sid, voice) {
      await call(
        `${account}/IncomingPhoneNumbers/${encodeURIComponent(sid)}.json`,
        'POST',
        new URLSearchParams({ VoiceUrl: voice.url, VoiceMethod: voice.method }),
      );
    },
  };
}

/** The accepted callbacks in the counter file. A missing file has none; any other unreadable or malformed file throws. */
function readAccepted(file: string): Accepted[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || !Array.isArray(parsed.accepted) || !(parsed.accepted as unknown[]).every(isAccepted)) {
    throw new Error('the file is not a counter of accepted callbacks');
  }
  return parsed.accepted as Accepted[];
}

function isAccepted(value: unknown): value is Accepted {
  return isRecord(value) && typeof value.at === 'number' && Number.isFinite(value.at) && typeof value.callSid === 'string';
}

function writeAccepted(file: string, accepted: readonly Accepted[]): void {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  atomicWriteJsonSync(file, { accepted }, undefined, undefined, true);
}

export interface MissedCallReceiverOptions {
  ownerNumber: string;
  twilioNumber: string;
  publicBaseUrl: string;
  authToken: string;
  /** Places the callback to the owner. Its refusal is logged by its reason only. */
  place: () => Promise<CallResult>;
  /** The counter file of the accepted callbacks. It survives a restart, so the limit does too. */
  countFile: string;
  now?: () => number;
  delayMs?: number;
}

export interface MissedCallReceiver {
  /** Answers one request of the Twilio webhook: 403 for a bad signature, otherwise the busy reject. */
  answer(request: IngressRequest, params: Readonly<Record<string, string>>): IngressResult;
  /** No callback starts after this, and a waiting one is cancelled. A callback being placed runs to its end. */
  close(): void;
}

/** The receiver's logic, without the port: the signature, the owner's number, the delay, the limits and the placement. */
export function createMissedCallReceiver(options: MissedCallReceiverOptions): MissedCallReceiver {
  const now = options.now ?? Date.now;
  const delayMs = options.delayMs ?? MISSED_CALL_DELAY_MS;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let pending = false;
  let closed = false;

  const redact = (text: string): string => text.split(options.ownerNumber).join('[owner number]');

  const callBack = async (): Promise<void> => {
    try {
      const result = await options.place();
      if (!result.ok) console.error(`[omc-phone] missed call not placed: ${result.reason}`);
    } catch (error) {
      console.error(`[omc-phone] missed call not placed: ${redact(reasonOf(error))}`);
    } finally {
      pending = false;
    }
  };

  return {
    answer(request, params) {
      const signature = request.headers['x-twilio-signature'];
      const header = Array.isArray(signature) ? signature[0] : signature;
      if (!verifyTwilioSignature(options.authToken, options.publicBaseUrl + request.target, params, header)) return { status: 403 };
      if (closed || params.From !== options.ownerNumber || params.To !== options.twilioNumber || pending) return busy();

      const at = now();
      const callSid = params.CallSid ?? '';
      let accepted: Accepted[];
      try {
        accepted = readAccepted(options.countFile);
      } catch (error) {
        console.error(`[omc-phone] missed call refused: the counter file cannot be read: ${redact(reasonOf(error))}`);
        return busy();
      }
      if (callSid !== '' && accepted.some((entry) => entry.callSid === callSid)) return busy();
      if (accepted.filter((entry) => at - entry.at < HOUR_MS).length >= MISSED_CALL_HOUR_LIMIT) {
        console.error(`[omc-phone] missed call refused: the limit of ${MISSED_CALL_HOUR_LIMIT} an hour is reached`);
        return busy();
      }
      try {
        writeAccepted(options.countFile, [...accepted, { at, callSid }].slice(-SEEN_LIMIT));
      } catch (error) {
        console.error(`[omc-phone] missed call refused: the counter file cannot be written: ${redact(reasonOf(error))}`);
        return busy();
      }
      pending = true;
      const timer = setTimeout(() => {
        timers.delete(timer);
        void callBack();
      }, delayMs);
      timers.add(timer);
      return busy();
    },
    close() {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}

function busy(): IngressResult {
  return { status: 200, body: BUSY, contentType: 'text/xml' };
}

/** Starts the receiver on the port of calls.json's phone object, on 127.0.0.1. Run by `omc voice serve` with OMC_PHONE=1. */
export async function startMissedCallReceiver(options: {
  config: PhoneConfig;
  authToken: string;
  place: () => Promise<CallResult>;
  now?: () => number;
  delayMs?: number;
}): Promise<MissedCallServer> {
  const { config } = options;
  if (config.publicBaseUrl === undefined) throw new Error('phone.publicBaseUrl is not set: run omc phone missed-call on');
  if (config.ownerNumber === '' || config.from === '') throw new Error('phone.ownerNumber and phone.from must be set');
  const receiver = createMissedCallReceiver({
    ownerNumber: config.ownerNumber,
    twilioNumber: config.from,
    publicBaseUrl: config.publicBaseUrl,
    authToken: options.authToken,
    place: options.place,
    countFile: countFilePath(),
    now: options.now,
    delayMs: options.delayMs,
  });
  const server = await startIngress({
    port: config.missedCallPort,
    routes: [
      {
        method: 'POST',
        path: MISSED_CALL_PATH,
        auth: 'signature',
        body: 'form',
        handle: async (body, request) => receiver.answer(request, body as Record<string, string>),
      },
    ],
  });
  return {
    port: server.port,
    close: async () => {
      receiver.close();
      await server.close();
    },
  };
}

interface PidRecord {
  pid: number;
  /** Start identity of the receiver when it was recorded; null when the platform could not read it. */
  start: string | null;
}

function pidFilePath(): string {
  return join(phonePaths().runDir, 'missed-call.pid');
}

function logFilePath(): string {
  return join(phonePaths().runDir, 'missed-call.log');
}

function readPidRecord(): PidRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(pidFilePath(), 'utf8'));
  } catch {
    return null;
  }
  if (!isRecord(value) || !Number.isInteger(value.pid) || (value.pid as number) <= 0) return null;
  if (value.start !== null && typeof value.start !== 'string') return null;
  return { pid: value.pid as number, start: value.start as string | null };
}

/** The pid record of a live receiver, or null. A start identity that differs now means the pid was reused. */
function runningRecord(): PidRecord | null {
  const record = readPidRecord();
  if (record === null || !isProcessAlive(record.pid)) return null;
  if (record.start !== null) {
    const now = getProcessStartIdentitySync(record.pid);
    // An identity that cannot be read now proves nothing: only a readable, different one does.
    if (now !== null && now !== record.start) return null;
  }
  return record;
}

function recordPid(pid: number): void {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  atomicWriteJsonSync(pidFilePath(), { pid, start: getProcessStartIdentitySync(pid) }, undefined, undefined, true);
}

/** True when the log names the port the receiver listens on; the log is truncated at each start. */
function listening(): boolean {
  try {
    return readFileSync(logFilePath(), 'utf8').includes(LISTENING);
  } catch {
    return false;
  }
}

/** Resolves true once the receiver logs its port, false when the process exits first or the wait runs out. */
async function awaitListening(child: ChildProcess): Promise<boolean> {
  let exited = false;
  const onEnd = (): void => {
    exited = true;
  };
  child.once('exit', onEnd);
  child.once('error', onEnd);
  const deadline = Date.now() + READY_WAIT_MS;
  try {
    for (;;) {
      if (exited) return false;
      if (listening()) return true;
      if (Date.now() >= deadline) return false;
      await sleep(READY_POLL_MS);
    }
  } finally {
    child.off('exit', onEnd);
    child.off('error', onEnd);
  }
}

/**
 * The receiver as a detached `omc voice serve` process of its own, with OMC_PHONE=1 and its output in run/missed-call.log.
 * The token, when given, goes in the receiver's environment. A start waits until the log names the port; a stop sends SIGTERM
 * and waits until the process is gone. Starts and stops run one at a time under the receiver lock.
 */
export function detachedReceiver(authToken = ''): MissedCallReceiverProcess {
  return {
    running: () => runningRecord() !== null,
    start: () => underReceiverLock(() => startReceiver(authToken)),
    stop: () => underReceiverLock(stopReceiver),
  };
}

/** Runs one start or stop under the receiver lock, so the second of two sees the receiver the first one made. */
async function underReceiverLock(change: () => Promise<void>): Promise<void> {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  const handle = await acquireFileLock(join(phonePaths().runDir, 'missed-call-receiver.lock'), {
    timeoutMs: RECEIVER_LOCK_WAIT_MS,
  });
  if (handle === null) throw new Error('The missed-call receiver is being changed by another command.');
  try {
    await change();
  } finally {
    releaseFileLock(handle);
  }
}

async function startReceiver(authToken: string): Promise<void> {
  if (runningRecord() !== null) return;
  const program = process.argv[1];
  if (program === undefined || program === '') {
    throw new Error('the receiver cannot start: the program path is missing from the process arguments.');
  }
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  const log = openSync(logFilePath(), 'w', 0o600);
  const env: NodeJS.ProcessEnv = { ...process.env, OMC_PHONE: '1' };
  // The switch of the voice_call tools must not pick the receiver: this process serves the phone's missed call only.
  delete env.OMC_VOICE_CALL;
  // The token travels in the environment only: the receiver reads it from there, and it is never in the arguments.
  if (authToken !== '') env[TWILIO_TOKEN_NAME] = authToken;
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [program, 'voice', 'serve'], {
      detached: true,
      stdio: ['ignore', log, log],
      env,
      windowsHide: true,
    });
  } finally {
    closeSync(log);
  }
  // A failed child is reported through the wait below; the error event must not crash the command.
  child.on('error', () => {});
  const pid = child.pid;
  if (pid === undefined) throw new Error(`The missed-call receiver did not start; its log is ${logFilePath()}.`);
  // Recorded at once, so a stop finds the receiver even while the start waits.
  recordPid(pid);
  if (!(await awaitListening(child))) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // The receiver already exited.
    }
    rmSync(pidFilePath(), { force: true });
    throw new Error(`The missed-call receiver did not start; its log is ${logFilePath()}.`);
  }
  child.unref();
}

async function stopReceiver(): Promise<void> {
  const record = runningRecord();
  if (record === null) {
    rmSync(pidFilePath(), { force: true });
    return;
  }
  try {
    process.kill(record.pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  const deadline = Date.now() + STOP_WAIT_MS;
  while (runningRecord() !== null) {
    if (Date.now() >= deadline) throw new Error('The missed-call receiver did not stop.');
    await sleep(STOP_POLL_MS);
  }
  rmSync(pidFilePath(), { force: true });
}

/** The production dependencies: the account's Twilio REST calls, the detached receiver with the token, and the signed probe. */
export function missedCallDeps(config: PhoneConfig, authToken: string): MissedCallDeps {
  return {
    twilio: twilioNumbers(config.accountId, authToken),
    receiver: detachedReceiver(authToken),
    probe: probeAddress(authToken),
  };
}

/**
 * The Twilio Auth Token the receiver starts with, from the sources voice serve reads: the environment, the secrets helper,
 * then secrets.env. Empty when none of them has it. The value is never printed.
 */
export function missedCallAuthToken(): string {
  const fromEnvironment = (secretsEnvironment(NO_HOOK_BUDGET_MS)[TWILIO_TOKEN_NAME] ?? '').trim();
  if (fromEnvironment !== '') return fromEnvironment;
  return (readSecrets()[TWILIO_TOKEN_NAME] ?? '').trim();
}

function reasonFilePath(): string {
  return join(phonePaths().runDir, 'missed-call-reason');
}

/** Why the receiver does not run while the missed call is on, as the last check found it; null when it runs or is off. */
export function missedCallReason(): string | null {
  try {
    const text = readFileSync(reasonFilePath(), 'utf8').trim();
    return text === '' ? null : text;
  } catch {
    return null;
  }
}

/** Writes the reason, or removes it when null. A reason that cannot be written is logged, never thrown. */
function writeReason(reason: string | null): void {
  try {
    if (reason === null) {
      rmSync(reasonFilePath(), { force: true });
      return;
    }
    mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(reasonFilePath(), `${reason}\n`);
  } catch (error) {
    console.error(`[omc-phone] the missed-call reason cannot be written: ${reasonOf(error)}`);
  }
}

/** What one check of the receiver reads and starts: the settings, the token, and the receiver the token starts. */
export interface MissedCallKeeperDeps {
  readConfig: () => PhoneConfig;
  /** The Twilio Auth Token the receiver starts with; empty when no source has it. */
  authToken: () => string;
  /** The receiver the token starts. Whether it runs needs no token, so a check asks with an empty one. */
  receiver: (authToken: string) => MissedCallReceiverProcess;
}

/**
 * One check of the receiver, run by the voice supervisor. While the missed call is on, a receiver that does not run is started
 * with the token; a receiver that runs is left alone, so a check never starts a second one. Why it does not run is written for
 * status. Never throws.
 */
export async function keepMissedCallReceiver(deps: MissedCallKeeperDeps): Promise<void> {
  try {
    const config = deps.readConfig();
    if (!config.missedCall) return writeReason(null);
    if (config.publicBaseUrl === undefined) return writeReason(HINT_NO_ADDRESS);
    // A running receiver is left alone before the token is read: the token is read only when a receiver has to start.
    if (deps.receiver('').running()) return writeReason(null);
    const authToken = deps.authToken();
    if (authToken === '') return writeReason(NO_TOKEN_REASON);
    await deps.receiver(authToken).start();
    writeReason(null);
  } catch (error) {
    writeReason(`The missed-call receiver did not start: ${reasonOf(error)}`);
  }
}

/** Runs keepMissedCallReceiver every MISSED_CALL_CHECK_MS until `done` aborts. */
export async function runMissedCallKeeper(
  deps: MissedCallKeeperDeps,
  done: AbortSignal,
  intervalMs: number = MISSED_CALL_CHECK_MS,
): Promise<void> {
  while (!done.aborted) {
    await keepMissedCallReceiver(deps);
    await sleep(intervalMs, undefined, { signal: done }).catch(() => undefined);
  }
}
