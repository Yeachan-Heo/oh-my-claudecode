/**
 * The missed-call receiver of the phone. A call from the owner's number to the Twilio number gets a busy reject, and the
 * owner is called back by the phone's own session MISSED_CALL_DELAY_MS later. Every other call, a hidden number included,
 * gets the busy reject and nothing else.
 *
 * `enableMissedCall` refuses while incomingCall is on. Otherwise it checks the number, starts the receiver, checks the public
 * address with a good and a bad signature, copies the number's voice settings, and only then points the number at the
 * receiver. A number that a Twilio application answers is refused. `disableMissedCall` puts the copy back and stops the
 * receiver. Twilio and the receiver process are injected, so the tests run without either.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startIngress, type IngressRequest, type IngressResult } from '../ingress/http.js';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { getProcessStartIdentitySync, isProcessAlive } from '../platform/index.js';
import { twilioSignature, verifyTwilioSignature } from '../voice/calls/twilio.js';
import type { CallResult } from './call.js';
import { publicAddressOf, readPhoneConfig, writePhoneConfig, type PhoneConfig } from './config.js';
import { phonePaths } from './paths.js';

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

const HINT_ALREADY_ON = 'The missed call is already on. Run omc phone missed-call off first.';
const HINT_NOT_SET = 'The missed call needs the Twilio account, the number and the owner number. Run omc phone setup first.';
const HINT_ADDRESS = 'The public address must be https://, or http:// on 127.0.0.1 or localhost, with no query or fragment.';
const HINT_APP = 'A Twilio application answers this number, so the missed call cannot take it. Remove the application first.';
const HINT_INCOMING = 'The incoming calls are on, and they cannot be on with the missed call. Set phone.incomingCall to false in calls.json, then run omc phone missed-call on again.';

/** The voice settings of the number as Twilio holds them. */
export interface NumberSettings {
  sid: string;
  voiceUrl: string;
  voiceMethod: string;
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
  if (before.missedCall) return refuse('already_on', HINT_ALREADY_ON);
  if (before.accountId === '' || before.from === '' || before.ownerNumber === '') return refuse('not_set', HINT_NOT_SET);
  const address = publicAddressOf(publicBaseUrl);
  if (address === null) return refuse('address', HINT_ADDRESS);
  let number: NumberSettings;
  try {
    number = await deps.twilio.find(before.from);
  } catch (error) {
    return refuse('number', `The Twilio number could not be read: ${reasonOf(error)}`);
  }
  if (number.appManaged) return refuse('app_managed', HINT_APP);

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
    await deps.twilio.update(number.sid, { url: address + MISSED_CALL_PATH, method: 'POST' });
  } catch (error) {
    removeNumberCopy();
    return fail('twilio', `The Twilio number was not changed: ${reasonOf(error)}`);
  }
  return { ok: true, hint: '' };
}

/** Turns the missed call off: the number gets its saved settings back, then the receiver stops. */
export async function disableMissedCall(deps: Pick<MissedCallDeps, 'twilio' | 'receiver'>): Promise<MissedCallOutcome> {
  const copy = readNumberCopy();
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

/** The voice settings the number had, and the sid they belong to. Null when no copy is kept. */
function readNumberCopy(): NumberCopy | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(numberFilePath(), 'utf8'));
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.sid !== 'string' || typeof value.voiceUrl !== 'string' || typeof value.voiceMethod !== 'string') {
    return null;
  }
  return { sid: value.sid, voiceUrl: value.voiceUrl, voiceMethod: value.voiceMethod };
}

function writeNumberCopy(copy: NumberCopy): void {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  atomicWriteJsonSync(numberFilePath(), copy, undefined, undefined, true);
}

function removeNumberCopy(): void {
  rmSync(numberFilePath(), { force: true });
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

/** The Twilio REST calls of the number, with the account's Basic authorization. The error names no token. */
export function twilioNumbers(accountSid: string, authToken: string, fetchFn: typeof fetch = fetch): TwilioNumbers {
  const account = `${TWILIO_API}/2010-04-01/Accounts/${encodeURIComponent(accountSid)}`;
  const authorization = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;
  const call = async (url: string, method: 'GET' | 'POST', body?: URLSearchParams): Promise<unknown> => {
    const response = await fetchFn(url, {
      method,
      headers: body === undefined ? { Authorization: authorization } : { Authorization: authorization, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`twilio request failed with HTTP ${response.status}`);
    return response.json();
  };
  return {
    async find(number) {
      const data = await call(`${account}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(number)}`, 'GET');
      const list = isRecord(data) && Array.isArray(data.incoming_phone_numbers) ? (data.incoming_phone_numbers as unknown[]) : [];
      const found = list[0];
      if (!isRecord(found) || typeof found.sid !== 'string') throw new Error('the number is not in this Twilio account');
      return {
        sid: found.sid,
        voiceUrl: textOf(found.voice_url),
        voiceMethod: textOf(found.voice_method) || 'POST',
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
 * A start waits until the log names the port; a stop sends SIGTERM and waits until the process is gone.
 */
export function detachedReceiver(): MissedCallReceiverProcess {
  return {
    running: () => runningRecord() !== null,
    async start() {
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
    },
    async stop() {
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
    },
  };
}

/** The production dependencies: the account's Twilio REST calls, the detached receiver and the signed probe. */
export function missedCallDeps(config: PhoneConfig, authToken: string): MissedCallDeps {
  return {
    twilio: twilioNumbers(config.accountId, authToken),
    receiver: detachedReceiver(),
    probe: probeAddress(authToken),
  };
}
