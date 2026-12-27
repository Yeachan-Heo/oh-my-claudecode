/**
 * Twilio classic voice: the REST calls that place and steer a call, the X-Twilio-Signature check of the webhooks, the TwiML
 * that answers them, and the webhook handler. Speech recognition and speech synthesis run on the Twilio side: a Gather
 * with input speech returns what the callee said, and a Say speaks the agent's line. Signature rule: HMAC-SHA1 over the
 * public URL followed by each POST parameter name and value, sorted by name, base64 encoded.
 * Reference: https://www.twilio.com/docs/usage/webhooks/webhooks-security
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IngressRequest, IngressResult } from '../../ingress/http.js';
import { WEBHOOK_WAIT_MS, type CallManager, type CallProvider, type CallRecord, type CallTarget } from './core.js';

const REQUEST_TIMEOUT_MS = 15_000;
/** Gathers in a row with no speech before the call ends. */
const MAX_SILENT_ROUNDS = 3;
/** Seconds the call is held by a pause while its turn runs. A redirect then asks this address again. */
const POLL_PAUSE_SECONDS = 1;
/** The CallStatus values of a call that has ended. */
const ENDED_STATUSES = ['completed', 'busy', 'failed', 'no-answer', 'canceled'];
/** How many completed Gather responses are kept per manager for redelivered requests. */
const COMPLETED_GATHER_LIMIT = 64;

/** The completed responses of Gather deliveries, kept past the consumption of their pending turn. */
const completedGathers = new WeakMap<CallManager, Map<string, IngressResult>>();

/** The action address of a new Gather, with the delivery identity Twilio echoes back when it posts the result. */
function gatherActionUrl(publicBaseUrl: string, callId: string): string {
  return `${publicBaseUrl}${twilioAnswerPath(callId)}&gather=${encodeURIComponent(randomUUID())}`;
}

function requestFingerprint(target: string, params: Readonly<Record<string, string>>): string {
  const sorted = Object.keys(params)
    .sort()
    .map((key) => [key, params[key]]);
  return JSON.stringify([target, sorted]);
}

function completedGather(manager: CallManager, key: string): IngressResult | undefined {
  return completedGathers.get(manager)?.get(key);
}

function rememberCompletedGather(manager: CallManager, key: string, result: IngressResult): void {
  let responses = completedGathers.get(manager);
  if (responses === undefined) {
    responses = new Map();
    completedGathers.set(manager, responses);
  }
  if (responses.has(key)) return;
  responses.set(key, result);
  if (responses.size > COMPLETED_GATHER_LIMIT) {
    const oldest = responses.keys().next().value;
    if (oldest !== undefined) responses.delete(oldest);
  }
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

  async initiate(request: { callId: string; to: string; from?: string }): Promise<{ providerCallId: string }> {
    const answer = this.settings.publicBaseUrl + twilioAnswerPath(request.callId);
    // The end of the call, including a hangup by the callee, comes back to the signed status address.
    const body = await this.post('/Calls.json', {
      To: request.to,
      From: request.from ?? this.settings.from,
      Url: answer,
      Method: 'POST',
      StatusCallback: this.settings.publicBaseUrl + twilioStatusPath(request.callId),
      StatusCallbackMethod: 'POST',
    });
    const sid = body.sid;
    if (typeof sid !== 'string') throw new Error('twilio returned no call sid');
    return { providerCallId: sid };
  }

  async hangup(target: CallTarget): Promise<void> {
    await this.post(`/Calls/${encodeURIComponent(target.providerCallId)}.json`, { Status: 'completed' });
  }

  async say(target: CallTarget, text: string): Promise<void> {
    const action = gatherActionUrl(this.settings.publicBaseUrl, target.callId);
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
}

/**
 * The answer and gather webhook of a call. A bad signature is refused with 403 before anything is read from the call.
 * The first request answers the call and the agent opens it. A gather with speech is one turn. A gather with no speech
 * keeps listening without a new turn. A turn runs in the background: while it runs past the webhook wait, the call is held
 * with a pause and a redirect back to this address, and a repeated webhook starts no second turn. A redelivered Gather
 * replays its completed response and starts no second turn. The status of an ended
 * call ends the record without a turn, on this address too. A turn that fails ends the call with failed:turn.
 */
export async function handleTwilioWebhook(
  deps: TwilioWebhookDeps,
  request: IngressRequest,
  params: Readonly<Record<string, string>>,
): Promise<IngressResult> {
  const url = new URL(request.target, 'http://127.0.0.1');
  const callId = url.searchParams.get('callId');
  if (callId === null || callId === '') return { status: 404 };
  const signature = headerValue(request.headers['x-twilio-signature']);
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
  const action = deps.publicBaseUrl + twilioAnswerPath(callId);
  const waitMs = deps.waitMs ?? WEBHOOK_WAIT_MS;
  const speech = (params.SpeechResult ?? '').trim();
  const firstHit = record.state === 'initiated' || record.state === 'ringing';
  const gather = url.searchParams.get('gather');
  // A redelivered Gather keeps its identity past the pending turn: replay its completed response instead of starting another turn.
  const deliveryKey =
    gather !== null && gather !== ''
      ? `${callId}\n${gather}`
      : speech !== '' || firstHit
        ? `${callId}\n${requestFingerprint(request.target, params)}`
        : undefined;
  if (deliveryKey !== undefined) {
    const completed = completedGather(deps.manager, deliveryKey);
    if (completed !== undefined) return completed;
  }
  const done = (result: IngressResult): IngressResult => {
    if (deliveryKey !== undefined) rememberCompletedGather(deps.manager, deliveryKey, result);
    return result;
  };
  let turn = await deps.manager.takeTurn(callId, waitMs);
  if (turn.state === 'none') {
    // No turn in flight. A gather with no speech after the call began is a silent round and starts no turn.
    if (speech === '' && !firstHit) {
      if (deps.manager.silence(callId, false) > MAX_SILENT_ROUNDS) {
        deps.manager.setState(callId, 'completed');
        return done(xml(hangupTwiml()));
      }
      return done(xml(gatherTwiml(gatherActionUrl(deps.publicBaseUrl, callId), deps.language, deps.voice, '')));
    }
    // The webhook can overtake the reply that places the call, and that reply can be lost; the signed CallSid names the call.
    if (firstHit) deps.manager.setState(callId, 'answered', { providerCallId: params.CallSid });
    deps.manager.silence(callId, true);
    void deps.manager.startTurn(callId, speech === '' ? null : speech);
    turn = await deps.manager.takeTurn(callId, waitMs);
  }
  if (turn.state === 'failed') {
    deps.manager.setState(callId, 'failed', { failure: `turn: ${turn.error}`, hungUp: true });
    return done(xml(hangupTwiml()));
  }
  if (turn.state === 'running') {
    // The turn runs past the webhook wait: the call is held, and this address is asked again.
    return done(xml(twiml(`<Pause length="${POLL_PAUSE_SECONDS}"/><Redirect method="POST">${xmlEscape(action)}</Redirect>`)));
  }
  // A ready turn is spoken once: it was taken above. A turn taken by another webhook leaves the gather silent.
  return done(xml(gatherTwiml(gatherActionUrl(deps.publicBaseUrl, callId), deps.language, deps.voice, turn.state === 'ready' ? turn.spoken : '')));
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
  if (status === 'completed') manager.setState(callId, 'completed', ended);
  else if (ENDED_STATUSES.includes(status)) manager.setState(callId, 'failed', { ...ended, failure: `provider: ${status}` });
  return { status: 200 };
}

function xml(body: string): IngressResult {
  return { status: 200, body, contentType: 'text/xml' };
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
