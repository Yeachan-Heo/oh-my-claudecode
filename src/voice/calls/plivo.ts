/**
 * Plivo Voice: the REST calls that place and steer a call, and the answer webhook. Each webhook carries an X-Plivo-Signature-V3
 * over the request URL and, for a POST, the parameters sorted by name, joined with the nonce; the nonce comes in the
 * X-Plivo-Signature-V3-Nonce header. The check uses the Auth Token and compares the base64 HMAC-SHA256 in constant time.
 * Outbound speech only, as with Telnyx: the answer XML speaks the opening line, later lines are spoken with `say`.
 * Reference: https://www.plivo.com/docs/voice/concepts/signature-validation
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IngressRequest, IngressResult } from '../../ingress/http.js';
import type { CallManager, CallProvider, CallRecord, CallTarget } from './core.js';
import { xmlEscape } from './twilio.js';

const REQUEST_TIMEOUT_MS = 15_000;
/**
 * Plivo hangs up when it runs out of instructions, so the answer ends with a wait that keeps the call open for later lines.
 * The length is Plivo's default limit for a whole call. Never add silence="true": Plivo then ends the wait at the first pause.
 */
const HOLD = '<Wait length="14400"/>';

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

  /** The request UUID stands for the call until the answer webhook reports the call UUID. */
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
    return { providerCallId: uuid };
  }

  async hangup(target: CallTarget): Promise<void> {
    await this.request('DELETE', `/Call/${encodeURIComponent(target.providerCallId)}/`);
  }

  async say(target: CallTarget, text: string): Promise<void> {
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
}

/**
 * The answer webhook. A bad signature is refused with 403. The first answer binds the call UUID, and the answer XML speaks
 * the opening line and holds the call open. A repeated answer only holds it open. The hangup callback ends the record: a call
 * that Plivo reports as anything but completed, such as busy or timeout, has failed.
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
    else deps.manager.setState(callId, 'failed', { ...ended, failure: status });
    return { status: 200 };
  }
  if (record.state === 'completed' || record.state === 'failed') return xml('<Response><Hangup/></Response>');
  const callUuid = params.CallUUID;
  let spoken = '';
  try {
    if (record.state === 'initiated' || record.state === 'ringing') {
      deps.manager.setState(callId, 'answered', { providerCallId: callUuid });
      spoken = await deps.manager.hear(callId, null);
    }
  } catch (error) {
    deps.manager.setState(callId, 'failed', { failure: `turn: ${errorText(error)}`, hungUp: true });
    return xml('<Response><Hangup/></Response>');
  }
  const speak = spoken === '' ? '' : `<Speak language="${xmlEscape(deps.language)}">${xmlEscape(spoken)}</Speak>`;
  return xml(`<Response>${speak}${HOLD}</Response>`);
}

function xml(body: string): IngressResult {
  return { status: 200, body: `<?xml version="1.0" encoding="UTF-8"?>${body}`, contentType: 'text/xml' };
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
