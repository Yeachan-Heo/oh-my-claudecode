/**
 * Twilio classic voice: the REST calls that place and steer a call, the X-Twilio-Signature check of the webhooks, the TwiML
 * that answers them, and the webhook handler. Speech recognition and speech synthesis run on the Twilio side: a Gather
 * with input speech returns what the callee said, and a Say speaks the agent's line. Signature rule: HMAC-SHA1 over the
 * public URL followed by each POST parameter name and value, sorted by name, base64 encoded.
 * Reference: https://www.twilio.com/docs/usage/webhooks/webhooks-security
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IngressRequest, IngressResult } from '../../ingress/http.js';
import type { CallManager, CallProvider, CallRecord, CallTarget } from './core.js';

const REQUEST_TIMEOUT_MS = 15_000;
/** The CallStatus values of a call that has ended. */
const ENDED_STATUSES = ['completed', 'busy', 'failed', 'no-answer', 'canceled'];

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

/**
 * Speaks `spoken` (when not empty) and listens for the callee's answer, which comes back to `actionUrl`. Silence comes back
 * too: without actionOnEmptyResult Twilio would go on to the next instruction, and with none left it ends the call.
 */
export function gatherTwiml(actionUrl: string, language: string, spoken: string): string {
  const say = spoken === '' ? '' : `<Say>${xmlEscape(spoken)}</Say>`;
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
    const body = await this.post('/Calls.json', {
      To: request.to,
      From: request.from ?? this.settings.from,
      Url: answer,
      Method: 'POST',
      // By default Twilio reports only the end of the call here, whatever ended it.
      StatusCallback: answer,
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
    const action = deliveryUrl(this.settings.publicBaseUrl, target.callId);
    await this.post(`/Calls/${encodeURIComponent(target.providerCallId)}.json`, {
      Twiml: gatherTwiml(action, this.settings.language, text),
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
}

/**
 * The answer, gather and status webhook of a call. A bad signature is refused with 403 before anything is read from the call.
 * The first request answers the call and the agent opens it. A gather with speech is one turn. A gather with no speech
 * keeps listening without a new turn, and a redelivered webhook gets the response of the first one. The status of an ended call ends the record without a turn. A turn that fails ends the call with failed:turn.
 */
export async function handleTwilioWebhook(
  deps: TwilioWebhookDeps,
  request: IngressRequest,
  params: Readonly<Record<string, string>>,
): Promise<IngressResult> {
  const callId = new URL(request.target, 'http://127.0.0.1').searchParams.get('callId');
  if (callId === null || callId === '') return { status: 404 };
  const signature = headerValue(request.headers['x-twilio-signature']);
  if (!verifyTwilioSignature(deps.authToken, deps.publicBaseUrl + request.target, params, signature)) {
    return { status: 403 };
  }
  let record: CallRecord;
  try {
    record = deps.manager.get(callId);
  } catch {
    return { status: 404 };
  }
  if (record.provider !== 'twilio') return { status: 404 };
  if (ENDED_STATUSES.includes(params.CallStatus)) {
    const ended = { providerCallId: params.CallSid, hungUp: true };
    if (params.CallStatus === 'completed') deps.manager.setState(callId, 'completed', ended);
    else deps.manager.setState(callId, 'failed', { ...ended, failure: params.CallStatus });
    return { status: 200 };
  }
  if (record.state === 'completed' || record.state === 'failed') return xml(hangupTwiml());
  if (record.mode === 'realtime') {
    deps.manager.setState(callId, 'answered', { providerCallId: params.CallSid });
    return xml(streamTwiml(mediaUrl(deps.publicBaseUrl, record.streamSecret)));
  }
  // The address names the delivery. Only the opening request has an address without one, and its parameters tell it apart.
  const sent = Object.keys(params).sort().map((name) => [name, params[name]]);
  return answerOnce(deps.manager, JSON.stringify([request.target, sent]), () => answerTurn(deps, callId, params));
}

/** The TwiML for one delivery to a call that is not over: the agent's line and a gather for the callee's answer. */
async function answerTurn(deps: TwilioWebhookDeps, callId: string, params: Readonly<Record<string, string>>): Promise<IngressResult> {
  const { state } = deps.manager.get(callId);
  const speech = (params.SpeechResult ?? '').trim();
  const firstHit = state === 'initiated' || state === 'ringing';
  // null opens the conversation; a string is the callee's words; undefined is a silent gather after the call began.
  const heard: string | null | undefined = speech !== '' ? speech : firstHit ? null : undefined;
  let spoken = '';
  try {
    // The webhook can overtake the reply that places the call, and that reply can be lost; the signed CallSid names the call.
    if (firstHit) deps.manager.setState(callId, 'answered', { providerCallId: params.CallSid });
    if (heard !== undefined) spoken = await deps.manager.hear(callId, heard);
  } catch (error) {
    deps.manager.setState(callId, 'failed', { failure: `turn: ${errorText(error)}`, hungUp: true });
    return xml(hangupTwiml());
  }
  return xml(gatherTwiml(deliveryUrl(deps.publicBaseUrl, callId), deps.language, spoken));
}

function xml(body: string): IngressResult {
  return { status: 200, body, contentType: 'text/xml' };
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

