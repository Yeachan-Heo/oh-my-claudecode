/**
 * Twilio classic voice: the REST calls that place and steer a call, the X-Twilio-Signature check of the webhooks, the TwiML
 * that answers them, and the webhook handler. Speech recognition and speech synthesis run on the Twilio side: a Gather
 * with input speech returns what the callee said, and a Say speaks the agent's line. A fast call is answered with a
 * ConversationRelay instead, and a stream call with a live media stream; the end of either comes back to the same address
 * with event=relay. Signature rule: HMAC-SHA1
 * over the public URL followed by each POST parameter name and value, sorted by name, base64 encoded.
 * Reference: https://www.twilio.com/docs/usage/webhooks/webhooks-security
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IngressRequest, IngressResult } from '../../ingress/http.js';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { isLiveMode, type CallMode, type CallPolicy } from './config.js';
import { WEBHOOK_WAIT_MS, reason, type CallManager, type CallProvider, type CallRecord, type CallTarget } from './core.js';

const REQUEST_TIMEOUT_MS = 15_000;
/** Gathers in a row with no speech before the call ends. */
const MAX_SILENT_ROUNDS = 3;
/** Seconds the call is held by a pause while its turn runs. A redirect then asks this address again. */
const POLL_PAUSE_SECONDS = 1;
/** The CallStatus values of a call that has ended. */
const ENDED_STATUSES = ['completed', 'busy', 'failed', 'no-answer', 'canceled'];
/** The path prefix of the relay WebSocket of a fast call. The call's stream secret follows it. */
export const RELAY_PATH_PREFIX = '/voice/relay/';
/** The path prefix of the media stream WebSocket of a stream call. The call's stream secret follows it. */
export const STREAM_PATH_PREFIX = '/voice/stream/';
/** The longest reason a live call keeps, in characters. */
const REASON_MAX = 120;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/** How many webhook responses are kept per manager for redelivered requests. */
const KEPT_RESPONSES = 64;

/** The response of each webhook delivery, from its start: a redelivery gets the same one, during the turn and after it. */
const deliveries = new WeakMap<CallManager, Map<string, Promise<IngressResult>>>();

/** An address of the call for one request: Twilio posts the end of one Gather, or one Redirect, to it. */
function deliveryUrl(publicBaseUrl: string, callId: string): string {
  return `${publicBaseUrl}${twilioAnswerPath(callId)}&delivery=${randomUUID()}`;
}

/** Answers a delivery once: `respond` runs for the first request with this key, and every other one gets its response. */
function answerOnce(manager: CallManager, key: string, respond: () => Promise<IngressResult>): Promise<IngressResult> {
  let kept = deliveries.get(manager);
  if (kept === undefined) deliveries.set(manager, (kept = new Map()));
  const responses = kept;
  const known = responses.get(key);
  if (known !== undefined) return known;
  const response = respond();
  responses.set(key, response);
  // A request that threw has no response to repeat.
  response.catch(() => responses.delete(key));
  if (responses.size > KEPT_RESPONSES) responses.delete(responses.keys().next().value as string);
  return response;
}

export function twilioSignature(authToken: string, url: string, params: Readonly<Record<string, string>>): string {
  let data = url;
  for (const key of Object.keys(params).sort()) data += key + params[key];
  return createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

export function verifyTwilioSignature(
  authToken: string,
  url: string,
  params: Readonly<Record<string, string>>,
  header: string | undefined,
): boolean {
  if (header === undefined || header === '') return false;
  const expected = Buffer.from(twilioSignature(authToken, url, params));
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Speaks `spoken` (when not empty) in `language` and `voice`, then listens for the callee's answer, which comes back to `actionUrl`. */
export function gatherTwiml(actionUrl: string, language: string, voice: string | undefined, spoken: string): string {
  const voiceAttribute = voice === undefined ? '' : ` voice="${xmlEscape(voice)}"`;
  const say = spoken === '' ? '' : `<Say language="${xmlEscape(language)}"${voiceAttribute}>${xmlEscape(spoken)}</Say>`;
  // actionOnEmptyResult makes Twilio call the action when the callee says nothing; without it the silence ends the call.
  return twiml(
    `<Gather input="speech" language="${xmlEscape(language)}" action="${xmlEscape(actionUrl)}" method="POST" speechTimeout="auto" actionOnEmptyResult="true">${say}</Gather>`,
  );
}

export function hangupTwiml(): string {
  return twiml('<Hangup/>');
}

/** Connects the call to the realtime media WebSocket. */
export function streamTwiml(mediaUrl: string): string {
  return twiml(`<Connect><Stream url="${xmlEscape(mediaUrl)}"/></Connect>`);
}

function twiml(inner: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`;
}

/** The address Twilio calls for the TwiML of a call. The public base has no trailing slash. */
export function twilioAnswerPath(callId: string): string {
  return `/voice/twilio?callId=${encodeURIComponent(callId)}`;
}

/** The address Twilio reports the status of a call to: the signed answer address, marked as a status report. */
export function twilioStatusPath(callId: string): string {
  return `${twilioAnswerPath(callId)}&event=status`;
}

export function mediaPath(streamSecret: string): string {
  return `/voice/media/${streamSecret}`;
}

/** The WebSocket address of the media stream: the public base with the wss scheme and the media path. */
export function mediaUrl(publicBaseUrl: string, streamSecret: string): string {
  return publicBaseUrl.replace(/^http/, 'ws') + mediaPath(streamSecret);
}

/** The WebSocket address of the relay of a fast call: the public base with the wss scheme and the relay path. */
export function relayUrl(publicBaseUrl: string, streamSecret: string): string {
  return publicBaseUrl.replace(/^http/, 'ws') + RELAY_PATH_PREFIX + streamSecret;
}

/** The WebSocket address of the live stream of a stream call: the public base with the wss scheme and the stream path. */
export function streamUrl(publicBaseUrl: string, streamSecret: string): string {
  return publicBaseUrl.replace(/^http/, 'ws') + STREAM_PATH_PREFIX + streamSecret;
}

/** The TwiML that connects a stream call to the live stream at `url`. When the stream ends, Twilio calls `actionUrl`. */
export function liveStreamTwiml(url: string, actionUrl: string): string {
  return twiml(`<Connect action="${xmlEscape(actionUrl)}"><Stream url="${xmlEscape(url)}"/></Connect>`);
}

/** The address Twilio sends the end of a relay session to: the answer address, marked as a relay report. */
export function twilioRelayActionPath(callId: string): string {
  return `${twilioAnswerPath(callId)}&event=relay`;
}

/**
 * The TwiML that hands a fast call to the ConversationRelay at `url`. When the relay session ends, Twilio calls `actionUrl`.
 * The transcription provider is named only when the calls file sets one.
 */
export function relayTwiml(url: string, actionUrl: string, settings: { language: string; transcriptionProvider?: string }): string {
  const transcription =
    settings.transcriptionProvider === undefined ? '' : ` transcriptionProvider="${xmlEscape(settings.transcriptionProvider)}"`;
  return twiml(
    `<Connect action="${xmlEscape(actionUrl)}"><ConversationRelay url="${xmlEscape(url)}" language="${xmlEscape(settings.language)}" turnDetection="true" turnMinSilence="500" interruptible="any" reportInputDuringAgentSpeech="none" events="speaker-events"${transcription}/></Connect>`,
  );
}

export interface TwilioSettings {
  accountSid: string;
  authToken: string;
  from: string;
  publicBaseUrl: string;
  language: string;
  /** The Say voice, such as Polly.Ewa. Sent with the language; without it Twilio uses the account's default voice. */
  voice?: string;
  /** The REST host. The tests point it at a local server. */
  apiBase?: string;
  fetchFn?: typeof fetch;
}

export class TwilioProvider implements CallProvider {
  readonly name = 'twilio';
  private readonly apiBase: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly settings: TwilioSettings) {
    this.apiBase = settings.apiBase ?? 'https://api.twilio.com';
    this.fetchFn = settings.fetchFn ?? fetch;
  }

  async initiate(request: {
    callId: string;
    to: string;
    from?: string;
    /** Longest the call may last, in seconds. Sent to Twilio only when given. */
    timeLimitSeconds?: number;
  }): Promise<{ providerCallId: string }> {
    const answer = this.settings.publicBaseUrl + twilioAnswerPath(request.callId);
    // The end of the call, including a hangup by the callee, comes back to the signed status address.
    const body = await this.post('/Calls.json', {
      To: request.to,
      From: request.from ?? this.settings.from,
      Url: answer,
      Method: 'POST',
      StatusCallback: this.settings.publicBaseUrl + twilioStatusPath(request.callId),
      StatusCallbackMethod: 'POST',
      ...(request.timeLimitSeconds === undefined ? {} : { TimeLimit: String(request.timeLimitSeconds) }),
    });
    const sid = body.sid;
    if (typeof sid !== 'string') throw new Error('twilio returned no call sid');
    return { providerCallId: sid };
  }

  async hangup(target: CallTarget): Promise<void> {
    await this.post(`/Calls/${encodeURIComponent(target.providerCallId)}.json`, { Status: 'completed' });
  }

  async say(target: CallTarget, text: string): Promise<void> {
    const action = deliveryUrl(this.settings.publicBaseUrl, target.callId);
    await this.post(`/Calls/${encodeURIComponent(target.providerCallId)}.json`, {
      Twiml: gatherTwiml(action, this.settings.language, this.settings.voice, text),
    });
  }

  private async post(path: string, form: Record<string, string>): Promise<Record<string, unknown>> {
    const account = encodeURIComponent(this.settings.accountSid);
    const credentials = Buffer.from(`${this.settings.accountSid}:${this.settings.authToken}`).toString('base64');
    const response = await this.fetchFn(`${this.apiBase}/2010-04-01/Accounts/${account}${path}`, {
      method: 'POST',
      headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`twilio request failed with HTTP ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  }
}

export interface TwilioWebhookDeps {
  manager: CallManager;
  authToken: string;
  publicBaseUrl: string;
  language: string;
  voice?: string;
  /** How long the webhook waits for its turn before it answers with a pause. Defaults to WEBHOOK_WAIT_MS. */
  waitMs?: number;
  /** The Twilio transcription provider of a fast call. Unset: the provider's default. */
  transcriptionProvider?: string;
  /** Answers the calls that come to the Twilio number without a call id, from the owner's number. Unset: those calls get 404. */
  ownerCallback?: OwnerCallback;
}

/**
 * The answer and gather webhook of a call. A bad signature is refused with 403 before anything is read from the call.
 * The first request answers the call and the agent opens it. A gather with speech is one turn. A gather with no speech
 * keeps listening without a new turn. A turn runs in the background: while it runs past the webhook wait, the call is held
 * with a pause and a redirect back to this address, and a redelivered webhook gets the response of the first one and
 * starts no second turn. The status of an ended call ends the record without a turn, on this address too. A turn that fails ends the call with failed:turn.
 * A fast call is answered with the relay TwiML, and a stream call with the live stream TwiML, unless its session cannot go
 * on: then it continues as classic. The end of the session (event=relay) continues a live call as classic, and a call that
 * is classic already is only listened to.
 */
export async function handleTwilioWebhook(
  deps: TwilioWebhookDeps,
  request: IngressRequest,
  params: Readonly<Record<string, string>>,
): Promise<IngressResult> {
  const url = new URL(request.target, 'http://127.0.0.1');
  const callId = url.searchParams.get('callId');
  const signature = headerValue(request.headers['x-twilio-signature']);
  if (callId === null || callId === '') {
    // No call id: an inbound call to the Twilio number. It is answered only when the owner's callback is on.
    if (deps.ownerCallback === undefined) return { status: 404 };
    if (!verifyTwilioSignature(deps.authToken, deps.publicBaseUrl + request.target, params, signature)) return { status: 403 };
    return deps.ownerCallback.answer(params);
  }
  if (!verifyTwilioSignature(deps.authToken, deps.publicBaseUrl + request.target, params, signature)) {
    return { status: 403 };
  }
  if (url.searchParams.get('event') === 'status' || ENDED_STATUSES.includes(params.CallStatus ?? '')) {
    return statusReport(deps.manager, callId, params);
  }
  let record: CallRecord;
  try {
    record = deps.manager.get(callId);
  } catch {
    return { status: 404 };
  }
  if (record.provider !== 'twilio') return { status: 404 };
  if (record.state === 'completed' || record.state === 'failed') return xml(hangupTwiml());
  if (record.mode === 'realtime') {
    // A realtime call with policy none would have the live session speak for the agent: it is refused before the stream opens.
    if (record.policy === 'none') {
      deps.manager.setState(callId, 'failed', { failure: 'provider: realtime call with policy none' });
      return xml(hangupTwiml());
    }
    deps.manager.setState(callId, 'answered', { providerCallId: params.CallSid });
    return xml(streamTwiml(mediaUrl(deps.publicBaseUrl, record.streamSecret)));
  }
  const firstHit = record.state === 'initiated' || record.state === 'ringing';
  if (isLiveMode(record.mode)) {
    // A stream call with policy none would have the live session speak for the agent: it is refused like a realtime one.
    if (record.mode === 'stream' && record.policy === 'none') {
      deps.manager.setState(callId, 'failed', { failure: 'provider: stream call with policy none', hungUp: true });
      return xml(hangupTwiml());
    }
    if (url.searchParams.get('event') === 'relay') {
      // The live session ended while the call goes on: the call continues as classic. A repeated report finds it classic.
      if (firstHit) deps.manager.setState(callId, 'answered', { providerCallId: params.CallSid });
      deps.manager.fallBackToClassic(callId, liveReason(deps.manager.liveFailure(callId), params));
    } else {
      // The answer binds the call. A session that cannot go on hands the call to classic; otherwise the call connects to its live media.
      deps.manager.setState(callId, 'answered', { providerCallId: params.CallSid });
      const failure = deps.manager.liveFailure(callId);
      if (failure === undefined) {
        const actionUrl = deps.publicBaseUrl + twilioRelayActionPath(callId);
        if (record.mode === 'stream') {
          return xml(liveStreamTwiml(streamUrl(deps.publicBaseUrl, record.streamSecret), actionUrl));
        }
        return xml(
          relayTwiml(relayUrl(deps.publicBaseUrl, record.streamSecret), actionUrl, {
            language: deps.language,
            transcriptionProvider: deps.transcriptionProvider,
          }),
        );
      }
      deps.manager.fallBackToClassic(callId, liveReason(failure, params));
    }
  }
  // The address names the delivery. Only the opening request has an address without one, and its parameters tell it apart.
  const sent = Object.keys(params).sort().map((name) => [name, params[name]]);
  return answerOnce(deps.manager, JSON.stringify([request.target, sent]), () =>
    answerTurn(deps, callId, params, firstHit, url.searchParams.get('event') === 'relay'),
  );
}

/** The TwiML for one delivery to a call that is not over: the agent's line, silence, or a hold while the turn runs. */
async function answerTurn(
  deps: TwilioWebhookDeps,
  callId: string,
  params: Readonly<Record<string, string>>,
  firstHit: boolean,
  relayEnd: boolean,
): Promise<IngressResult> {
  const waitMs = deps.waitMs ?? WEBHOOK_WAIT_MS;
  const speech = (params.SpeechResult ?? '').trim();
  let turn = await deps.manager.takeTurn(callId, waitMs);
  if (turn.state === 'none') {
    // No turn in flight. A gather with no speech after the call began is a silent round and starts no turn.
    if (speech === '' && !firstHit) {
      // The gather that answers a relay end is not a silent round: the callee was never asked on this delivery.
      if (!relayEnd && deps.manager.silence(callId, false) > MAX_SILENT_ROUNDS) {
        deps.manager.setState(callId, 'completed');
        return xml(hangupTwiml());
      }
      return xml(gatherTwiml(deliveryUrl(deps.publicBaseUrl, callId), deps.language, deps.voice, ''));
    }
    // The webhook can overtake the reply that places the call, and that reply can be lost; the signed CallSid names the call.
    if (firstHit) deps.manager.setState(callId, 'answered', { providerCallId: params.CallSid });
    deps.manager.silence(callId, true);
    void deps.manager.startTurn(callId, speech === '' ? null : speech);
    turn = await deps.manager.takeTurn(callId, waitMs);
  }
  if (turn.state === 'failed') {
    deps.manager.setState(callId, 'failed', { failure: `turn: ${turn.error}`, hungUp: true });
    return xml(hangupTwiml());
  }
  if (turn.state === 'running') {
    // The turn runs past the webhook wait: the call is held, and this address is asked again.
    return xml(twiml(`<Pause length="${POLL_PAUSE_SECONDS}"/><Redirect method="POST">${xmlEscape(deliveryUrl(deps.publicBaseUrl, callId))}</Redirect>`));
  }
  // A ready turn is spoken once: it was taken above. A turn taken by another webhook leaves the gather silent.
  return xml(gatherTwiml(deliveryUrl(deps.publicBaseUrl, callId), deps.language, deps.voice, turn.state === 'ready' ? turn.spoken : ''));
}

/** Twilio reports how a call ended. A final status ends the call here; a repeated report finds the call final and changes nothing. */
function statusReport(manager: CallManager, callId: string, params: Readonly<Record<string, string>>): IngressResult {
  let record: CallRecord;
  try {
    record = manager.get(callId);
  } catch {
    return { status: 404 };
  }
  if (record.provider !== 'twilio') return { status: 404 };
  const status = params.CallStatus ?? '';
  const ended = { providerCallId: params.CallSid, hungUp: true };
  if (ENDED_STATUSES.includes(status) && params.SessionStatus === 'failed') {
    // The live session of a fast or stream call failed and the call ended with it. A final call stays as it is.
    const failure = isLiveMode(record.mode) ? manager.liveFailure(callId) : undefined;
    manager.setState(callId, 'failed', { ...ended, failure: `${record.mode}: ${liveReason(failure, params)}` });
  } else if (status === 'completed') manager.setState(callId, 'completed', ended);
  else if (ENDED_STATUSES.includes(status)) manager.setState(callId, 'failed', { ...ended, failure: `provider: ${status}` });
  return { status: 200 };
}

/**
 * Why a live session ended: the live session first, then the handoff data, the error and the session status that
 * Twilio sends with the end. Those are text from outside, so the reason is kept short and in one line.
 */
function liveReason(failure: string | undefined, params: Readonly<Record<string, string>>): string {
  const session = failure || handoffReason(params.HandoffData);
  // The error code goes after the session's own reason, so the reason cannot push it out.
  const code = session && params.ErrorCode ? ` (Twilio ${shortReason(params.ErrorCode)})` : '';
  const chosen = session
    ? shortReason(session).slice(0, Math.max(0, REASON_MAX - code.length)) + code
    : params.ErrorCode || params.ErrorMessage || params.SessionStatus || '';
  return shortReason(chosen) || 'no reason given';
}

/** The reason in the handoff data the relay sends with its end. Data that is not a JSON object with a string reason gives none. */
function handoffReason(data: string | undefined): string | undefined {
  if (data === undefined || data === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed === 'object' && parsed !== null && 'reason' in parsed && typeof parsed.reason === 'string') return parsed.reason;
  } catch {
    // Not JSON: the handoff data carries no reason.
  }
  return undefined;
}

/** A reason as the record keeps it: plain text on one line, at most REASON_MAX characters. */
function shortReason(text: string): string {
  return text.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, REASON_MAX);
}

/** The longest a callback waits before it is placed. The owner has hung up on the busy reject by then. */
const OWNER_CALLBACK_DELAY_MS = 3_000;
/** The least time between two callbacks to the owner. */
const OWNER_CALLBACK_GAP_MS = 60_000;
/** An open call that this process placed blocks callbacks for at most this long, so a lost status cannot block for good. */
const OWNER_OPEN_LIMIT_MS = 60 * 60_000;
/** Default callbacks to the owner allowed in an hour and in a day. They count the call records, or the counter file when one is set. */
const OWNER_HOUR_LIMIT = 5;
const OWNER_DAY_LIMIT = 20;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** How many accepted CallSids are remembered, so that a repeated request places nothing. */
const OWNER_SEEN_LIMIT = 256;
/** The answer to every call the callback does not take. Twilio does not answer a call that is rejected first. */
const BUSY_REJECT = '<Reject reason="busy"/>';
/** The task of every owner callback: the callee is the owner, who asked for the callback. */
const OWNER_CALLBACK_TASK =
  'The callee is the owner of this agent. The owner asked for this callback. Greet the owner and ask what to help with.';

export interface OwnerCallbackOptions {
  /** The Twilio number the owner calls. A call to any other number is rejected. */
  twilioNumber: string;
  policy: CallPolicy;
  mode: CallMode;
  now?: () => number;
  /** The time before the callback is placed. Defaults to OWNER_CALLBACK_DELAY_MS. */
  delayMs?: number;
  /** The least time between two callbacks. false turns the gap off. Defaults to OWNER_CALLBACK_GAP_MS. */
  gapMs?: number | false;
  /** Callbacks accepted in an hour. Defaults to OWNER_HOUR_LIMIT. */
  hourLimit?: number;
  /** Callbacks accepted in a day. false turns the day limit off. Defaults to OWNER_DAY_LIMIT. */
  dayLimit?: number | false;
  /**
   * JSON file with the accepted callbacks and their CallSids, written 0600. The limits and the repeat check count it, so they
   * survive a restart. A file that cannot be read refuses every callback. Unset: the limits count the call records.
   */
  counterFile?: string;
  /** Whether external models are refused for this project. Defaults to the same check voice_call makes. */
  externalModelsDisabled?: () => boolean;
}

/** The timing and limits of the owner callback. Unset fields keep the defaults. */
export type OwnerCallbackTuning = Pick<OwnerCallbackOptions, 'delayMs' | 'gapMs' | 'hourLimit' | 'dayLimit' | 'counterFile'>;

/**
 * The owner's callback. A call that reaches the Twilio number with no call id gets a busy reject, from the owner's number or
 * from any other. When the owner's number calls, the agent calls it back from the Twilio number after OWNER_CALLBACK_DELAY_MS.
 * One callback runs at a time, the next waits the gap, and the limits per hour and per day come from the call records, or from
 * the counter file when one is set. Numbers stay out of the log.
 */
export class OwnerCallback {
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly now: () => number;
  private readonly delayMs: number;
  private readonly gapMs: number | false;
  private readonly hourLimit: number;
  private readonly dayLimit: number | false;
  private readonly counterFile: string | undefined;
  private readonly externalDisabled: () => boolean;
  /** When this process made the callback. A record created before it was made by an earlier process. */
  private readonly startedAt: number;
  private readonly seenCallSids = new Set<string>();
  private pending = false;
  private closed = false;
  private placing: Promise<void> | undefined;
  private lastPlacedAt: number | undefined;

  constructor(
    private readonly manager: CallManager,
    private readonly ownerNumber: string,
    private readonly options: OwnerCallbackOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.delayMs = options.delayMs ?? OWNER_CALLBACK_DELAY_MS;
    this.gapMs = options.gapMs ?? OWNER_CALLBACK_GAP_MS;
    this.hourLimit = checkedLimit('hourLimit', options.hourLimit ?? OWNER_HOUR_LIMIT);
    this.dayLimit = options.dayLimit === false ? false : checkedLimit('dayLimit', options.dayLimit ?? OWNER_DAY_LIMIT);
    this.counterFile = options.counterFile;
    this.externalDisabled = options.externalModelsDisabled ?? (() => isExternalLLMDisabled());
    this.startedAt = this.now();
  }

  /** Answers a call that has no call id. Every call gets the busy reject; the owner's first call also schedules a callback. */
  answer(params: Readonly<Record<string, string>>): IngressResult {
    if (this.closed || params.From !== this.ownerNumber || params.To !== this.options.twilioNumber) return busyReject();
    const now = this.now();
    let accepted: AcceptedCallback[] | undefined;
    try {
      accepted = this.counterFile === undefined ? undefined : readCounter(this.counterFile);
    } catch (error) {
      // Without a readable counter the limits cannot be checked, so no callback is placed: a broken file never means no limit.
      console.error(`[omc-voice] owner callback refused: the counter file cannot be read: ${this.redact(reason(error))}`);
      return busyReject();
    }
    // A repeated request, with the CallSid of a callback already taken, places nothing.
    const sid = params.CallSid;
    if (sid !== undefined && (this.seenCallSids.has(sid) || accepted?.some((entry) => entry.callSid === sid))) {
      return busyReject();
    }
    const refusal = this.refusal(now, accepted);
    if (refusal === 'hour') console.error(`[omc-voice] owner callback refused: the limit of ${this.hourLimit} an hour is reached`);
    if (refusal === 'day') console.error(`[omc-voice] owner callback refused: the limit of ${this.dayLimit} a day is reached`);
    if (refusal !== undefined) return busyReject();
    if (this.options.mode === 'stream' && this.externalDisabled()) {
      // The refusal voice_call makes too: no record is written, and the log gives the reason without the number.
      console.error('[omc-voice] owner callback refused: stream mode needs external models, which are disabled for this project');
      return busyReject();
    }
    if (accepted !== undefined && this.counterFile !== undefined) {
      // The counter keeps the callbacks of the last day. A callback whose counter cannot be written is refused, since it would not count.
      try {
        writeCounter(this.counterFile, [...accepted.filter((entry) => now - entry.at < DAY_MS), { at: now, callSid: params.CallSid }]);
      } catch (error) {
        console.error(`[omc-voice] owner callback refused: the counter file cannot be written: ${this.redact(reason(error))}`);
        return busyReject();
      }
    }
    if (params.CallSid !== undefined) this.remember(params.CallSid);
    this.pending = true;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.placing = this.place();
    }, this.delayMs);
    this.timers.add(timer);
    return busyReject();
  }

  /** The reason a callback is not taken now, or undefined when it may be taken. */
  private refusal(now: number, accepted: readonly AcceptedCallback[] | undefined): 'busy' | 'hour' | 'day' | undefined {
    if (this.pending) return 'busy';
    if (this.gapMs !== false && this.lastPlacedAt !== undefined && now - this.lastPlacedAt < this.gapMs) return 'busy';
    let lastHour = 0;
    let lastDay = 0;
    for (const record of this.manager.list()) {
      if (record.to !== this.ownerNumber) continue;
      const created = Date.parse(record.createdAt);
      const age = now - created;
      const open = record.state !== 'completed' && record.state !== 'failed';
      // An open call blocks only when this process placed it, and only for OWNER_OPEN_LIMIT_MS.
      if (open && created >= this.startedAt && age < OWNER_OPEN_LIMIT_MS) return 'busy';
      if (this.gapMs !== false && age < this.gapMs) return 'busy';
      // With a counter file the counter counts the callbacks; the records only block.
      if (accepted === undefined && record.task === OWNER_CALLBACK_TASK) {
        if (age < HOUR_MS) lastHour += 1;
        if (age < DAY_MS) lastDay += 1;
      }
    }
    for (const entry of accepted ?? []) {
      const age = now - entry.at;
      if (age < HOUR_MS) lastHour += 1;
      if (age < DAY_MS) lastDay += 1;
    }
    if (lastHour >= this.hourLimit) return 'hour';
    if (this.dayLimit !== false && lastDay >= this.dayLimit) return 'day';
    return undefined;
  }

  /** Keeps the CallSid of an accepted request. The oldest ones go first once the limit is reached. */
  private remember(callSid: string): void {
    this.seenCallSids.add(callSid);
    if (this.seenCallSids.size > OWNER_SEEN_LIMIT) {
      const [oldest] = this.seenCallSids;
      if (oldest !== undefined) this.seenCallSids.delete(oldest);
    }
  }

  private async place(): Promise<void> {
    if (this.closed) {
      this.pending = false;
      return;
    }
    this.lastPlacedAt = this.now();
    try {
      const record = await this.manager.initiate({ to: this.ownerNumber, task: OWNER_CALLBACK_TASK, policy: this.options.policy, mode: this.options.mode });
      // close() ran while the call was being placed: no receiver will answer it, so it is hung up here.
      if (this.closed) await this.hangUp(record.callId);
    } catch (error) {
      console.error(`[omc-voice] owner callback not placed: ${this.redact(reason(error))}`);
    } finally {
      this.pending = false;
      this.placing = undefined;
    }
  }

  /** Hangs up a callback that was placed after close(). A failed hangup is logged without the number. */
  private async hangUp(callId: string): Promise<void> {
    try {
      await this.manager.end(callId);
    } catch (error) {
      console.error(`[omc-voice] owner callback not hung up after close: ${this.redact(reason(error))}`);
    }
  }

  /**
   * Stops the owner callback: waiting callbacks are cancelled and no new one is answered. A callback that is being placed is
   * hung up once it is placed; the returned promise settles after that. A callback placed earlier is not hung up here.
   */
  close(): Promise<void> {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    return this.placing ?? Promise.resolve();
  }

  private redact(text: string): string {
    return text.split(this.ownerNumber).join('[owner number]');
  }
}

function busyReject(): IngressResult {
  return xml(twiml(BUSY_REJECT));
}

/** A callback the owner's number was answered with, as the counter file keeps it. */
interface AcceptedCallback {
  /** When the callback was accepted, in milliseconds. */
  readonly at: number;
  readonly callSid?: string;
}

/** The accepted callbacks in the counter file. A missing file has none; any other unreadable or malformed file throws. */
function readCounter(file: string): AcceptedCallback[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (!isCounter(parsed)) throw new Error('the file is not a counter of accepted callbacks');
  return parsed.accepted;
}

function isCounter(value: unknown): value is { accepted: AcceptedCallback[] } {
  if (typeof value !== 'object' || value === null || !('accepted' in value) || !Array.isArray(value.accepted)) return false;
  return value.accepted.every(
    (entry: unknown) =>
      typeof entry === 'object' &&
      entry !== null &&
      'at' in entry &&
      typeof entry.at === 'number' &&
      Number.isFinite(entry.at) &&
      (!('callSid' in entry) || typeof entry.callSid === 'string'),
  );
}

/** Writes the counter file atomically. It is created 0600 and replaces the old file in one rename. */
function writeCounter(file: string, accepted: readonly AcceptedCallback[]): void {
  atomicWriteJsonSync(file, { accepted });
}

/** A limit is a whole number of callbacks of at least 1. A zero would refuse every callback without saying why. */
function checkedLimit(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`owner callback: ${name} must be a whole number of at least 1`);
  return value;
}

function xml(body: string): IngressResult {
  return { status: 200, body, contentType: 'text/xml' };
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
