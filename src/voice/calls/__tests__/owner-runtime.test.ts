import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCallsConfig } from '../config.js';
import { MockProvider } from '../core.js';
import { createVoiceRuntime, type VoiceRuntime } from '../runtime.js';

// Made-up numbers and a made-up token only.
const OWNER = '+48500000001';
const TWILIO = '+48500000000';
const PUBLIC = 'https://voice.example.com';
const TOKEN = 'twilio-test-token';
const BUSY = '<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/></Response>';

/** The Twilio rule: the URL, then each POST parameter's name and value, sorted by name, HMAC-SHA1, base64. */
function signature(url: string, params: Record<string, string>): string {
  const data = url + Object.keys(params).sort().map((key) => key + params[key]).join('');
  return createHmac('sha1', TOKEN).update(data).digest('base64');
}

/** A port that is free now: the receiver is started on it. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

describe('owner callback in the voice runtime', () => {
  let root: string;
  let runtime: VoiceRuntime | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-owner-runtime-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await runtime?.close();
    runtime = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  /** Starts the receiver of a Twilio runtime on a free port. The provider is a stand-in that places nothing. */
  async function startReceiver() {
    const port = await freePort();
    const file = join(root, 'calls.json');
    writeFileSync(
      file,
      JSON.stringify({
        provider: 'twilio',
        publicBaseUrl: PUBLIC,
        accountId: 'AC1',
        from: TWILIO,
        defaultPolicy: 'safe-read-only',
        ownerNumber: OWNER,
        port,
      }),
    );
    const provider = new MockProvider('twilio');
    const active = createVoiceRuntime({
      config: readCallsConfig(file),
      env: { OMC_TWILIO_AUTH_TOKEN: TOKEN },
      stateDir: root,
      provider,
    });
    runtime = active;
    await active.ensureReceiver();
    return { port, provider, active };
  }

  /** The owner calls: the receiver answers with a busy reject, and the callback is scheduled. */
  async function ownerCalls(port: number): Promise<void> {
    const params = { From: OWNER, To: TWILIO, CallSid: 'CA-runtime-1' };
    const response = await fetch(`http://127.0.0.1:${port}/voice/twilio`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-twilio-signature': signature(`${PUBLIC}/voice/twilio`, params),
      },
      body: new URLSearchParams(params),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(BUSY);
  }

  it('a close before the 3 s callback leaves no call, also once 3 s have passed on the test clock', async () => {
    const { port, provider, active } = await startReceiver();
    // The callback timer is created while the clock is faked, so advancing the clock is what would fire it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await ownerCalls(port);

    await active.close();
    runtime = undefined;
    await vi.advanceTimersByTimeAsync(3_001);
    expect(provider.calls.size).toBe(0);
  });

  it('without a close, the owner callback places exactly one call once 3 s have passed on the test clock', async () => {
    const { port, provider } = await startReceiver();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await ownerCalls(port);

    await vi.advanceTimersByTimeAsync(3_001);
    await vi.waitFor(() => expect(provider.calls.size).toBe(1));
    expect(provider.calls.size).toBe(1);
  });
});
