import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelEvent } from '../../channel-sources.js';
import { cursorFile, readCursor } from '../../../mail/cursor.js';
import type { MailTrigger } from '../../../mail/trigger.js';
import { type EmailConfig, type HimalayaRunner, pollMailbox } from '../email.js';

const AGENT = 'agent@example.org';
const SENDER = 'sender@example.org';
let omcRoot: string;

beforeEach(() => {
  omcRoot = mkdtempSync(join(tmpdir(), 'omc-email-first-poll-'));
});

afterEach(() => {
  rmSync(omcRoot, { recursive: true, force: true });
});

const stateDir = (): string => join(omcRoot, 'mail');

function config(address: string): EmailConfig {
  return { address, pollMs: 1000, authservId: undefined, trustFrom: true, skipAttachments: true };
}

/** A one-envelope mailbox whose list carries no date: the Date header of the message decides the first-poll window. */
interface Mailbox {
  run: HimalayaRunner;
  /** The next `count` message reads fail, as a broken himalaya connection does. */
  failReads(count: number): void;
}

function undatedMailbox(id: number, sender: string, dateMinutesAgo: number): Mailbox {
  let failing = 0;
  const date = new Date(Date.now() - dateMinutesAgo * 60_000).toUTCString();
  const raw = `From: ${sender}\r\nSubject: hi\r\nMessage-ID: <${id}@example.org>\r\nDate: ${date}\r\n\r\nhello\r\n`;
  const run: HimalayaRunner = vi.fn(async (args: readonly string[]) => {
    if (args[0] === 'envelope') {
      return JSON.stringify({
        envelopes: [{ id: String(id), from: [{ name: null, email: sender }], subject: 'hi', hasAttachment: false }],
        nextPage: null,
      });
    }
    if (args[0] === 'message') {
      if (failing > 0) {
        failing -= 1;
        throw new Error('himalaya message read failed');
      }
      return raw;
    }
    throw new Error(`unexpected call: ${args.join(' ')}`);
  });
  return {
    run,
    failReads: (count) => {
      failing = count;
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the mail trigger');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('the first poll with the mail trigger on', () => {
  const trigger = (account: string, passed: number[]): MailTrigger => ({
    account,
    stateDir: stateDir(),
    config: {
      admit: { allowedSenders: ['szef@firma.pl'], min: 'unverified', maxAgeMinutes: 60 },
      delivery: 'isolated',
      deliver: false,
    },
    session: async () => true,
    passThrough: async (envelope) => {
      passed.push(envelope.id);
    },
    legacyCursor: () => undefined,
    platforms: () => ['telegram'],
    notify: async () => undefined,
    log: () => undefined,
    retryDelayMs: 0,
  });

  const triggerPoll = (account: string, mailbox: Mailbox, passed: number[]): Promise<void> =>
    pollMailbox({
      config: config(account),
      omcRoot,
      stateDir: stateDir(),
      mailboxDir: join(omcRoot, 'mailbox'),
      admits: () => true,
      run: mailbox.run,
      emit: async () => true,
      log: () => undefined,
      trigger: trigger(account, passed),
    });

  it('takes an envelope without a list date by its Date header: a mail inside the window reaches the trigger', async () => {
    const account = 'agent-trigger-window@example.org';
    const passed: number[] = [];
    await triggerPoll(account, undatedMailbox(21, 'mallory@evil.example', 5), passed);
    await waitFor(() => passed.includes(21));
  });

  it('leaves an envelope without a list date out when its Date header is older than the window', async () => {
    const account = 'agent-trigger-old@example.org';
    const passed: number[] = [];
    await triggerPoll(account, undatedMailbox(22, 'mallory@evil.example', 180), passed);
    expect(passed).toEqual([]);
    expect(readCursor(cursorFile(stateDir(), account))).toEqual({ lastUid: 22 });
  });
});

describe('the first poll when the Date header cannot be read', () => {
  const normalPoll = (mailbox: Mailbox, emitted: ChannelEvent[], logged: string[]): Promise<void> =>
    pollMailbox({
      config: config(AGENT),
      omcRoot,
      stateDir: stateDir(),
      mailboxDir: join(omcRoot, 'mailbox'),
      admits: () => true,
      run: mailbox.run,
      emit: async (event) => {
        emitted.push(event);
        return true;
      },
      log: (line) => logged.push(line),
    });

  it('keeps the cursor on a failed read, and the mail is sent by the next poll', async () => {
    const mailbox = undatedMailbox(31, SENDER, 5);
    const emitted: ChannelEvent[] = [];
    const logged: string[] = [];
    mailbox.failReads(1);
    await expect(normalPoll(mailbox, emitted, logged)).rejects.toThrow('himalaya message read failed');
    expect(existsSync(cursorFile(stateDir(), AGENT))).toBe(false);
    await normalPoll(mailbox, emitted, logged);
    expect(emitted.map((event) => event.eventId)).toEqual(['email-31']);
    expect(readCursor(cursorFile(stateDir(), AGENT))).toEqual({ lastUid: 31 });
  });

  it('gives the mail up after three failed reads: logs it, moves the cursor past it, and sends nothing for it', async () => {
    const mailbox = undatedMailbox(32, SENDER, 5);
    const emitted: ChannelEvent[] = [];
    const logged: string[] = [];
    mailbox.failReads(3);
    await expect(normalPoll(mailbox, emitted, logged)).rejects.toThrow('himalaya message read failed');
    expect(existsSync(cursorFile(stateDir(), AGENT))).toBe(false);
    await expect(normalPoll(mailbox, emitted, logged)).rejects.toThrow('himalaya message read failed');
    expect(existsSync(cursorFile(stateDir(), AGENT))).toBe(false);
    await normalPoll(mailbox, emitted, logged);
    expect(emitted).toEqual([]);
    expect(readCursor(cursorFile(stateDir(), AGENT))).toEqual({ lastUid: 32 });
    expect(logged.some((line) => line.includes('email 32 skipped after 3 failed Date reads'))).toBe(true);
  });
});
