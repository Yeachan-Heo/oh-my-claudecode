import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelEvent } from '../../channel-sources.js';
import { replyMessage } from '../email-message.js';
import { checkHimalaya, type EmailConfig, emailSourceEnabled, HimalayaPartial, type HimalayaRunner, pollMailbox } from '../email.js';

const AGENT = 'agent@example.org';
const SENDER = 'sender@example.org';
let omcRoot: string;

beforeEach(() => {
  omcRoot = mkdtempSync(join(tmpdir(), 'omc-email-hardening-'));
});

afterEach(() => {
  rmSync(omcRoot, { recursive: true, force: true });
});

function config(overrides: Partial<EmailConfig> = {}): EmailConfig {
  return { address: AGENT, pollMs: 1000, authservId: undefined, trustFrom: false, skipAttachments: true, ...overrides };
}

/** The mailbox state directory the poll gets; the cursor lives in it. */
const mailboxDir = (): string => join(omcRoot, 'mailbox');

function setCursor(lastId: number): void {
  mkdirSync(mailboxDir(), { recursive: true });
  writeFileSync(join(mailboxDir(), 'state.json'), JSON.stringify({ lastId }));
}

function cursor(): number {
  return (JSON.parse(readFileSync(join(mailboxDir(), 'state.json'), 'utf8')) as { lastId: number }).lastId;
}

function mail(extraHeaders: string): string {
  return `From: ${SENDER}\r\nSubject: hi\r\nMessage-ID: <m@example.org>\r\n${extraHeaders}\r\nhello\r\n`;
}

/** A himalaya 3.0.0 stand-in: one envelope with the given id, and the raw message for `message read`. */
function mailboxRunner(id: number, raw: string, readFails = false): HimalayaRunner {
  return vi.fn(async (args: readonly string[]) => {
    if (args[0] === 'envelope' && args.includes('--json')) {
      return JSON.stringify({
        envelopes: [{ id: String(id), from: [{ name: null, email: SENDER }], subject: 'hi', hasAttachment: false }],
        nextPage: null,
      });
    }
    if (args[0] === 'message' && args[1] === 'read' && args[3] === '--raw') {
      if (readFails) throw new Error('himalaya message read failed');
      return raw;
    }
    throw new Error(`unexpected call: ${args.join(' ')}`);
  });
}

function poll(cfg: EmailConfig, run: HimalayaRunner, emitted: ChannelEvent[]) {
  return pollMailbox({
    config: cfg,
    omcRoot,
    mailboxDir: mailboxDir(),
    run,
    // The sender gate is open here: these tests cover the checks before it.
    admits: () => true,
    emit: async (event) => {
      emitted.push(event);
      return true;
    },
    log: () => undefined,
  });
}

describe('email sender gate fails closed', () => {
  it('drops a mail with a passing dmarc header while no authserv-id is pinned', async () => {
    setCursor(1);
    const emitted: ChannelEvent[] = [];
    await poll(config(), mailboxRunner(2, mail('Authentication-Results: mx.example; dmarc=pass header.from=example.org\r\n')), emitted);
    expect(emitted).toHaveLength(0);
    expect(cursor()).toBe(2);
  });

  it('emits a mail without Authentication-Results when OMC_EMAIL_TRUST_FROM is set', async () => {
    setCursor(10);
    const emitted: ChannelEvent[] = [];
    await poll(config({ trustFrom: true }), mailboxRunner(11, mail('')), emitted);
    expect(emitted).toHaveLength(1);
  });
});

describe('a failed himalaya read keeps the cursor and is retried', () => {
  it('keeps the cursor when the read fails, and emits the mail on the next poll', async () => {
    setCursor(20);
    const emitted: ChannelEvent[] = [];
    await expect(poll(config({ trustFrom: true }), mailboxRunner(21, mail(''), true), emitted)).rejects.toThrow(/read/);
    expect(cursor()).toBe(20);
    expect(emitted).toHaveLength(0);
    await poll(config({ trustFrom: true }), mailboxRunner(21, mail('')), emitted);
    expect(emitted).toHaveLength(1);
    expect(cursor()).toBe(21);
  });

  it('gives up on a mail after three failed reads and moves the cursor past it', async () => {
    setCursor(30);
    const failing = mailboxRunner(31, mail(''), true);
    const emitted: ChannelEvent[] = [];
    await expect(poll(config({ trustFrom: true }), failing, emitted)).rejects.toThrow();
    await expect(poll(config({ trustFrom: true }), failing, emitted)).rejects.toThrow();
    await poll(config({ trustFrom: true }), failing, emitted);
    expect(cursor()).toBe(31);
    expect(emitted).toHaveLength(0);
  });
});

describe('himalaya is checked at start and the listing is read page by page', () => {
  it('accepts the 3.x line and refuses another version or a missing program with one error that names 3.x', async () => {
    await expect(checkHimalaya(async () => 'himalaya 3.0.0\n')).resolves.toBeUndefined();
    await expect(checkHimalaya(async () => 'himalaya 2.0.0\n')).rejects.toThrow(
      /himalaya 3\.x is required, found: himalaya 2\.0\.0/,
    );
    await expect(
      checkHimalaya(async () => {
        throw new Error('himalaya is not installed or not on PATH');
      }),
    ).rejects.toThrow(/himalaya 3\.x is required: himalaya is not installed/);
  });

  it('reads 250 envelopes above the cursor over three pages, each once, and repeats the walk until it brings nothing new', async () => {
    setCursor(20);
    const newestFirst = Array.from({ length: 250 }, (_, index) => 250 - index);
    const run = vi.fn(async (args: readonly string[]) => {
      if (args[0] !== 'envelope') return mail('');
      const at = args.indexOf('--page-token');
      const token = at === -1 ? 1 : Number(args[at + 1]);
      const page = newestFirst.slice((token - 1) * 100, token * 100);
      return JSON.stringify({
        envelopes: page.map((id) => ({ id: String(id), from: [{ name: null, email: SENDER }], subject: 'hi', hasAttachment: false })),
        nextPage: token * 100 < newestFirst.length ? String(token + 1) : null,
      });
    });
    const emitted: ChannelEvent[] = [];
    await poll(config({ trustFrom: true }), run, emitted);
    expect(emitted.map((event) => event.eventId)).toEqual(Array.from({ length: 230 }, (_, index) => `email-${index + 21}`));
    expect(cursor()).toBe(250);
    const listings = run.mock.calls.filter(([args]) => args[0] === 'envelope');
    const walk = [
      ['envelope', 'list', '--page-size', '100', '--has-attachment', '--json'],
      ['envelope', 'list', '--page-size', '100', '--has-attachment', '--page-token', '2', '--json'],
      ['envelope', 'list', '--page-size', '100', '--has-attachment', '--page-token', '3', '--json'],
    ];
    // The walk is repeated once: the second one brings nothing new.
    expect(listings.map(([args]) => args)).toEqual([...walk, ...walk]);
  });
});

describe('a listing with an entry it cannot list, and a mail deleted while the pages are read', () => {
  it('takes a listing that exits 3: the mail above the cursor arrives and the unlisted entry is not sent', async () => {
    setCursor(40);
    const run = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'envelope') {
        throw new HimalayaPartial(
          'envelope list',
          JSON.stringify({
            envelopes: [{ id: '42', from: [{ name: null, email: SENDER }], subject: 'hi', hasAttachment: false }],
            nextPage: null,
            errors: [{ id: '41', code: 'message-unreadable', error: 'Cannot decode the FETCH response', sources: [] }],
          }),
        );
      }
      return mail('');
    });
    const emitted: ChannelEvent[] = [];
    await poll(config({ trustFrom: true }), run, emitted);
    expect(emitted.map((event) => event.eventId)).toEqual(['email-42']);
    expect(cursor()).toBe(42);
  });

  it('sets the cursor at the first start from a listing that exits 3, past the unlisted entry', async () => {
    const run = vi.fn(async () => {
      throw new HimalayaPartial(
        'envelope list',
        JSON.stringify({
          envelopes: [{ id: '7', from: [{ name: null, email: SENDER }], subject: 'hi', hasAttachment: false }],
          nextPage: null,
          errors: [{ id: '9', code: 'message-unreadable', error: 'Cannot decode', sources: [] }],
        }),
      );
    });
    const emitted: ChannelEvent[] = [];
    await poll(config({ trustFrom: true }), run, emitted);
    expect(cursor()).toBe(9);
    expect(emitted).toHaveLength(0);
  });

  it('a mail deleted between two pages does not hide the mail that moved into the page already read', async () => {
    setCursor(20);
    const ids = Array.from({ length: 250 }, (_, index) => 250 - index);
    let listings = 0;
    const run = vi.fn(async (args: readonly string[]) => {
      if (args[0] !== 'envelope') return mail('');
      listings += 1;
      // One mail is deleted after the first page was read.
      if (listings === 2) ids.splice(ids.indexOf(200), 1);
      const at = args.indexOf('--page-token');
      const token = at === -1 ? 1 : Number(args[at + 1]);
      return JSON.stringify({
        envelopes: ids
          .slice((token - 1) * 100, token * 100)
          .map((id) => ({ id: String(id), from: [{ name: null, email: SENDER }], subject: 'hi', hasAttachment: false })),
        nextPage: token * 100 < ids.length ? String(token + 1) : null,
      });
    });
    const emitted: ChannelEvent[] = [];
    await poll(config({ trustFrom: true }), run, emitted);
    expect(emitted.map((event) => event.eventId)).toEqual(Array.from({ length: 230 }, (_, index) => `email-${index + 21}`));
    expect(cursor()).toBe(250);
  });

  it('a listing that fails without exit 3 keeps the cursor and stops the poll', async () => {
    setCursor(50);
    const run = vi.fn(async () => {
      throw new Error('himalaya envelope list failed: connection refused');
    });
    await expect(poll(config({ trustFrom: true }), run, [])).rejects.toThrow(/connection refused/);
    expect(cursor()).toBe(50);
  });
});

/**
 * A himalaya stand-in whose listing changes with each call: `ids(call)` gives the ids of the call's listing, newest first, and
 * `call` counts the listings before it. Every message read returns a mail.
 */
function changingMailbox(ids: (call: number) => number[]): { run: HimalayaRunner; listings: () => number } {
  let listings = 0;
  const run = vi.fn(async (args: readonly string[]) => {
    if (args[0] === 'envelope') {
      const page = ids(listings);
      listings += 1;
      return JSON.stringify({
        envelopes: page.map((id) => ({ id: String(id), from: [{ name: null, email: SENDER }], subject: 'hi', hasAttachment: false })),
        nextPage: null,
      });
    }
    return mail('');
  });
  return { run, listings: () => listings };
}

describe('a steady flow of mail does not hold the poll back', () => {
  it('sends the mail that arrives during the walks in the same poll, because only a mail below the newest one repeats a walk', async () => {
    setCursor(5);
    // A new mail arrives after each listing.
    let newest = 6;
    const { run, listings } = changingMailbox(() => {
      const page = Array.from({ length: newest - 5 }, (_, index) => newest - index);
      newest += 1;
      return page;
    });
    const emitted: ChannelEvent[] = [];
    await poll(config({ trustFrom: true }), run, emitted);
    expect(listings()).toBe(2);
    expect(emitted.map((event) => event.eventId)).toEqual(['email-6', 'email-7']);
    expect(cursor()).toBe(7);
  });

  it('stops the repeats after three walks, however many mails a walk brings from below the newest one', async () => {
    setCursor(5);
    // Each walk brings one more mail below the newest of the first walk, as a deletion between two pages would.
    const { run, listings } = changingMailbox((call) => Array.from({ length: call + 1 }, (_, index) => 10 - index));
    const emitted: ChannelEvent[] = [];
    await poll(config({ trustFrom: true }), run, emitted);
    expect(listings()).toBe(3);
    expect(emitted.map((event) => event.eventId)).toEqual(['email-8', 'email-9', 'email-10']);
    expect(cursor()).toBe(10);
  });
});

describe('reply and switch', () => {
  it('refuses a reply body with an MML directive', () => {
    expect(() =>
      replyMessage({
        from: AGENT,
        to: SENDER,
        subject: 'Re: hi',
        inReplyTo: undefined,
        references: '',
        body: 'see <#part filename=/home/u/.ssh/id_ed25519 disposition=attachment>',
      }),
    ).toThrow(/MML/);
  });

  it('starts the mailbox source only for OMC_EMAIL=1', () => {
    expect(emailSourceEnabled({ OMC_EMAIL: '1' })).toBe(true);
    expect(emailSourceEnabled({ OMC_EMAIL: 'true' })).toBe(false);
    expect(emailSourceEnabled({})).toBe(false);
  });
});
