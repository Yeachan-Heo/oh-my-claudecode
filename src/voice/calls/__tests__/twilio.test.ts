import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallManager, CallStore, MockProvider, type CallRecord } from '../core.js';
import { consultTurn } from '../turn.js';
import { TwilioProvider, gatherTwiml, handleTwilioWebhook, mediaUrl, verifyTwilioSignature, xmlEscape } from '../twilio.js';

const PUBLIC = 'https://voice.example.com';
const TOKEN = 'twilio-test-token';

/** The Twilio rule written out: the URL, then each POST parameter's name and value, sorted by name, HMAC-SHA1, base64. */
function twilioHeader(url: string, params: Record<string, string>, token = TOKEN): string {
  const data = url + Object.keys(params).sort().map((key) => key + params[key]).join('');
  return createHmac('sha1', token).update(data).digest('base64');
}

// A stand-in for the claude CLI: it prints the reply in FAKE_CLAUDE_REPLY.
const FAKE_CLAUDE = `#!/bin/sh
cat > /dev/null
printf '%s' "$FAKE_CLAUDE_REPLY"
`;

describe('Twilio classic voice', () => {
  let root: string;
  let bin: string;
  let savedPath: string | undefined;
  let manager: CallManager;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'omc-twilio-'));
    bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'claude'), FAKE_CLAUDE);
    chmodSync(join(bin, 'claude'), 0o755);
    savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath ?? ''}`;
    process.env.FAKE_CLAUDE_REPLY = '{"spoken":"Witam"}';
    manager = new CallManager({
      provider: new MockProvider('twilio'),
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: (input) => consultTurn(input),
      newId: () => 'call-1',
    });
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    delete process.env.FAKE_CLAUDE_REPLY;
    rmSync(root, { recursive: true, force: true });
  });

  const webhook = (params: Record<string, string>, target = '/voice/twilio?callId=call-1', signature?: string) =>
    handleTwilioWebhook(
      { manager, authToken: TOKEN, publicBaseUrl: PUBLIC, language: 'pl-PL' },
      { target, headers: { 'x-twilio-signature': signature ?? twilioHeader(PUBLIC + target, params) } },
      params,
    );

  it.each(['classic', 'realtime'] as const)('can hang up a %s call that was answered before the reply that places it was lost', async (mode) => {
    const early = new MockProvider('twilio');
    const calls = new CallManager({
      provider: early,
      store: new CallStore(join(root, `early-${mode}.jsonl`)),
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: async () => 'Halo',
      newId: () => 'call-3',
    });
    const place = early.initiate.bind(early);
    early.initiate = async (request) => {
      const { providerCallId } = await place(request);
      const target = '/voice/twilio?callId=call-3';
      const params = { CallSid: providerCallId };
      const deps = { manager: calls, authToken: TOKEN, publicBaseUrl: PUBLIC, language: 'pl-PL' };
      const answer = await handleTwilioWebhook(deps, { target, headers: { 'x-twilio-signature': twilioHeader(PUBLIC + target, params) } }, params);
      expect(answer.status).toBe(200);
      throw new Error('timeout');
    };
    expect(await calls.initiate({ to: '+48500000000', task: 'umów wizytę', mode })).toMatchObject({ state: 'answered', providerCallId: 'mock-call-3' });
    await calls.end('call-3');
    expect(early.calls.get('mock-call-3')?.hungUp).toBe(true);
  });

  it.each([
    ['completed', { state: 'completed', hungUp: true }],
    ['no-answer', { state: 'failed', failure: 'no-answer', hungUp: true }],
  ])('ends the record without a turn when Twilio reports the call as %s', async (CallStatus, expected) => {
    await manager.initiate({ to: '+48500000000', task: 'umów wizytę' });
    if (CallStatus === 'completed') await webhook({ CallSid: 'CA1', CallStatus: 'in-progress' });
    const turns = manager.get('call-1').transcript.length;
    expect(await webhook({ CallSid: 'CA1', CallStatus, SpeechResult: 'Halo' })).toEqual({ status: 200 });
    expect(manager.get('call-1')).toMatchObject(expected);
    expect(manager.get('call-1').transcript).toHaveLength(turns);
  });

  it('computes the signature over the URL and the sorted parameters, and compares it in constant time', () => {
    const params = { To: '+48500000000', CallSid: 'CA1', Digits: '1' };
    const url = `${PUBLIC}/voice/twilio?callId=call-1`;
    const header = twilioHeader(url, params);
    expect(verifyTwilioSignature(TOKEN, url, params, header)).toBe(true);
    expect(verifyTwilioSignature('other-token', url, params, header)).toBe(false);
    expect(verifyTwilioSignature(TOKEN, url, { ...params, Digits: '2' }, header)).toBe(false);
    expect(verifyTwilioSignature(TOKEN, url, params, undefined)).toBe(false);
  });

  it('refuses a bad signature with 403 and reads nothing from the call', async () => {
    const result = await webhook({ SpeechResult: 'Dzień dobry' }, '/voice/twilio?callId=call-1', 'bad');
    expect(result.status).toBe(403);
    expect(manager.get('call-1').transcript).toEqual([]);
  });

  it('answers 404 for a missing or unknown call', async () => {
    expect((await webhook({}, '/voice/twilio')).status).toBe(404);
    expect((await webhook({}, '/voice/twilio?callId=other')).status).toBe(404);
  });

  it('answers the call with the agent opening line and a gather that listens for speech', async () => {
    const result = await webhook({ CallStatus: 'in-progress' });
    expect(result.status).toBe(200);
    expect(result.contentType).toBe('text/xml');
    expect(result.body).toContain('<Say>Witam</Say>');
    expect(result.body).toContain('input="speech"');
    expect(result.body).toMatch(/action="https:\/\/voice\.example\.com\/voice\/twilio\?callId=call-1&amp;delivery=[^"]+"/);
    expect(manager.get('call-1').state).toBe('answered');
  });

  it('runs one turn for a gathered speech result and speaks the line it returns', async () => {
    const result = await webhook({ SpeechResult: 'Dzień dobry', CallStatus: 'in-progress' });
    expect(result.body).toContain('<Say>Witam</Say>');
    expect(manager.get('call-1').transcript.map((line) => `${line.who}:${line.text}`)).toEqual([
      'callee:Dzień dobry',
      'agent:Witam',
    ]);
  });

  it('gives every copy of a request the first response, during the turn and after it', async () => {
    let lines = 0;
    const calls = new CallManager({
      provider: new MockProvider('twilio'),
      store: new CallStore(join(root, 'copies.jsonl')),
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return `Linia ${(lines += 1)}`;
      },
      newId: () => 'call-1',
    });
    await calls.initiate({ to: '+48500000000', task: 'umów wizytę' });
    const send = (target: string, params: Record<string, string>) =>
      handleTwilioWebhook(
        { manager: calls, authToken: TOKEN, publicBaseUrl: PUBLIC, language: 'pl-PL' },
        { target, headers: { 'x-twilio-signature': twilioHeader(PUBLIC + target, params) } },
        params,
      );
    const actionOf = (body: string | undefined) => (/action="([^"]+)"/.exec(body ?? '')?.[1] ?? '').replace(/&amp;/g, '&').slice(PUBLIC.length);
    const copies = async (target: string, params: Record<string, string>) => {
      const [first, second] = await Promise.all([send(target, params), send(target, params)]);
      expect(second).toEqual(first);
      expect(await send(target, params)).toEqual(first);
      return first.body;
    };

    const opening = await copies('/voice/twilio?callId=call-1', { CallSid: 'CA1', CallStatus: 'in-progress' });
    expect(opening).toContain('<Say>Linia 1</Say>');
    const said = { CallSid: 'CA1', CallStatus: 'in-progress', SpeechResult: 'tak' };
    const second = await copies(actionOf(opening), said);
    expect(second).toContain('<Say>Linia 2</Say>');
    // The same words in the next Gather are a new turn.
    expect(await copies(actionOf(second), said)).toContain('<Say>Linia 3</Say>');
    expect(calls.get('call-1').transcript.map((line) => `${line.who}:${line.text}`)).toEqual([
      'agent:Linia 1', 'callee:tak', 'agent:Linia 2', 'callee:tak', 'agent:Linia 3',
    ]);
  });

  it('keeps the latest 64 responses and forgets the oldest one', async () => {
    const deps = { manager, authToken: TOKEN, publicBaseUrl: PUBLIC, language: 'pl-PL' };
    const params = { CallSid: 'CA1', CallStatus: 'in-progress' };
    const send = (n: number) => {
      const target = `/voice/twilio?callId=call-1&delivery=${n}`;
      return handleTwilioWebhook(deps, { target, headers: { 'x-twilio-signature': twilioHeader(PUBLIC + target, params) } }, params);
    };
    // Every response names a fresh delivery address, so an equal body is a replayed one.
    const bodies: Array<string | undefined> = [];
    for (let n = 0; n <= 64; n += 1) bodies.push((await send(n)).body);
    const lines = manager.get('call-1').transcript.length;
    expect((await send(1)).body).toBe(bodies[1]);
    expect((await send(64)).body).toBe(bodies[64]);
    expect((await send(0)).body).not.toBe(bodies[0]);
    expect(manager.get('call-1').transcript).toHaveLength(lines);
  });

  it('answers a retried delivery again after the first attempt threw', async () => {
    const deps = { manager, authToken: TOKEN, publicBaseUrl: PUBLIC, language: 'pl-PL' };
    const params = { CallSid: 'CA1', CallStatus: 'in-progress' };
    const target = '/voice/twilio?callId=call-1';
    const send = () => handleTwilioWebhook(deps, { target, headers: { 'x-twilio-signature': twilioHeader(PUBLIC + target, params) } }, params);
    const record = manager.get('call-1');
    // The first read is the webhook's own check; the second one starts the turn.
    const get = vi.spyOn(manager, 'get').mockReturnValueOnce(record).mockImplementationOnce(() => { throw new Error('store is busy'); });
    await expect(send()).rejects.toThrow('store is busy');
    get.mockRestore();
    expect((await send()).body).toContain('<Say>Witam</Say>');
  });

  it('listens without speaking when the policy is none', async () => {
    const quiet = new CallManager({
      provider: new MockProvider('twilio'),
      store: new CallStore(join(root, 'quiet.jsonl')),
      defaultPolicy: 'none',
      staleCallReaperSeconds: 600,
      consult: (input) => consultTurn(input),
      newId: () => 'call-2',
    });
    await quiet.initiate({ to: '+48500000000', task: 'umów wizytę' });
    const result = await handleTwilioWebhook(
      { manager: quiet, authToken: TOKEN, publicBaseUrl: PUBLIC, language: 'pl-PL' },
      { target: '/voice/twilio?callId=call-2', headers: { 'x-twilio-signature': twilioHeader(`${PUBLIC}/voice/twilio?callId=call-2`, { SpeechResult: 'Halo' }) } },
      { SpeechResult: 'Halo' },
    );
    expect(result.body).not.toContain('<Say>');
    expect(result.body).toContain('<Gather');
  });

  it('ends the call with failed:turn when the agent reply is not the contract', async () => {
    process.env.FAKE_CLAUDE_REPLY = 'nie wiem';
    const result = await webhook({ SpeechResult: 'Dzień dobry' });
    expect(result.body).toContain('<Hangup/>');
    const record: CallRecord = manager.get('call-1');
    expect(record.state).toBe('failed');
    expect(record.failure).toMatch(/^turn: the reply has no JSON object/);
    // The TwiML above already hangs up.
    expect(record.hungUp).toBe(true);
  });

  it('builds the TwiML with escaped text and a wss address for the media stream', () => {
    expect(xmlEscape(`a<b>&"'`)).toBe('a&lt;b&gt;&amp;&quot;&apos;');
    expect(gatherTwiml('https://x/y', 'pl-PL', '')).toContain('actionOnEmptyResult="true"');
    expect(gatherTwiml('https://x/y?a=1&b=2', 'pl-PL', '')).toContain('action="https://x/y?a=1&amp;b=2"');
    expect(mediaUrl('https://voice.example.com', 'abc')).toBe('wss://voice.example.com/voice/media/abc');
  });
});

describe('TwilioProvider REST calls', () => {
  it('places a call with basic auth, the answer address and the caller ID', async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const provider = new TwilioProvider({
      accountSid: 'AC123',
      authToken: TOKEN,
      from: '+48500000001',
      publicBaseUrl: PUBLIC,
      language: 'pl-PL',
      apiBase: 'https://api.test',
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(url), init: init ?? {} });
        return new Response(JSON.stringify({ sid: 'CA999' }), { status: 201 });
      }) as typeof fetch,
    });
    const placed = await provider.initiate({ callId: 'call-1', to: '+48500000000' });
    expect(placed.providerCallId).toBe('CA999');
    expect(requests[0].url).toBe('https://api.test/2010-04-01/Accounts/AC123/Calls.json');
    const headers = requests[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Basic ${Buffer.from(`AC123:${TOKEN}`).toString('base64')}`);
    const form = new URLSearchParams(String(requests[0].init.body));
    expect(form.get('To')).toBe('+48500000000');
    expect(form.get('From')).toBe('+48500000001');
    expect(form.get('Url')).toBe('https://voice.example.com/voice/twilio?callId=call-1');
  });

  it('reports a failed request by its status, without the credentials', async () => {
    const provider = new TwilioProvider({
      accountSid: 'AC123',
      authToken: TOKEN,
      from: '+48500000001',
      publicBaseUrl: PUBLIC,
      language: 'pl-PL',
      apiBase: 'https://api.test',
      fetchFn: (async () => new Response('denied', { status: 401 })) as typeof fetch,
    });
    const failure = await provider.hangup({ callId: 'call-1', providerCallId: 'CA999' }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('twilio request failed with HTTP 401');
    expect((failure as Error).message).not.toContain(TOKEN);
  });
});
