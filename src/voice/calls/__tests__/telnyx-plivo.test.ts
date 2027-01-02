import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallManager, CallStore, MockProvider, type CallProvider } from '../core.js';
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
    const deps = { manager, publicKey, language: 'pl-PL', now: () => NOW };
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
    const deps = { manager, publicKey, language: 'pl-PL', now: () => NOW };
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
      const deps = { manager, publicKey, language: 'pl-PL', now: () => NOW };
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
    const deps = { manager, publicKey, language: 'pl-PL', now: () => NOW };
    const result = await handleTelnyxWebhook(deps, { target: '/voice/telnyx?callId=call-1', headers }, answered);
    expect(result.status).toBe(200);
    // The turn runs after the webhook is answered.
    await vi.waitFor(() => expect(manager.get('call-1')).toMatchObject({ state: 'failed', failure: 'turn: no reply', hungUp: true }));
    expect(provider.calls.get('mock-call-1')?.hungUp).toBe(true);
  });

  // The reply that placed the call is lost after Telnyx placed it: the record ends failed without its id, and the answer comes later.
  async function endedWithoutId(store: string, failHangup = false) {
    const pair = generateKeyPairSync('ed25519');
    const publicKey = (pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12).toString('base64');
    const provider = new MockProvider('telnyx');
    const placeCall = provider.initiate.bind(provider);
    provider.initiate = async (request) => {
      await placeCall(request);
      throw new Error('reply lost');
    };
    const hangUpCall = provider.hangup.bind(provider);
    let failing = failHangup;
    provider.hangup = async (target) => {
      if (failing) throw new Error('telnyx request failed with HTTP 500');
      await hangUpCall(target);
    };
    const manager = new CallManager({
      provider,
      store: new CallStore(join(root, store)),
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: async () => 'Witam',
      now: () => NOW,
      newId: () => 'call-1',
    });
    await expect(manager.initiate({ to: '+48500000000', task: 'umów wizytę' })).rejects.toThrow('initiate: reply lost (call call-1)');
    const answered = JSON.stringify({ data: { event_type: 'call.answered', payload: { call_control_id: 'mock-call-1' } } });
    const timestamp = String(NOW_SECONDS);
    const headers = {
      'telnyx-timestamp': timestamp,
      'telnyx-signature-ed25519': sign(null, Buffer.from(`${timestamp}|${answered}`), pair.privateKey).toString('base64'),
    };
    const deps = { manager, publicKey, language: 'pl-PL', now: () => NOW };
    const result = await handleTelnyxWebhook(deps, { target: '/voice/telnyx?callId=call-1', headers }, answered);
    expect(result.status).toBe(200);
    return {
      manager,
      provider,
      setFailing: (value: boolean) => {
        failing = value;
      },
    };
  }

  it('hangs up the leg that answers after its call ended, and records the hangup', async () => {
    const { manager, provider } = await endedWithoutId('ended.jsonl');
    await vi.waitFor(() => expect(manager.get('call-1')).toMatchObject({ state: 'failed', providerCallId: 'mock-call-1', hungUp: true }));
    expect(provider.calls.get('mock-call-1')?.hungUp).toBe(true);
  });

  it('keeps the leg id when the hangup fails, so end_call can hang the leg up again', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { manager, provider, setFailing } = await endedWithoutId('ended-retry.jsonl', true);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('call call-1: hangup failed (telnyx request failed with HTTP 500)')));
    // The process log names the call and the reason, never the callee's number.
    expect(log.mock.calls.flat().join('\n')).not.toContain('+48500000000');
    log.mockRestore();
    await vi.waitFor(() => expect(manager.get('call-1').providerCallId).toBe('mock-call-1'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(manager.get('call-1')).toMatchObject({ state: 'failed', providerCallId: 'mock-call-1' });
    expect(manager.get('call-1').hungUp).toBeUndefined();

    setFailing(false);
    await manager.end('call-1');
    expect(manager.get('call-1')).toMatchObject({ state: 'failed', hungUp: true });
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
    // Plivo hangs up at the end of the instructions, so a wait must follow the opening line.
    expect(result.body).toContain('<Speak language="pl-PL">Witam</Speak><Wait length="14400"/></Response>');
    expect(manager.get('call-1')).toMatchObject({ state: 'answered', providerCallId: 'u1' });

    // Plivo can send the same callback again. The call stays open and the line is not repeated.
    const again = await handlePlivoWebhook(deps, { target, headers: { 'x-plivo-signature-v3-nonce': 'n1', 'x-plivo-signature-v3': signature } }, params);
    expect(again.body).toContain('<Response><Wait length="14400"/></Response>');
  });

  it.each([
    ['completed', { state: 'completed', hungUp: true }],
    ['busy', { state: 'failed', failure: 'provider: busy', hungUp: true }],
    ['timeout', { state: 'failed', failure: 'provider: timeout', hungUp: true }],
    [undefined, { state: 'completed', hungUp: true }],
  ])('ends the record when Plivo reports the hangup as %s', async (status, expected) => {
    const manager = new CallManager({
      provider: new MockProvider('plivo'),
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'none',
      staleCallReaperSeconds: 600,
      consult: async () => '',
      now: () => NOW,
      newId: () => 'call-1',
    });
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    const deps = { manager, authToken: 'plivo-token', publicBaseUrl: 'https://voice.example.com', language: 'pl-PL' };
    const target = '/voice/plivo?callId=call-1';
    const params = { CallUUID: 'u1', Event: 'Hangup', ...(status === undefined ? {} : { CallStatus: status }) };
    const signature = plivoSignature('plivo-token', `https://voice.example.com${target}`, 'n1', params);
    const result = await handlePlivoWebhook(deps, { target, headers: { 'x-plivo-signature-v3-nonce': 'n1', 'x-plivo-signature-v3': signature } }, params);
    expect(result).toEqual({ status: 200 });
    expect(manager.get('call-1')).toMatchObject(expected);
  });

  it('builds the REST calls of the provider from the account settings', async () => {
    const requests: Array<{ url: string; method: string | undefined }> = [];
    const bodies: unknown[] = [];
    const provider = new PlivoProvider({
      authId: 'MA1',
      authToken: 'plivo-token',
      from: '+48500000001',
      publicBaseUrl: 'https://voice.example.com',
      language: 'pl-PL',
      apiBase: 'https://api.test',
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), method: init?.method });
        bodies.push(init?.body === undefined ? undefined : JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ request_uuid: 'req-1' }), { status: 202 });
      }) as typeof fetch,
    });
    const placed = await provider.initiate({ callId: 'call-1', to: '+48500000000' });
    expect(placed.providerCallId).toBe('request:req-1');
    expect(requests[0]).toEqual({ url: 'https://api.test/v1/Account/MA1/Call/', method: 'POST' });
    const webhook = 'https://voice.example.com/voice/plivo?callId=call-1';
    expect(bodies[0]).toMatchObject({ answer_url: webhook, answer_method: 'POST', hangup_url: webhook, hangup_method: 'POST' });
    await provider.hangup({ callId: 'call-1', providerCallId: 'u1' });
    expect(requests[1]).toEqual({ url: 'https://api.test/v1/Account/MA1/Call/u1/', method: 'DELETE' });
    // A call still ringing is cancelled by its request; the prefix stays out of the address.
    await provider.hangup({ callId: 'call-1', providerCallId: 'request:req-1' });
    expect(requests[2]).toEqual({ url: 'https://api.test/v1/Account/MA1/Request/req-1/', method: 'DELETE' });
    // A request names no call yet, so a line cannot be spoken on it and no REST call is made.
    await expect(provider.say({ callId: 'call-1', providerCallId: 'request:req-1' }, 'Witam')).rejects.toThrow('not answered yet');
    expect(requests).toHaveLength(3);
  });
});

describe('Plivo call ids across a restart', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-plivo-ids-')));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('cancels the request of a call placed by an earlier process, read from the store', async () => {
    const requests: Array<{ url: string; method: string | undefined }> = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method });
      return new Response(JSON.stringify({ request_uuid: 'req-1' }), { status: 202 });
    }) as typeof fetch;
    const settings = {
      authId: 'MA1',
      authToken: 'plivo-token',
      from: '+48500000001',
      publicBaseUrl: 'https://voice.example.com',
      language: 'pl-PL',
      apiBase: 'https://api.test',
      fetchFn,
    };
    const placing = new CallManager({
      provider: new PlivoProvider(settings),
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'none',
      staleCallReaperSeconds: 600,
      consult: async () => '',
      now: () => NOW,
      newId: () => 'call-1',
    });
    await placing.initiate({ to: '+48500000000', task: 'umów wizytę' });
    expect(placing.get('call-1').providerCallId).toBe('request:req-1');

    // A later process reads the same store and ends the call that is still ringing.
    const later = new CallManager({
      provider: new PlivoProvider(settings),
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'none',
      staleCallReaperSeconds: 600,
      consult: async () => '',
      now: () => NOW,
      newId: () => 'call-2',
    });
    await later.end('call-1');
    expect(requests).toEqual([
      { url: 'https://api.test/v1/Account/MA1/Call/', method: 'POST' },
      { url: 'https://api.test/v1/Account/MA1/Request/req-1/', method: 'DELETE' },
    ]);
    expect(later.get('call-1')).toMatchObject({ state: 'completed', hungUp: true });
  });
});

describe('Ending a call whose id changes during the hangup', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-call-end-')));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('hangs up the request and the call UUID that the answer webhook binds while the request is cancelled', async () => {
    const requests: Array<{ url: string; method: string | undefined }> = [];
    const target = '/voice/plivo?callId=call-1';
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method });
      if (init?.method === 'POST') return new Response(JSON.stringify({ request_uuid: 'req-1' }), { status: 202 });
      if (String(url).includes('/Request/')) {
        // The call is answered while its request is cancelled: the answer webhook binds the call UUID u1.
        const params = { CallUUID: 'u1' };
        const signature = plivoSignature('plivo-token', `https://voice.example.com${target}`, 'n1', params);
        const answered = await handlePlivoWebhook(
          { manager, authToken: 'plivo-token', publicBaseUrl: 'https://voice.example.com', language: 'pl-PL' },
          { target, headers: { 'x-plivo-signature-v3-nonce': 'n1', 'x-plivo-signature-v3': signature } },
          params,
        );
        expect(answered.status).toBe(200);
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const manager: CallManager = new CallManager({
      provider: new PlivoProvider({
        authId: 'MA1',
        authToken: 'plivo-token',
        from: '+48500000001',
        publicBaseUrl: 'https://voice.example.com',
        language: 'pl-PL',
        apiBase: 'https://api.test',
        fetchFn,
      }),
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'none',
      staleCallReaperSeconds: 600,
      consult: async () => '',
      now: () => NOW,
      newId: () => 'call-1',
    });
    await manager.initiate({ to: '+48500000000', task: 'book an appointment' });

    await manager.end('call-1');
    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ['POST', 'https://api.test/v1/Account/MA1/Call/'],
      ['DELETE', 'https://api.test/v1/Account/MA1/Request/req-1/'],
      ['DELETE', 'https://api.test/v1/Account/MA1/Call/u1/'],
    ]);
    expect(manager.get('call-1')).toMatchObject({ state: 'completed', hungUp: true, providerCallId: 'u1' });
  });

  it('hangs up the call UUID that the webhook binds when the request cancel fails with 404', async () => {
    const requests: Array<{ url: string; method: string | undefined }> = [];
    const target = '/voice/plivo?callId=call-1';
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), method: init?.method });
      if (init?.method === 'POST') return new Response(JSON.stringify({ request_uuid: 'req-1' }), { status: 202 });
      if (String(url).includes('/Request/')) {
        // The request is already gone: the answer webhook binds the call UUID u1, then the cancel is refused.
        const params = { CallUUID: 'u1' };
        const signature = plivoSignature('plivo-token', `https://voice.example.com${target}`, 'n1', params);
        const answered = await handlePlivoWebhook(
          { manager, authToken: 'plivo-token', publicBaseUrl: 'https://voice.example.com', language: 'pl-PL' },
          { target, headers: { 'x-plivo-signature-v3-nonce': 'n1', 'x-plivo-signature-v3': signature } },
          params,
        );
        expect(answered.status).toBe(200);
        return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const manager: CallManager = new CallManager({
      provider: new PlivoProvider({
        authId: 'MA1',
        authToken: 'plivo-token',
        from: '+48500000001',
        publicBaseUrl: 'https://voice.example.com',
        language: 'pl-PL',
        apiBase: 'https://api.test',
        fetchFn,
      }),
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'none',
      staleCallReaperSeconds: 600,
      consult: async () => '',
      now: () => NOW,
      newId: () => 'call-1',
    });
    await manager.initiate({ to: '+48500000000', task: 'book an appointment' });

    await manager.end('call-1');
    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ['POST', 'https://api.test/v1/Account/MA1/Call/'],
      ['DELETE', 'https://api.test/v1/Account/MA1/Request/req-1/'],
      ['DELETE', 'https://api.test/v1/Account/MA1/Call/u1/'],
    ]);
    expect(manager.get('call-1')).toMatchObject({ state: 'completed', hungUp: true, providerCallId: 'u1' });
  });

  it('rethrows a failed hangup when the webhook binds no new id', async () => {
    const provider: CallProvider = {
      name: 'twilio',
      initiate: async () => ({ providerCallId: 'CA1' }),
      hangup: async () => {
        throw new Error('twilio request failed with HTTP 404');
      },
      say: async () => {},
    };
    const manager = new CallManager({
      provider,
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'none',
      staleCallReaperSeconds: 600,
      consult: async () => '',
      now: () => NOW,
      newId: () => 'call-1',
    });
    await manager.initiate({ to: '+48500000000', task: 'book an appointment' });

    await expect(manager.end('call-1')).rejects.toThrow('HTTP 404');
    expect(manager.get('call-1')).toMatchObject({ providerCallId: 'CA1' });
    expect(manager.get('call-1').hungUp).toBeFalsy();
  });

  it('ends the call without an error when the webhook records the hangup while the failed request runs', async () => {
    const provider: CallProvider = {
      name: 'twilio',
      initiate: async () => ({ providerCallId: 'CA1' }),
      hangup: async () => {
        // The Hangup webhook records the end of the call, then the hangup request is refused.
        manager.setState('call-1', 'completed', { hungUp: true });
        throw new Error('twilio request failed with HTTP 404');
      },
      say: async () => {},
    };
    const manager: CallManager = new CallManager({
      provider,
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'none',
      staleCallReaperSeconds: 600,
      consult: async () => '',
      now: () => NOW,
      newId: () => 'call-1',
    });
    await manager.initiate({ to: '+48500000000', task: 'book an appointment' });

    await expect(manager.end('call-1')).resolves.toMatchObject({ state: 'completed', hungUp: true });
    expect(manager.get('call-1')).toMatchObject({ state: 'completed', hungUp: true, providerCallId: 'CA1' });
  });

  it('hangs up a call once when the webhook binds the id the call already has', async () => {
    const hangups: string[] = [];
    const provider: CallProvider = {
      name: 'twilio',
      initiate: async () => ({ providerCallId: 'CA1' }),
      hangup: async (target) => {
        hangups.push(target.providerCallId);
        // The webhook reports the same call SID while the hangup runs.
        manager.setState('call-1', 'answered', { providerCallId: 'CA1' });
      },
      say: async () => {},
    };
    const manager = new CallManager({
      provider,
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'none',
      staleCallReaperSeconds: 600,
      consult: async () => '',
      now: () => NOW,
      newId: () => 'call-1',
    });
    await manager.initiate({ to: '+48500000000', task: 'book an appointment' });

    await manager.end('call-1');
    expect(hangups).toEqual(['CA1']);
    expect(manager.get('call-1')).toMatchObject({ state: 'completed', hungUp: true, providerCallId: 'CA1' });
  });
});
