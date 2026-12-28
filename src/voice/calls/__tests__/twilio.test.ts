import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallManager, CallStore, MockProvider, type CallRecord, type LiveRest } from '../core.js';
import { consultTurn } from '../turn.js';
import {
  TwilioProvider,
  gatherTwiml,
  OwnerCallback,
  handleTwilioWebhook,
  liveStreamTwiml,
  mediaUrl,
  relayTwiml,
  relayUrl,
  streamUrl,
  twilioRelayActionPath,
  verifyTwilioSignature,
  xmlEscape,
} from '../twilio.js';

const PUBLIC = 'https://voice.example.com';
const TOKEN = 'twilio-test-token';

/** The Twilio rule written out: the URL, then each POST parameter's name and value, sorted by name, HMAC-SHA1, base64. */
function twilioHeader(url: string, params: Record<string, string>, token = TOKEN): string {
  const data = url + Object.keys(params).sort().map((key) => key + params[key]).join('');
  return createHmac('sha1', token).update(data).digest('base64');
}

describe('owner callback', () => {
  // Made-up numbers only.
  const OWNER = '+48500000001';
  const OTHER = '+48500000002';
  const TWILIO = '+48500000000';
  const TARGET = '/voice/twilio';
  const BUSY = '<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/></Response>';
  let root: string;
  let clock: number;
  let ids: number;
  let provider: MockProvider;
  let manager: CallManager;
  let callback: OwnerCallback;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-owner-callback-'));
    clock = 1_000_000_000_000;
    ids = 0;
    provider = new MockProvider('twilio');
    manager = new CallManager({
      provider,
      store: new CallStore(join(root, 'calls.jsonl')),
      from: TWILIO,
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: (input) => consultTurn(input),
      now: () => clock,
      newId: () => `call-${++ids}`,
    });
    callback = new OwnerCallback(manager, OWNER, {
      twilioNumber: TWILIO,
      policy: 'safe-read-only',
      mode: 'classic',
      now: () => clock,
      delayMs: 0,
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const inbound = (params: Record<string, string>, signature?: string) =>
    handleTwilioWebhook(
      { manager, authToken: TOKEN, publicBaseUrl: PUBLIC, language: 'pl-PL', ownerCallback: callback },
      { target: TARGET, headers: { 'x-twilio-signature': signature ?? twilioHeader(PUBLIC + TARGET, params) } },
      params,
    );

  /** Lets a placed callback finish its last step, after the record was written. */
  const settle = async (callId: string) => {
    await vi.waitFor(() => expect(manager.get(callId).providerCallId).toBeDefined());
    await new Promise((done) => setTimeout(done, 0));
  };

  /** Waits until the callback records are this many. */
  const placed = (count: number) => vi.waitFor(() => expect(manager.list()).toHaveLength(count));

  /** Gives a callback that should not be placed the time it would need to show up. */
  const tick = () => new Promise((done) => setTimeout(done, 10));

  it('answers the call with a busy reject, then calls the owner back from the Twilio number', async () => {
    const result = await inbound({ From: OWNER, To: TWILIO, CallSid: 'CA1' });
    expect(result.status).toBe(200);
    expect(result.contentType).toBe('text/xml');
    expect(result.body).toBe(BUSY);
    await settle('call-1');
    expect(manager.get('call-1')).toMatchObject({ to: OWNER, policy: 'safe-read-only', mode: 'classic', providerCallId: 'mock-call-1' });
    expect(provider.calls.get('mock-call-1')?.to).toBe(OWNER);
  });

  it('rejects a call from another number, the same busy reject, and places no callback', async () => {
    const result = await inbound({ From: OTHER, To: TWILIO, CallSid: 'CA2' });
    expect(result.body).toBe(BUSY);
    await tick();
    expect(manager.list()).toEqual([]);
  });

  it('rejects a call to another Twilio number, and places no callback', async () => {
    const result = await inbound({ From: OWNER, To: OTHER, CallSid: 'CA3' });
    expect(result.body).toBe(BUSY);
    await tick();
    expect(manager.list()).toEqual([]);
  });

  it('refuses a bad signature with 403 before any decision, and places no callback', async () => {
    const result = await inbound({ From: OWNER, To: TWILIO, CallSid: 'CA4' }, 'bad');
    expect(result.status).toBe(403);
    await tick();
    expect(manager.list()).toEqual([]);
  });

  it('answers 404 to a call without a call id when the owner callback is off', async () => {
    const result = await handleTwilioWebhook(
      { manager, authToken: TOKEN, publicBaseUrl: PUBLIC, language: 'pl-PL' },
      { target: TARGET, headers: { 'x-twilio-signature': twilioHeader(PUBLIC + TARGET, { From: OWNER, To: TWILIO }) } },
      { From: OWNER, To: TWILIO },
    );
    expect(result.status).toBe(404);
    expect(manager.list()).toEqual([]);
  });

  it('holds one callback at a time, and allows the next one only after the 60 s gap', async () => {
    expect((await inbound({ From: OWNER, To: TWILIO, CallSid: 'CA5' })).body).toBe(BUSY);
    await placed(1);
    await settle('call-1');
    // Inside the gap: a second owner call is refused.
    expect((await inbound({ From: OWNER, To: TWILIO, CallSid: 'CA6' })).body).toBe(BUSY);
    await tick();
    expect(manager.list()).toHaveLength(1);
    // 60 s later the first call is still open: the open call of this process blocks, not the gap.
    clock += 60_000;
    expect((await inbound({ From: OWNER, To: TWILIO, CallSid: 'CA7' })).body).toBe(BUSY);
    await tick();
    expect(manager.list()).toHaveLength(1);
    manager.setState('call-1', 'completed');
    // The call is over and 60 s have passed since the callback: the next one is placed.
    expect((await inbound({ From: OWNER, To: TWILIO, CallSid: 'CA8' })).body).toBe(BUSY);
    await placed(2);
  });

  it('an open call of this process blocks callbacks for an hour, and then stops blocking', async () => {
    const placedAt = clock;
    expect((await inbound({ From: OWNER, To: TWILIO, CallSid: 'CA10' })).body).toBe(BUSY);
    await placed(1);
    await settle('call-1');
    // The call was answered and its status never came. The reaper leaves answered calls alone, so only the hour bound can free the line.
    manager.setState('call-1', 'answered');
    clock += 61_000;
    expect((await inbound({ From: OWNER, To: TWILIO, CallSid: 'CA11' })).body).toBe(BUSY);
    await tick();
    expect(manager.list()).toHaveLength(1);
    // An hour after it was placed, the lost open call no longer blocks.
    clock = placedAt + 60 * 60_000;
    expect((await inbound({ From: OWNER, To: TWILIO, CallSid: 'CA12' })).body).toBe(BUSY);
    await placed(2);
  });

  it('a call left open by an earlier process does not block a callback', async () => {
    expect((await inbound({ From: OWNER, To: TWILIO, CallSid: 'CA20' })).body).toBe(BUSY);
    await placed(1);
    await settle('call-1');
    // The status never came: the process ended during the call.
    manager.setState('call-1', 'answered');
    clock += 61_000;
    // A new process: a new manager over the same calls.jsonl and a new callback.
    const restarted = new CallManager({
      provider,
      store: new CallStore(join(root, 'calls.jsonl')),
      from: TWILIO,
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: (input) => consultTurn(input),
      now: () => clock,
      newId: () => 'call-restart',
    });
    const next = new OwnerCallback(restarted, OWNER, {
      twilioNumber: TWILIO,
      policy: 'safe-read-only',
      mode: 'classic',
      now: () => clock,
      delayMs: 0,
    });
    expect(next.answer({ From: OWNER, To: TWILIO, CallSid: 'CA21' }).body).toBe(BUSY);
    await vi.waitFor(() => expect(restarted.list()).toHaveLength(2));
    expect(restarted.get('call-restart').to).toBe(OWNER);
  });

  it('a repeated request with the same CallSid gets the busy reject and places nothing', async () => {
    expect((await inbound({ From: OWNER, To: TWILIO, CallSid: 'CA30' })).body).toBe(BUSY);
    await placed(1);
    await settle('call-1');
    manager.setState('call-1', 'completed');
    clock += 61_000;
    expect((await inbound({ From: OWNER, To: TWILIO, CallSid: 'CA30' })).body).toBe(BUSY);
    await tick();
    expect(manager.list()).toHaveLength(1);
  });

  it('refuses the sixth callback in an hour, with a log line that has no number', async () => {
    for (let n = 1; n <= 5; n += 1) {
      expect((await inbound({ From: OWNER, To: TWILIO, CallSid: `CA-h${n}` })).body).toBe(BUSY);
      await placed(n);
      await settle(`call-${n}`);
      manager.setState(`call-${n}`, 'completed');
      clock += 61_000;
    }
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await inbound({ From: OWNER, To: TWILIO, CallSid: 'CA-h6' })).body).toBe(BUSY);
      await tick();
      expect(manager.list()).toHaveLength(5);
      const text = logged.mock.calls.map((call) => String(call[0])).join('\n');
      expect(text).toContain('the limit of 5 an hour');
      expect(text).not.toContain(OWNER);
    } finally {
      logged.mockRestore();
    }
  });

  it('refuses the twenty-first callback in a day, after four full hours of five', async () => {
    let n = 0;
    for (let hour = 0; hour < 4; hour += 1) {
      for (let k = 0; k < 5; k += 1) {
        n += 1;
        expect((await inbound({ From: OWNER, To: TWILIO, CallSid: `CA-d${n}` })).body).toBe(BUSY);
        await placed(n);
        await settle(`call-${n}`);
        manager.setState(`call-${n}`, 'completed');
        clock += 61_000;
      }
      // The hour is over: none of its calls counts for the hourly limit any more.
      clock += 60 * 60_000;
    }
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await inbound({ From: OWNER, To: TWILIO, CallSid: 'CA-d21' })).body).toBe(BUSY);
      await tick();
      expect(manager.list()).toHaveLength(20);
      const text = logged.mock.calls.map((call) => String(call[0])).join('\n');
      expect(text).toContain('a day');
      expect(text).not.toContain(OWNER);
    } finally {
      logged.mockRestore();
    }
  });

  it('close() cancels a waiting callback: its timer is gone, and nothing is placed', async () => {
    vi.useFakeTimers();
    try {
      const slow = new OwnerCallback(manager, OWNER, {
        twilioNumber: TWILIO,
        policy: 'safe-read-only',
        mode: 'classic',
        now: () => clock,
      });
      expect(slow.answer({ From: OWNER, To: TWILIO, CallSid: 'CA40' }).body).toBe(BUSY);
      expect(vi.getTimerCount()).toBe(1);
      await slow.close();
      expect(vi.getTimerCount()).toBe(0);
      vi.runAllTimers();
      expect(manager.list()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hangs up a callback that close() meets while it is being placed', async () => {
    let release!: () => void;
    const gate = new Promise<void>((open) => {
      release = open;
    });
    const slow = new MockProvider('twilio');
    const initiate = slow.initiate.bind(slow);
    slow.initiate = async (request) => {
      await gate;
      return initiate(request);
    };
    const placing = new CallManager({
      provider: slow,
      store: new CallStore(join(root, 'placing.jsonl')),
      from: TWILIO,
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: (input) => consultTurn(input),
      now: () => clock,
      newId: () => 'call-p',
    });
    const answer = new OwnerCallback(placing, OWNER, { twilioNumber: TWILIO, policy: 'safe-read-only', mode: 'classic', now: () => clock, delayMs: 0 });
    answer.answer({ From: OWNER, To: TWILIO });
    // The record is written before the provider is asked, so the call is being placed when close() runs.
    await vi.waitFor(() => expect(placing.get('call-p').state).toBe('initiated'));
    const closing = answer.close();
    release();
    await closing;
    expect(slow.calls.get('mock-call-p')?.hungUp).toBe(true);
    expect(placing.get('call-p').state).toBe('completed');
  });

  it('refuses a stream callback when external models are disabled: no call is written, and the log has no number', async () => {
    const refused = new OwnerCallback(manager, OWNER, {
      twilioNumber: TWILIO,
      policy: 'safe-read-only',
      mode: 'stream',
      now: () => clock,
      delayMs: 0,
      externalModelsDisabled: () => true,
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(refused.answer({ From: OWNER, To: TWILIO }).body).toBe(BUSY);
      await tick();
      expect(manager.list()).toEqual([]);
      const text = logged.mock.calls.map((call) => String(call[0])).join('\n');
      expect(text).toContain('stream mode needs external models, which are disabled for this project');
      expect(text).not.toContain(OWNER);
    } finally {
      logged.mockRestore();
    }
  });

  it('logs a callback that could not be placed without the owner number, and keeps answering', async () => {
    const broken = new MockProvider('twilio');
    broken.initiate = async () => {
      throw new Error(`twilio refused ${OWNER}`);
    };
    const failing = new CallManager({
      provider: broken,
      store: new CallStore(join(root, 'failing.jsonl')),
      from: TWILIO,
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: (input) => consultTurn(input),
      now: () => clock,
      newId: () => 'call-f',
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const answer = new OwnerCallback(failing, OWNER, { twilioNumber: TWILIO, policy: 'safe-read-only', mode: 'classic', now: () => clock, delayMs: 0 });
      expect(answer.answer({ From: OWNER, To: TWILIO }).body).toBe(BUSY);
      await vi.waitFor(() => expect(logged).toHaveBeenCalled());
      const text = logged.mock.calls.map((call) => String(call[0])).join('\n');
      expect(text).toContain('owner callback not placed');
      expect(text).not.toContain(OWNER);
      expect(failing.get('call-f').state).toBe('failed');
    } finally {
      logged.mockRestore();
    }
  });
});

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
    ['no-answer', { state: 'failed', failure: 'provider: no-answer', hungUp: true }],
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

  it('refuses a status report with a bad signature with 403, and changes nothing', async () => {
    const result = await webhook({ CallStatus: 'completed' }, '/voice/twilio?callId=call-1&event=status', 'bad');
    expect(result.status).toBe(403);
    expect(manager.get('call-1').state).toBe('initiated');
  });

  it('answers 404 for a missing or unknown call', async () => {
    expect((await webhook({}, '/voice/twilio')).status).toBe(404);
    expect((await webhook({}, '/voice/twilio?callId=other')).status).toBe(404);
  });

  it('answers the call with the agent opening line and a gather that listens for speech', async () => {
    const result = await webhook({ CallStatus: 'in-progress' });
    expect(result.status).toBe(200);
    expect(result.contentType).toBe('text/xml');
    expect(result.body).toContain('<Say language="pl-PL">Witam</Say>');
    expect(result.body).toContain('input="speech"');
    expect(result.body).toMatch(/action="https:\/\/voice\.example\.com\/voice\/twilio\?callId=call-1&amp;delivery=[^"]+"/);
    expect(manager.get('call-1').state).toBe('answered');
  });

  it('runs one turn for a gathered speech result and speaks the line it returns', async () => {
    const result = await webhook({ SpeechResult: 'Dzień dobry', CallStatus: 'in-progress' });
    expect(result.body).toContain('<Say language="pl-PL">Witam</Say>');
    expect(manager.get('call-1').transcript.map((line) => `${line.who}:${line.text}`)).toEqual([
      'callee:Dzień dobry',
      'agent:Witam',
    ]);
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

  it('ends a classic call when Twilio reports it completed, and a repeated report changes nothing', async () => {
    const target = '/voice/twilio?callId=call-1&event=status';
    const params = { CallStatus: 'completed', CallSid: 'CA1' };
    expect((await webhook(params, target)).status).toBe(200);
    expect(manager.get('call-1').state).toBe('completed');
    expect((await webhook(params, target)).status).toBe(200);
    expect(manager.get('call-1').state).toBe('completed');
  });

  it('fails a classic call that Twilio reports as no-answer, with the status as the cause', async () => {
    expect((await webhook({ CallStatus: 'no-answer' }, '/voice/twilio?callId=call-1&event=status')).status).toBe(200);
    expect(manager.get('call-1')).toMatchObject({ state: 'failed', failure: 'provider: no-answer' });
  });

  it('builds the TwiML with escaped text and a wss address for the media stream', () => {
    expect(xmlEscape(`a<b>&"'`)).toBe('a&lt;b&gt;&amp;&quot;&apos;');
    expect(gatherTwiml('https://x/y', 'pl-PL', undefined, '')).toContain('actionOnEmptyResult="true"');
    expect(gatherTwiml('https://x/y?a=1&b=2', 'pl-PL', undefined, '')).toContain('action="https://x/y?a=1&amp;b=2"');
    expect(gatherTwiml('https://x/y', 'pl-PL', 'Polly.Ewa', 'Dzień dobry')).toContain(
      '<Say language="pl-PL" voice="Polly.Ewa">Dzień dobry</Say>',
    );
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
    expect(form.get('StatusCallback')).toBe('https://voice.example.com/voice/twilio?callId=call-1&event=status');
    expect(form.has('TimeLimit')).toBe(false);
  });

  it('sends the time limit to Twilio only when the call gives one', async () => {
    const forms: URLSearchParams[] = [];
    const provider = new TwilioProvider({
      accountSid: 'AC123',
      authToken: TOKEN,
      from: '+48500000001',
      publicBaseUrl: PUBLIC,
      language: 'pl-PL',
      apiBase: 'https://api.test',
      fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
        forms.push(new URLSearchParams(String(init?.body)));
        return new Response(JSON.stringify({ sid: 'CA999' }), { status: 201 });
      }) as typeof fetch,
    });
    await provider.initiate({ callId: 'call-1', to: '+48500000000', timeLimitSeconds: 660 });
    await provider.initiate({ callId: 'call-2', to: '+48500000000' });
    expect(forms[0].get('TimeLimit')).toBe('660');
    expect(forms[1].has('TimeLimit')).toBe(false);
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

describe('Twilio fast and stream voice', () => {
  const target = '/voice/twilio?callId=call-fast';
  const relayTarget = `${target}&event=relay`;
  const answer = { CallSid: 'CA7', CallStatus: 'in-progress' };
  // The live session of the call: the test sets whether it has failed, and what it leaves behind when it closes.
  let failed: string | undefined;
  let rest: LiveRest;
  let root: string;
  let manager: CallManager;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-twilio-fast-'));
    failed = undefined;
    rest = { lines: [], unanswered: null, opening: false };
    manager = new CallManager({
      provider: new MockProvider('twilio'),
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: async () => 'Witam',
      openLive: async () => ({
        get failed() {
          return failed;
        },
        say: () => undefined,
        close: () => rest,
      }),
      newId: () => 'call-fast',
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const startFast = () => manager.initiate({ to: '+48500000000', task: 'umów wizytę', mode: 'fast' });
  const startStream = (policy: 'none' | 'safe-read-only' = 'safe-read-only') =>
    manager.initiate({ to: '+48500000000', task: 'umów wizytę', mode: 'stream', policy });

  const post = (params: Record<string, string>, path = target, signature?: string) =>
    handleTwilioWebhook(
      { manager, authToken: TOKEN, publicBaseUrl: PUBLIC, language: 'pl-PL' },
      { target: path, headers: { 'x-twilio-signature': signature ?? twilioHeader(PUBLIC + path, params) } },
      params,
    );

  /** Answers the call, so that the relay is up, and returns the call. */
  const answered = async () => {
    await startFast();
    await post(answer);
    return manager.get('call-fast');
  };

  it('builds the relay address, the action address and the TwiML with its fixed settings', () => {
    expect(relayUrl(PUBLIC, 'abc')).toBe('wss://voice.example.com/voice/relay/abc');
    expect(twilioRelayActionPath('call-1')).toBe('/voice/twilio?callId=call-1&event=relay');
    expect(
      relayTwiml('wss://voice.example.com/voice/relay/abc', 'https://voice.example.com/voice/twilio?callId=call-1&event=relay', {
        language: 'pl-PL',
      }),
    ).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Connect action="https://voice.example.com/voice/twilio?callId=call-1&amp;event=relay"><ConversationRelay url="wss://voice.example.com/voice/relay/abc" language="pl-PL" turnDetection="true" turnMinSilence="500" interruptible="any" reportInputDuringAgentSpeech="none" events="speaker-events"/></Connect></Response>',
    );
    expect(relayTwiml('wss://x/voice/relay/abc', 'https://x/a', { language: 'pl-PL', transcriptionProvider: 'Google' })).toContain(
      'events="speaker-events" transcriptionProvider="Google"/>',
    );
  });

  it('answers a fast call with the relay TwiML and binds the CallSid', async () => {
    const record = await startFast();
    expect(await post(answer)).toEqual({
      status: 200,
      body: relayTwiml(relayUrl(PUBLIC, record.streamSecret), `${PUBLIC}${twilioRelayActionPath('call-fast')}`, { language: 'pl-PL' }),
      contentType: 'text/xml',
    });
    expect(manager.get('call-fast')).toMatchObject({ mode: 'fast', state: 'answered', providerCallId: 'CA7' });
  });

  it('gives a classic opening when the session failed while the call was ringing', async () => {
    failed = 'agent: claude exited';
    rest = { lines: [], unanswered: null, opening: true };
    await startFast();
    manager.setState('call-fast', 'ringing');
    const result = await post(answer);
    expect(result.body).toContain('<Say language="pl-PL">Witam</Say>');
    expect(result.body).not.toContain('ConversationRelay');
    expect(manager.get('call-fast')).toMatchObject({
      mode: 'classic',
      state: 'answered',
      fallback: { from: 'fast', reason: 'agent: claude exited' },
    });
  });

  it('hands a fast call to classic when this process holds no session for it', async () => {
    await startFast();
    const restarted = new CallManager({
      provider: new MockProvider('twilio'),
      store: new CallStore(join(root, 'calls.jsonl')),
      defaultPolicy: 'safe-read-only',
      staleCallReaperSeconds: 600,
      consult: async () => 'Witam',
      newId: () => 'unused',
    });
    const result = await handleTwilioWebhook(
      { manager: restarted, authToken: TOKEN, publicBaseUrl: PUBLIC, language: 'pl-PL' },
      { target, headers: { 'x-twilio-signature': twilioHeader(PUBLIC + target, answer) } },
      answer,
    );
    expect(result.body).toContain('<Say language="pl-PL">Witam</Say>');
    expect(restarted.get('call-fast')).toMatchObject({ mode: 'classic', fallback: { reason: 'no live session in this process' } });
  });

  it('continues a fast call as classic when its agent failed while the call went on', async () => {
    await answered();
    failed = 'agent: claude exited';
    const result = await post({ ...answer, SessionStatus: 'failed' }, relayTarget);
    expect(result.body).toContain('<Gather');
    expect(result.body).not.toContain('<Say');
    expect(manager.get('call-fast')).toMatchObject({
      mode: 'classic',
      state: 'answered',
      fallback: { from: 'fast', reason: 'agent: claude exited' },
    });
  });

  it.each([
    [{ HandoffData: '{"reason":"socket closed by the relay"}' }, 'socket closed by the relay'],
    [{ HandoffData: 'not json', ErrorMessage: 'relay timeout' }, 'relay timeout'],
    [{ ErrorCode: '82001', ErrorMessage: 'relay timeout' }, '82001'],
    [{ HandoffData: '{"reason":"socket closed by the relay"}', ErrorCode: '82001' }, 'socket closed by the relay (Twilio 82001)'],
    [{}, 'failed'],
  ])('takes the reason of a failed session from what Twilio sends with the end: %j', async (extra, reason) => {
    await answered();
    const result = await post({ ...answer, SessionStatus: 'failed', ...extra }, relayTarget);
    expect(result.status).toBe(200);
    expect(manager.get('call-fast').fallback?.reason).toBe(reason);
  });

  it('keeps the reason of a relay report short and on one line', async () => {
    await answered();
    await post({ ...answer, SessionStatus: 'failed', HandoffData: JSON.stringify({ reason: `line one\nline two ${'x'.repeat(300)}` }) }, relayTarget);
    const reason = manager.get('call-fast').fallback?.reason ?? '';
    expect(reason.startsWith('line one line two')).toBe(true);
    expect(reason).not.toMatch(/\n/);
    expect(reason.length).toBeLessThanOrEqual(120);
  });

  it('counts no silent round for a relay report that sends the call on as classic', async () => {
    await answered();
    failed = 'agent: claude exited';
    await post({ ...answer, SessionStatus: 'failed' }, relayTarget);
    expect(manager.get('call-fast')).toMatchObject({ mode: 'classic', silentRounds: 0 });
  });

  it('finds a call that is classic already on a repeated relay report and switches nothing', async () => {
    await answered();
    failed = 'agent: claude exited';
    await post({ ...answer, SessionStatus: 'failed' }, relayTarget);
    const first = manager.get('call-fast').fallback;
    const again = await post({ ...answer, SessionStatus: 'failed', HandoffData: '{"reason":"later"}' }, relayTarget);
    expect(again.body).toContain('<Gather');
    expect(manager.get('call-fast')).toMatchObject({ mode: 'classic', state: 'answered' });
    expect(manager.get('call-fast').fallback).toEqual(first);
  });

  it('ends a fast call when Twilio reports the call completed and the session completed', async () => {
    await answered();
    expect((await post({ CallSid: 'CA7', CallStatus: 'completed', SessionStatus: 'completed' }, relayTarget)).status).toBe(200);
    expect(manager.get('call-fast')).toMatchObject({ mode: 'fast', state: 'completed', hungUp: true });
    expect(manager.get('call-fast').fallback).toBeUndefined();
  });

  it('fails a fast call with the session reason when the session failed and the call ended', async () => {
    await answered();
    await post({ CallSid: 'CA7', CallStatus: 'completed', SessionStatus: 'failed', HandoffData: '{"reason":"socket closed"}' }, relayTarget);
    expect(manager.get('call-fast')).toMatchObject({ state: 'failed', failure: 'fast: socket closed', hungUp: true });
  });

  it('leaves a call that is final as it is when a failed session is reported', async () => {
    await answered();
    await post({ CallSid: 'CA7', CallStatus: 'completed', SessionStatus: 'completed' }, relayTarget);
    await post({ CallSid: 'CA7', CallStatus: 'failed', SessionStatus: 'failed', HandoffData: '{"reason":"late"}' }, relayTarget);
    expect(manager.get('call-fast')).toMatchObject({ state: 'completed' });
    expect(manager.get('call-fast').failure).toBeUndefined();
  });

  it('builds the stream TwiML with the action address and the escaped wss address', () => {
    expect(streamUrl(PUBLIC, 'abc')).toBe('wss://voice.example.com/voice/stream/abc');
    expect(liveStreamTwiml('wss://x/voice/stream/a?b=1&c=2', 'https://x/voice/twilio?callId=c&event=relay')).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Connect action="https://x/voice/twilio?callId=c&amp;event=relay"><Stream url="wss://x/voice/stream/a?b=1&amp;c=2"/></Connect></Response>',
    );
  });

  it('answers a stream call with the live stream TwiML and the action address', async () => {
    const record = await startStream();
    expect(await post(answer)).toEqual({
      status: 200,
      body: liveStreamTwiml(streamUrl(PUBLIC, record.streamSecret), `${PUBLIC}${twilioRelayActionPath('call-fast')}`),
      contentType: 'text/xml',
    });
    expect(manager.get('call-fast')).toMatchObject({ mode: 'stream', state: 'answered', providerCallId: 'CA7' });
  });

  it('refuses a stream call with policy none with a hangup and names the mode in the reason', async () => {
    await startStream('none');
    const result = await post(answer);
    expect(result.body).toContain('<Hangup/>');
    expect(manager.get('call-fast')).toMatchObject({ state: 'failed', failure: 'provider: stream call with policy none', hungUp: true });
  });

  it('continues a stream call as classic with the reason of the live session when the stream ends', async () => {
    await startStream();
    await post(answer);
    failed = 'agent: claude exited';
    const result = await post({ ...answer, SessionStatus: 'failed' }, relayTarget);
    expect(result.body).toContain('<Gather');
    expect(manager.get('call-fast')).toMatchObject({
      mode: 'classic',
      state: 'answered',
      fallback: { reason: 'agent: claude exited' },
    });
  });

  it('fails a stream call with the stream reason when the session failed and the call ended', async () => {
    await startStream();
    await post(answer);
    await post({ CallSid: 'CA7', CallStatus: 'completed', SessionStatus: 'failed', HandoffData: '{"reason":"socket closed"}' }, relayTarget);
    expect(manager.get('call-fast')).toMatchObject({ state: 'failed', failure: 'stream: socket closed', hungUp: true });
  });

  it('refuses a relay report with a bad signature with 403, and changes nothing', async () => {
    const before = await answered();
    const result = await post({ ...answer, SessionStatus: 'failed' }, relayTarget, 'bad');
    expect(result.status).toBe(403);
    expect(manager.get('call-fast')).toEqual(before);
  });
});
