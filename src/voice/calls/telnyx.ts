/**
 * Telnyx Call Control: the REST calls that place and steer a call, and the webhook of its events. A webhook is signed with
 * Ed25519 over `<telnyx-timestamp>|<raw body>`; the signature and the timestamp are checked before the event is read, and a
 * timestamp more than five minutes off is refused. The receiver answers Telnyx with 200 at once: the opening turn runs in the
 * background and its line follows over the call control API.
 * Outbound speech only: the answer line is spoken and later lines are spoken with `say`. Callee speech is not captured.
 * Reference: https://developers.telnyx.com/docs/development/api-fundamentals/webhooks/receiving-webhooks.md
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { IngressRequest, IngressResult } from '../../ingress/http.js';
import type { CallManager, CallProvider, CallRecord, CallTarget } from './core.js';

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_SKEW_SECONDS = 300;
// The DER prefix of an Ed25519 SubjectPublicKeyInfo. The raw 32-byte key follows it.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function verifyTelnyxSignature(input: {
  publicKey: string;
  timestamp: string | undefined;
  signature: string | undefined;
  body: string;
  nowSeconds: number;
}): boolean {
  if (input.timestamp === undefined || input.signature === undefined) return false;
  const sent = Number(input.timestamp);
  if (!Number.isFinite(sent) || Math.abs(input.nowSeconds - sent) > MAX_SKEW_SECONDS) return false;
  let key: KeyObject;
  try {
    key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(input.publicKey, 'base64')]),
      format: 'der',
      type: 'spki',
    });
  } catch {
    return false;
  }
  return verify(null, Buffer.from(`${input.timestamp}|${input.body}`, 'utf8'), key, Buffer.from(input.signature, 'base64'));
}

export interface TelnyxSettings {
  apiKey: string;
  connectionId: string;
  from: string;
  publicBaseUrl: string;
  language: string;
  apiBase?: string;
  fetchFn?: typeof fetch;
}

export class TelnyxProvider implements CallProvider {
  readonly name = 'telnyx';
  private readonly apiBase: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly settings: TelnyxSettings) {
    this.apiBase = settings.apiBase ?? 'https://api.telnyx.com';
    this.fetchFn = settings.fetchFn ?? fetch;
  }

  async initiate(request: { callId: string; to: string; from?: string }): Promise<{ providerCallId: string }> {
    const body = await this.request('POST', '/v2/calls', {
      connection_id: this.settings.connectionId,
      to: request.to,
      from: request.from ?? this.settings.from,
      webhook_url: `${this.settings.publicBaseUrl}/voice/telnyx?callId=${encodeURIComponent(request.callId)}`,
    });
    const data = body.data as { call_control_id?: unknown } | undefined;
    const id = data?.call_control_id;
    if (typeof id !== 'string') throw new Error('telnyx returned no call_control_id');
    return { providerCallId: id };
  }

  async hangup(target: CallTarget): Promise<void> {
    await this.request('POST', `/v2/calls/${encodeURIComponent(target.providerCallId)}/actions/hangup`, {});
  }

  async say(target: CallTarget, text: string): Promise<void> {
    await this.request('POST', `/v2/calls/${encodeURIComponent(target.providerCallId)}/actions/speak`, {
      payload: text,
      payload_type: 'text',
      voice: 'female',
      language: this.settings.language,
    });
  }

  private async request(method: string, path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.fetchFn(this.apiBase + path, {
      method,
      headers: { Authorization: `Bearer ${this.settings.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`telnyx request failed with HTTP ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  }
}

export interface TelnyxWebhookDeps {
  manager: CallManager;
  publicKey: string;
  language: string;
  now?: () => number;
}

/**
 * The Call Control webhook. `call.answered` starts the opening turn and answers Telnyx at once; the finished line is spoken
 * over the call control API when the turn ends. An answer for a call that already ended hangs up its leg. `call.hangup` marks
 * the call completed, or failed with the provider's hangup cause when it ended before the answer (busy, no answer, rejected).
 * Other events are accepted and ignored. A wrong or stale signature is refused with 403, before the body is read.
 */
export async function handleTelnyxWebhook(
  deps: TelnyxWebhookDeps,
  request: IngressRequest,
  rawBody: string,
): Promise<IngressResult> {
  const nowSeconds = Math.floor((deps.now ?? Date.now)() / 1000);
  const timestamp = headerValue(request.headers['telnyx-timestamp']);
  const signature = headerValue(request.headers['telnyx-signature-ed25519']);
  if (!verifyTelnyxSignature({ publicKey: deps.publicKey, timestamp, signature, body: rawBody, nowSeconds })) {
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
  if (record.provider !== 'telnyx') return { status: 404 };
  const event = parseEvent(rawBody);
  if (event === undefined) return { status: 400 };
  // A webhook for another call control leg must not drive this call.
  // The id is not known yet when the webhook overtakes the reply that places the call; the signed event then supplies it.
  if (record.providerCallId !== undefined && record.providerCallId !== event.callControlId) return { status: 404 };
  if (event.eventType === 'call.answered' && (record.state === 'initiated' || record.state === 'ringing')) {
    deps.manager.setState(callId, 'answered', { providerCallId: event.callControlId });
    // The answer is acknowledged at once; the line follows over the call control API when the turn ends.
    void deps.manager.startTurn(callId, null).then(() => speakTurn(deps, callId));
  } else if (event.eventType === 'call.answered' && (record.state === 'completed' || record.state === 'failed') && !record.hungUp) {
    // The reply that placed the call was lost, so the call ended before its id was bound. Telnyx keeps the leg connected, and
    // billed, until it is hung up.
    void deps.manager.hangUpEndedLeg(callId, event.callControlId).catch(() => undefined);
  } else if (event.eventType === 'call.hangup') {
    if (record.state === 'initiated' || record.state === 'ringing') {
      deps.manager.setState(callId, 'failed', { failure: `provider: ${event.hangupCause}`, hungUp: true });
    } else {
      deps.manager.setState(callId, 'completed', { hungUp: true });
    }
  }
  return { status: 200 };
}

/** Speaks the finished line of the call's turn once, or hangs the leg up and marks the call failed when the turn failed. */
async function speakTurn(deps: TelnyxWebhookDeps, callId: string): Promise<void> {
  const turn = await deps.manager.takeTurn(callId);
  try {
    if (turn.state === 'failed') throw new Error(turn.error);
    if (turn.state === 'ready' && turn.spoken !== '') await deps.manager.sayOnCall(callId, turn.spoken);
  } catch (error) {
    deps.manager.setState(callId, 'failed', { failure: `turn: ${errorText(error)}` });
    // Telnyx keeps the call connected, and billed, until it is told to hang up. If this fails, end_call can try again.
    await deps.manager.end(callId).catch(() => undefined);
  }
}

function parseEvent(rawBody: string): { eventType: string; callControlId: string; hangupCause: string } | undefined {
  try {
    const parsed = JSON.parse(rawBody) as {
      data?: { event_type?: unknown; payload?: { call_control_id?: unknown; hangup_cause?: unknown } };
    };
    const eventType = parsed.data?.event_type;
    const callControlId = parsed.data?.payload?.call_control_id;
    if (typeof eventType !== 'string' || typeof callControlId !== 'string') return undefined;
    // A hangup event without a cause names no reason: the failure says so rather than inventing one.
    const hangupCause = parsed.data?.payload?.hangup_cause;
    return { eventType, callControlId, hangupCause: typeof hangupCause === 'string' ? hangupCause : 'unknown' };
  } catch {
    return undefined;
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
