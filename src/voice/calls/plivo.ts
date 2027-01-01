/**
 * Plivo Voice: the REST calls that place and steer a call, and the answer webhook. Each webhook carries an X-Plivo-Signature-V3
 * over the request URL and, for a POST, the parameters sorted by name, joined with the nonce; the nonce comes in the
 * X-Plivo-Signature-V3-Nonce header. The check uses the Auth Token and compares the base64 HMAC-SHA256 in constant time.
 * Outbound speech only, as with Telnyx: the answer XML speaks the opening line, later lines are spoken with `say`.
 * Reference: https://www.plivo.com/docs/voice/concepts/signature-validation
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IngressRequest, IngressResult } from '../../ingress/http.js';
import { WEBHOOK_WAIT_MS, type CallManager, type CallProvider, type CallRecord, type CallTarget } from './core.js';
import { xmlEscape } from './twilio.js';

const REQUEST_TIMEOUT_MS = 15_000;
/** How long the answer XML keeps the call open. The owner's later lines reach the live call over the REST API.
 *  Without silence="true", which makes Plivo end the wait as soon as the line is quiet. */
const KEEP_ALIVE_SECONDS = 14400;
/** Seconds the call waits while its turn runs. A redirect then asks the answer URL again. Plivo's default wait is 1 s. */
const POLL_WAIT_SECONDS = 1;
/** Marks the id of a placed call that is still a request: no call UUID is known yet. Ids without it are call UUIDs. */
const REQUEST_ID_PREFIX = 'request:';

/** The V3 signature for one request. `params` is the form body of a POST; a GET has none. */
export function plivoSignature(
  authToken: string,
  url: string,
  nonce: string,
  params: Readonly<Record<string, string>> | undefined,
): string {
  let data = `${url}.`;
  if (params !== undefined) {
    for (const key of Object.keys(params).sort()) data += key + params[key];
    if (Object.keys(params).length > 0) data += '.';
  }
  return createHmac('sha256', authToken).update(`${data}${nonce}`, 'utf8').digest('base64');
}

/** Checks the header against the signature. The header may list several signatures, separated by commas. */
export function verifyPlivoSignature(
  authToken: string,
  url: string,
  nonce: string | undefined,
  params: Readonly<Record<string, string>> | undefined,
  header: string | undefined,
): boolean {
  if (nonce === undefined || nonce === '' || header === undefined || header === '') return false;
  const expected = Buffer.from(plivoSignature(authToken, url, nonce, params));
  return header.split(',').some((candidate) => {
    const given = Buffer.from(candidate.trim());
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

export interface PlivoSettings {
  authId: string;
  authToken: string;
  from: string;
  publicBaseUrl: string;
  language: string;
  apiBase?: string;
  fetchFn?: typeof fetch;
}

export class PlivoProvider implements CallProvider {
  readonly name = 'plivo';
  private readonly apiBase: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly settings: PlivoSettings) {
    this.apiBase = settings.apiBase ?? 'https://api.plivo.com';
    this.fetchFn = settings.fetchFn ?? fetch;
  }

  /** The request UUID stands for the call until the answer webhook reports the call UUID. It is prefixed so hangup can cancel the request. */
  async initiate(request: { callId: string; to: string; from?: string }): Promise<{ providerCallId: string }> {
    const webhook = `${this.settings.publicBaseUrl}/voice/plivo?callId=${encodeURIComponent(request.callId)}`;
    const body = await this.request('POST', '/Call/', {
      from: request.from ?? this.settings.from,
      to: request.to,
      answer_url: webhook,
      answer_method: 'POST',
      hangup_url: webhook,
      hangup_method: 'POST',
    });
    const uuid = typeof body.request_uuid === 'string' ? body.request_uuid : undefined;
    if (uuid === undefined) throw new Error('plivo returned no request_uuid');
    return { providerCallId: `${REQUEST_ID_PREFIX}${uuid}` };
  }

  async hangup(target: CallTarget): Promise<void> {
    const requestUuid = pendingRequestUuid(target.providerCallId);
    if (requestUuid !== undefined) {
      await this.request('DELETE', `/Request/${encodeURIComponent(requestUuid)}/`);
      return;
    }
    await this.request('DELETE', `/Call/${encodeURIComponent(target.providerCallId)}/`);
  }

  async say(target: CallTarget, text: string): Promise<void> {
    // A request names no call yet: the answer webhook binds the call UUID before a line can be spoken.
    if (pendingRequestUuid(target.providerCallId) !== undefined) throw new Error('plivo call is not answered yet');
    await this.request('POST', `/Call/${encodeURIComponent(target.providerCallId)}/Speak/`, {
      text,
      language: this.settings.language,
    });
  }

  private async request(method: string, path: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const credentials = Buffer.from(`${this.settings.authId}:${this.settings.authToken}`).toString('base64');
    const response = await this.fetchFn(`${this.apiBase}/v1/Account/${encodeURIComponent(this.settings.authId)}${path}`, {
      method,
      headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`plivo request failed with HTTP ${response.status}`);
    const text = await response.text();
    return text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
  }
}

export interface PlivoWebhookDeps {
  manager: CallManager;
  authToken: string;
  publicBaseUrl: string;
  language: string;
  /** How long the webhook waits for its turn before it answers with a wait. Defaults to WEBHOOK_WAIT_MS. */
  waitMs?: number;
}

/**
 * The answer webhook. A bad signature is refused with 403. The first answer binds the call UUID and starts the opening turn.
 * The answer XML waits for the turn for the webhook wait: a finished line is spoken in it, and a turn still running holds the
 * call with a wait and a redirect back to this address. A repeated request starts no second turn and speaks a finished line at
 * most once. The hangup callback ends the record: a call that Plivo reports as anything but completed, such as busy or
 * timeout, has failed.
 */
export async function handlePlivoWebhook(
  deps: PlivoWebhookDeps,
  request: IngressRequest,
  params: Readonly<Record<string, string>>,
): Promise<IngressResult> {
  const nonce = headerValue(request.headers['x-plivo-signature-v3-nonce']);
  const signature = headerValue(request.headers['x-plivo-signature-v3']);
  if (!verifyPlivoSignature(deps.authToken, deps.publicBaseUrl + request.target, nonce, params, signature)) {
    return { status: 403 };
  }
  const callId = new URL(request.target, 'http://127.0.0.1').searchParams.get('callId');
  if (callId === null || callId === '') return { status: 404 };
  let record: CallRecord;
  try {
    record = deps.manager.get(callId);
  } catch {
    return { status: 404 };
  }
  if (record.provider !== 'plivo') return { status: 404 };
  if (params.Event === 'Hangup') {
    const ended = { providerCallId: params.CallUUID, hungUp: true };
    const status = params.CallStatus ?? 'completed';
    if (status === 'completed') deps.manager.setState(callId, 'completed', ended);
    else deps.manager.setState(callId, 'failed', { ...ended, failure: `provider: ${status}` });
    return { status: 200 };
  }
  if (record.state === 'completed' || record.state === 'failed') return xml('<Response><Hangup/></Response>');
  if (record.state === 'initiated' || record.state === 'ringing') {
    deps.manager.setState(callId, 'answered', { providerCallId: params.CallUUID });
    void deps.manager.startTurn(callId, null);
  }
  const turn = await deps.manager.takeTurn(callId, deps.waitMs ?? WEBHOOK_WAIT_MS);
  if (turn.state === 'failed') {
    deps.manager.setState(callId, 'failed', { failure: `turn: ${turn.error}`, hungUp: true });
    return xml('<Response><Hangup/></Response>');
  }
  if (turn.state === 'running') {
    // The turn runs past the webhook wait: the call waits, and this answer URL is asked again.
    const action = `${deps.publicBaseUrl}/voice/plivo?callId=${encodeURIComponent(callId)}`;
    return xml(`<Response><Wait length="${POLL_WAIT_SECONDS}"/><Redirect method="POST">${xmlEscape(action)}</Redirect></Response>`);
  }
  const spoken = turn.state === 'ready' ? turn.spoken : '';
  const speak = spoken === '' ? '' : `<Speak language="${xmlEscape(deps.language)}">${xmlEscape(spoken)}</Speak>`;
  // Without an element that waits, Plivo ends the call once the answer XML is played.
  return xml(`<Response>${speak}<Wait length="${KEEP_ALIVE_SECONDS}"/></Response>`);
}

function xml(body: string): IngressResult {
  return { status: 200, body: `<?xml version="1.0" encoding="UTF-8"?>${body}`, contentType: 'text/xml' };
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** The request UUID of an id that is still a request, or undefined for a call UUID (including ids stored before the prefix). */
function pendingRequestUuid(providerCallId: string): string | undefined {
  return providerCallId.startsWith(REQUEST_ID_PREFIX) ? providerCallId.slice(REQUEST_ID_PREFIX.length) : undefined;
}
