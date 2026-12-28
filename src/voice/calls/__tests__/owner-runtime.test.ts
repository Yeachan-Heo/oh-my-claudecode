import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
    await runtime?.close();
    runtime = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it('answers a signed owner call with a busy reject, and a close before the 3 s callback leaves no call', async () => {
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
    runtime = createVoiceRuntime({
      config: readCallsConfig(file),
      env: { OMC_TWILIO_AUTH_TOKEN: TOKEN },
      stateDir: root,
      provider,
    });
    await runtime.ensureReceiver();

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

    // Closed before the 3 s delay: the callback is cancelled, so no call is placed at the provider.
    await runtime.close();
    runtime = undefined;
    expect(provider.calls.size).toBe(0);
  });
});
