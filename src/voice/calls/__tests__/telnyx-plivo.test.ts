import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallManager, CallStore, MockProvider } from '../core.js';
import { PlivoProvider, handlePlivoWebhook, plivoSignature, verifyPlivoSignature } from '../plivo.js';
import { handleTelnyxWebhook, verifyTelnyxSignature } from '../telnyx.js';

const NOW = Date.parse('2026-12-19T10:00:00.000Z');
const NOW_SECONDS = Math.floor(NOW / 1000);

describe('Telnyx webhook signature', () => {
  const pair = generateKeyPairSync('ed25519');
  // The raw key is the last 32 bytes of the DER SubjectPublicKeyInfo.
  const publicKey = (pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12).toString('base64');
  const body = '{"data":{"event_type":"call.answered"}}';

  const signed = (timestamp: string, payload: string) =>
    sign(null, Buffer.from(`${timestamp}|${payload}`), pair.privateKey).toString('base64');

  it('accepts an Ed25519 signature over the timestamp and the raw body inside the replay window', () => {
    const timestamp = String(NOW_SECONDS);
    const input = { publicKey, timestamp, signature: signed(timestamp, body), body, nowSeconds: NOW_SECONDS };
    expect(verifyTelnyxSignature(input)).toBe(true);
    expect(verifyTelnyxSignature({ ...input, body: body.replace('answered', 'hangup') })).toBe(false);
    expect(verifyTelnyxSignature({ ...input, nowSeconds: NOW_SECONDS + 301 })).toBe(false);
    expect(verifyTelnyxSignature({ ...input, timestamp: undefined })).toBe(false);
    expect(verifyTelnyxSignature({ ...input, publicKey: 'AAAA' })).toBe(false);
  });
});

describe('Telnyx call control', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-telnyx-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('a repeated answered event after the opening line is spoken starts no second turn', async () => {
    const pair = generateKeyPairSync('ed25519');
    const publicKey = (pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12).toString('base64');
    const provider = new MockProvider('telnyx');
    let consults = 0;
    const manager = new CallManager({
      provider,
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: async () => {
        consults += 1;
        return 'Witam';
      },
      now: () => NOW,
      newId: () => 'call-1',
    });
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    const deps = { manager, provider, publicKey, language: 'pl-PL', now: () => NOW };
    const answered = JSON.stringify({ data: { event_type: 'call.answered', payload: { call_control_id: 'mock-call-1' } } });
    const timestamp = String(NOW_SECONDS);
    const headers = {
      'telnyx-timestamp': timestamp,
      'telnyx-signature-ed25519': sign(null, Buffer.from(`${timestamp}|${answered}`), pair.privateKey).toString('base64'),
    };
    const request = { target: '/voice/telnyx?callId=call-1', headers };

    expect((await handleTelnyxWebhook(deps, request, answered)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(provider.calls.get('mock-call-1')?.said).toEqual(['Witam']);

    // Telnyx sends the same event again after the line was spoken: the call is answered, so no turn starts.
    expect((await handleTelnyxWebhook(deps, request, answered)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(consults).toBe(1);
    expect(provider.calls.get('mock-call-1')?.said).toEqual(['Witam']);
  });

  it('speaks the opening line when the call is answered, and marks it completed on hangup', async () => {
    const pair = generateKeyPairSync('ed25519');
    const publicKey = (pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12).toString('base64');
    const provider = new MockProvider('telnyx');
    const manager = new CallManager({
      provider,
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: async () => 'Witam',
      now: () => NOW,
      newId: () => 'call-1',
    });
    // The mock names the call control ID it returns from initiate; the webhook must carry that same ID.
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    const deps = { manager, provider, publicKey, language: 'pl-PL', now: () => NOW };
    const answered = JSON.stringify({ data: { event_type: 'call.answered', payload: { call_control_id: 'mock-call-1' } } });
    const timestamp = String(NOW_SECONDS);
    const headers = {
      'telnyx-timestamp': timestamp,
      'telnyx-signature-ed25519': sign(null, Buffer.from(`${timestamp}|${answered}`), pair.privateKey).toString('base64'),
    };

    const refused = await handleTelnyxWebhook(deps, { target: '/voice/telnyx?callId=call-1', headers: {} }, answered);
    expect(refused.status).toBe(403);

    const result = await handleTelnyxWebhook(deps, { target: '/voice/telnyx?callId=call-1', headers }, answered);
    expect(result.status).toBe(200);
    expect(manager.get('call-1').state).toBe('answered');
    expect(manager.get('call-1').providerCallId).toBe('mock-call-1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(provider.calls.get('mock-call-1')?.said).toEqual(['Witam']);

    const hangup = JSON.stringify({ data: { event_type: 'call.hangup', payload: { call_control_id: 'mock-call-1' } } });
    const hangupHeaders = {
      'telnyx-timestamp': timestamp,
      'telnyx-signature-ed25519': sign(null, Buffer.from(`${timestamp}|${hangup}`), pair.privateKey).toString('base64'),
    };
    await handleTelnyxWebhook(deps, { target: '/voice/telnyx?callId=call-1', headers: hangupHeaders }, hangup);
    expect(manager.get('call-1').state).toBe('completed');
  });

  it('answers a call whose webhook arrives before the reply that carries its id', async () => {
    const pair = generateKeyPairSync('ed25519');
    const publicKey = (pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12).toString('base64');
    const provider = new MockProvider('telnyx');
    const manager = new CallManager({
      provider,
      store: new CallStore(join(root, 'early.jsonl')),
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: async () => 'Dzień dobry',
      now: () => NOW,
      newId: () => 'call-1',
    });
    const answered = JSON.stringify({ data: { event_type: 'call.answered', payload: { call_control_id: 'mock-call-1' } } });
    const timestamp = String(NOW_SECONDS);
    const headers = {
      'telnyx-timestamp': timestamp,
      'telnyx-signature-ed25519': sign(null, Buffer.from(`${timestamp}|${answered}`), pair.privateKey).toString('base64'),
    };
    const place = provider.initiate.bind(provider);
    provider.initiate = async (request) => {
      const placed = await place(request);
      const deps = { manager, provider, publicKey, language: 'pl-PL', now: () => NOW };
      expect(await handleTelnyxWebhook(deps, { target: '/voice/telnyx?callId=call-1', headers }, answered)).toMatchObject({ status: 200 });
      return placed;
    };
    expect(await manager.initiate({ to: '+48500000000', task: 'umów wizytę' })).toMatchObject({ state: 'answered', providerCallId: 'mock-call-1' });
    // The line is spoken after the webhook is answered.
    await vi.waitFor(() => expect(provider.calls.get('mock-call-1')?.said).toEqual(['Dzień dobry']));
  });

  it('hangs up the call when the opening turn fails', async () => {
    const pair = generateKeyPairSync('ed25519');
    const publicKey = (pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12).toString('base64');
    const provider = new MockProvider('telnyx');
    const manager = new CallManager({
      provider,
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: async () => { throw new Error('no reply'); },
      now: () => NOW,
      newId: () => 'call-1',
    });
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    const answered = JSON.stringify({ data: { event_type: 'call.answered', payload: { call_control_id: 'mock-call-1' } } });
    const timestamp = String(NOW_SECONDS);
    const headers = {
      'telnyx-timestamp': timestamp,
      'telnyx-signature-ed25519': sign(null, Buffer.from(`${timestamp}|${answered}`), pair.privateKey).toString('base64'),
    };
    const deps = { manager, provider, publicKey, language: 'pl-PL', now: () => NOW };
    const result = await handleTelnyxWebhook(deps, { target: '/voice/telnyx?callId=call-1', headers }, answered);
    expect(result.status).toBe(200);
    // The turn runs after the webhook is answered.
    await vi.waitFor(() => expect(manager.get('call-1')).toMatchObject({ state: 'failed', failure: 'turn: no reply', hungUp: true }));
    expect(provider.calls.get('mock-call-1')?.hungUp).toBe(true);
  });
});

describe('Plivo signature V3', () => {
  it('signs the URL, the sorted POST parameters and the nonce, with HMAC-SHA256 in base64', () => {
    const url = 'https://example.com/abcd?foo=bar';
    const expected = createHmac('sha256', 'plivo-token')
      .update('https://example.com/abcd?foo=bar.CallUUIDu1To+1.n0')
      .digest('base64');
    expect(plivoSignature('plivo-token', url, 'n0', { To: '+1', CallUUID: 'u1' })).toBe(expected);
  });

  it('signs a GET (no parameters) as the URL, a dot and the nonce', () => {
    const expected = createHmac('sha256', 'plivo-token').update('https://example.com/abcd.n0').digest('base64');
    expect(plivoSignature('plivo-token', 'https://example.com/abcd', 'n0', undefined)).toBe(expected);
  });

  it('accepts a header that lists several signatures, and refuses a missing nonce', () => {
    const url = 'https://example.com/abcd';
    const good = plivoSignature('plivo-token', url, 'n0', { To: '+1' });
    expect(verifyPlivoSignature('plivo-token', url, 'n0', { To: '+1' }, `other,${good}`)).toBe(true);
    expect(verifyPlivoSignature('plivo-token', url, undefined, { To: '+1' }, good)).toBe(false);
    expect(verifyPlivoSignature('plivo-token', url, 'n0', { To: '+2' }, good)).toBe(false);
  });
});

describe('Plivo answer webhook', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-plivo-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('refuses a bad signature, then speaks the opening line and binds the call UUID', async () => {
    const provider = new MockProvider('plivo');
    const manager = new CallManager({
      provider,
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: async () => 'Witam',
      now: () => NOW,
      newId: () => 'call-1',
    });
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    const deps = { manager, authToken: 'plivo-token', publicBaseUrl: 'https://voice.example.com', language: 'pl-PL' };
    const target = '/voice/plivo?callId=call-1';
    const params = { CallUUID: 'u1', Event: 'StartApp' };
    const url = `https://voice.example.com${target}`;

    const refused = await handlePlivoWebhook(deps, { target, headers: { 'x-plivo-signature-v3-nonce': 'n1', 'x-plivo-signature-v3': 'bad' } }, params);
    expect(refused.status).toBe(403);

    const signature = plivoSignature('plivo-token', url, 'n1', params);
    const result = await handlePlivoWebhook(deps, { target, headers: { 'x-plivo-signature-v3-nonce': 'n1', 'x-plivo-signature-v3': signature } }, params);
    expect(result.status).toBe(200);
    expect(result.body).toContain('<Speak language="pl-PL">Witam</Speak>');
    expect(manager.get('call-1')).toMatchObject({ state: 'answered', providerCallId: 'u1' });
  });

  it('builds the REST calls of the provider from the account settings', async () => {
    const requests: Array<{ url: string; method: string | undefined }> = [];
    const provider = new PlivoProvider({
      authId: 'MA1',
      authToken: 'plivo-token',
      from: '+48500000001',
      publicBaseUrl: 'https://voice.example.com',
      language: 'pl-PL',
      apiBase: 'https://api.test',
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), method: init?.method });
        return new Response(JSON.stringify({ request_uuid: 'req-1' }), { status: 202 });
      }) as typeof fetch,
    });
    const placed = await provider.initiate({ callId: 'call-1', to: '+48500000000' });
    expect(placed.providerCallId).toBe('req-1');
    expect(requests[0]).toEqual({ url: 'https://api.test/v1/Account/MA1/Call/', method: 'POST' });
    await provider.hangup({ callId: 'call-1', providerCallId: 'u1' });
    expect(requests[1]).toEqual({ url: 'https://api.test/v1/Account/MA1/Call/u1/', method: 'DELETE' });
  });
});
