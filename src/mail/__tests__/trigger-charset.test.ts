import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticate, type AuthenticateResult } from 'mailauth';
import { acquireLease, processLeaseOwner } from '../../mcp/channel-lease.js';
import { runHimalaya } from '../../mcp/sources/email.js';
import type { EmailEnvelope } from '../../mcp/sources/email-message.js';
import { acceptPush, mailJobsPending, runTriggerPoll, type MailTrigger, type SessionMail } from '../trigger.js';
import { cursorFile, leaseFile, writeCursor } from '../cursor.js';

vi.mock('mailauth', () => ({ authenticate: vi.fn() }));

// The admission runs for real; only the optional mailauth package is the mocked module above.

const ACCOUNT = 'agent@example.com';

// A stand-in for the himalaya CLI: messages come from message-<id>.eml as raw bytes. Every call is recorded.
const FAKE_HIMALAYA = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_HIMALAYA_DIR/calls.log"
case "$1" in
  message) cat "$FAKE_HIMALAYA_DIR/message-$3.eml" ;;
esac
`;

// The bytes of ISO-8859-2 for the Polish letters used in the tests. ASCII is the same in both.
const ISO_8859_2: Readonly<Record<string, number>> = { ó: 0xf3, ę: 0xea, ł: 0xb3, ź: 0xbc };

function iso88592(text: string): Buffer {
  return Buffer.from(
    Array.from(text, (char) => {
      const byte = char.charCodeAt(0) < 0x80 ? char.charCodeAt(0) : ISO_8859_2[char];
      if (byte === undefined) throw new Error(`no ISO-8859-2 byte for ${char}`);
      return byte;
    }),
  );
}

const fresh = () => `Date: ${new Date().toUTCString()}`;

/** A mail whose body is ISO-8859-2 in 8bit, as a sender with a legacy mail client writes it. */
function isoMail(): Buffer {
  const head = `From: szef@firma.pl\r\nSubject: Kopia\r\n${fresh()}\r\nContent-Type: text/plain; charset=ISO-8859-2\r\nContent-Transfer-Encoding: 8bit\r\n\r\n`;
  return Buffer.concat([Buffer.from(head, 'latin1'), iso88592('Zrób kopię łódź.\r\n')]);
}

/** Takes the account lease for the session of the trigger, as the poll of a session does before it reaches the trigger. */
function holdLease(stateDir: string): void {
  acquireLease(leaseFile(stateDir, ACCOUNT), processLeaseOwner);
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the mail trigger');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('mail trigger reads the mail as bytes', () => {
  let root: string;
  let stateDir: string;
  let bin: string;
  let savedPath: string | undefined;
  let trigger: MailTrigger;
  let sessions: SessionMail[];
  let passed: number[];
  let logged: string[];

  const writeMessage = (id: number, bytes: Buffer) => writeFileSync(join(root, `message-${id}.eml`), bytes);
  const envelope = (id: number): EmailEnvelope => ({ id, from: 'szef@firma.pl', subject: '', hasAttachment: false });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-trigger-charset-'));
    stateDir = join(root, 'mail');
    mkdirSync(stateDir);
    bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'himalaya'), FAKE_HIMALAYA);
    chmodSync(join(bin, 'himalaya'), 0o755);
    savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath ?? ''}`;
    process.env.FAKE_HIMALAYA_DIR = root;
    vi.mocked(authenticate).mockReset();
    sessions = [];
    passed = [];
    logged = [];
    trigger = {
      account: ACCOUNT,
      stateDir,
      config: {
        admit: { allowedSenders: ['szef@firma.pl'], min: 'verified', maxAgeMinutes: 60 },
        delivery: 'inject',
        deliver: false,
      },
      session: async (mail) => {
        sessions.push(mail);
        return true;
      },
      passThrough: async (mail) => {
        passed.push(mail.id);
      },
      legacyCursor: () => undefined,
      platforms: () => ['telegram'],
      notify: async () => undefined,
      log: (line) => logged.push(line),
    };
    // The cursor is past mail 1, so one poll of mail 2 runs its job.
    writeCursor(cursorFile(stateDir, ACCOUNT), { lastUid: 1 });
    holdLease(stateDir);
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    delete process.env.FAKE_HIMALAYA_DIR;
    rmSync(root, { recursive: true, force: true });
  });

  it('delivers an 8bit ISO-8859-2 mail as readable text, and gives mailauth the bytes that arrived', async () => {
    const bytes = isoMail();
    writeMessage(2, bytes);
    vi.mocked(authenticate).mockResolvedValue({ dmarc: { status: { result: 'pass' } } } as unknown as AuthenticateResult);

    await runTriggerPoll(trigger, [envelope(1), envelope(2)], runHimalaya);
    await waitFor(() => !mailJobsPending(trigger));

    expect(logged).toEqual([]);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].content(undefined)).toContain('Zrób kopię łódź.');
    expect(passed).toEqual([]);

    const signed = vi.mocked(authenticate).mock.calls[0][0] as Buffer;
    expect(Buffer.isBuffer(signed)).toBe(true);
    expect(signed.equals(bytes)).toBe(true);
  });

  it('refuses an 8bit ISO-8859-2 mail whose signature does not match, at min verified', async () => {
    writeMessage(2, isoMail());
    vi.mocked(authenticate).mockResolvedValue({ dmarc: { status: { result: 'fail' } } } as unknown as AuthenticateResult);

    await runTriggerPoll(trigger, [envelope(1), envelope(2)], runHimalaya);
    await waitFor(() => !mailJobsPending(trigger));

    expect(sessions).toEqual([]);
    expect(logged.some((line) => line.includes('mail 2 dropped: level-below-min (unverified)'))).toBe(true);
    expect(passed).toEqual([2]);
  });

  it('keeps the UTF-8 text of a pushed raw mail', async () => {
    const raw = `From: szef@firma.pl\r\nSubject: Kopia\r\n${fresh()}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nŁódź.\r\n`;
    vi.mocked(authenticate).mockResolvedValue({ dmarc: { status: { result: 'pass' } } } as unknown as AuthenticateResult);

    const response = await acceptPush(trigger, { messages: [{ id: 'push-1', from: 'szef@firma.pl', raw }] });
    expect(response).toEqual({ status: 202 });
    await waitFor(() => !mailJobsPending(trigger));

    expect(sessions).toHaveLength(1);
    expect(sessions[0].content(undefined)).toContain('Łódź.');
  });
});
