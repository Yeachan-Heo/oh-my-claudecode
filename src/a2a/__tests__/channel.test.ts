import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelFingerprint, ensureChannelKeys, knockUntilDecided, open, seal } from '../channel.js';

function dir(): string {
  return mkdtempSync(join(tmpdir(), 'a2a-channel-'));
}

/** Changes the first character of a base64 field, so the value stays valid base64 and differs. */
function flip(value: string): string {
  return (value[0] === 'A' ? 'B' : 'A') + value.slice(1);
}

describe('channel keys', () => {
  it('creates the X25519 pair once, in a file readable by the owner only', () => {
    const stateDir = dir();
    const first = ensureChannelKeys(stateDir);
    expect(ensureChannelKeys(stateDir)).toEqual(first);
    expect(statSync(join(stateDir, 'channel.json')).mode & 0o777).toBe(0o600);
  });

  it('gives the same fingerprint from both sides and a different one when a key changes', () => {
    const a = { publicKey: 'A-IDENTITY', channelKey: 'A-CHANNEL' };
    const b = { publicKey: 'B-IDENTITY', channelKey: 'B-CHANNEL' };
    expect(channelFingerprint(a, b)).toBe(channelFingerprint(b, a));
    expect(channelFingerprint(a, b)).toMatch(/^[0-9a-f]{64}$/);
    expect(channelFingerprint(a, { ...b, channelKey: 'OTHER' })).not.toBe(channelFingerprint(a, b));
  });
});

describe('envelope', () => {
  it('opens with the recipient key and carries no plaintext', () => {
    const keys = ensureChannelKeys(dir());
    const envelope = seal('ile to 6*7?', keys.publicKey);
    expect(JSON.stringify(envelope)).not.toContain('6*7');
    expect(open(envelope, keys.privateKey)).toBe('ile to 6*7?');
  });

  it('refuses another key and a changed ciphertext', () => {
    const right = ensureChannelKeys(dir());
    const wrong = ensureChannelKeys(dir());
    const envelope = seal('secret text', right.publicKey);
    expect(() => open(envelope, wrong.privateKey)).toThrow();
    expect(() => open({ ...envelope, ct: flip(envelope.ct) }, right.privateKey)).toThrow();
  });
});

describe('knock', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks again every 30 seconds until the peer is decided', async () => {
    let decided = false;
    let sends = 0;
    const done = knockUntilDecided({
      send: async () => {
        sends += 1;
      },
      isDecided: () => decided,
      intervalMs: 30_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sends).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sends).toBe(2);
    decided = true;
    await vi.advanceTimersByTimeAsync(30_000);
    await done;
    expect(sends).toBe(2);
  });

  it('ends the wait with the error when a send throws, so a refusal is not knocked again', async () => {
    let sends = 0;
    const done = knockUntilDecided({
      send: async () => {
        sends += 1;
        throw new Error('the knock was refused: no');
      },
      isDecided: () => false,
      intervalMs: 30_000,
    });
    await expect(done).rejects.toThrow('refused');
    expect(sends).toBe(1);
  });

  it('gives up with timeout when no decision comes before the deadline', async () => {
    let sends = 0;
    const done = knockUntilDecided({
      send: async () => {
        sends += 1;
      },
      isDecided: () => false,
      intervalMs: 30_000,
      timeoutMs: 60_000,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await done).toBe('timeout');
    expect(sends).toBe(2);
  });
});
