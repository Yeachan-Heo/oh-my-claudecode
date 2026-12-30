import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdsLease, LEASE_TTL_MS, type LeaseOwner } from '../../channel-lease.js';
import type { ChannelEvent } from '../../channel-sources.js';
import { cursorFile, leaseFile } from '../../../mail/cursor.js';
import { bodyText, replyMessage } from '../email-message.js';
import {
  checkHimalaya,
  type EmailConfig,
  emailSourceEnabled,
  HimalayaPartial,
  type HimalayaRunner,
  type MailboxPoll,
  pollMailbox,
  releaseAccountLease,
} from '../email.js';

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

/** The state directory of the mail trigger, where the account cursor lives. */
const stateDir = (): string => join(omcRoot, 'mail');

function setCursor(lastId: number): void {
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(cursorFile(stateDir(), AGENT), JSON.stringify({ lastUid: lastId }));
}

function cursor(): number {
  return (JSON.parse(readFileSync(cursorFile(stateDir(), AGENT), 'utf8')) as { lastUid: number }).lastUid;
}

/** The mailbox state directory the poll gets: the threads live in it. */
const mailboxDir = (): string => join(omcRoot, 'mailbox');

function mail(extraHeaders: string, id: number | string = 'm'): string {
  return `From: ${SENDER}\r\nSubject: hi\r\nMessage-ID: <${id}@example.org>\r\n${extraHeaders}\r\nhello\r\n`;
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
    stateDir: stateDir(),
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

describe('the cursor is one per account', () => {
  it('does not take the lastId of the project state file while the account cursor exists', async () => {
    mkdirSync(join(omcRoot, 'email'), { recursive: true });
    writeFileSync(join(omcRoot, 'email', 'state.json'), JSON.stringify({ lastId: 9 }));
    setCursor(5);
    const emitted: ChannelEvent[] = [];
    await poll(config({ trustFrom: true }), mailboxRunner(6, mail('')), emitted);
    expect(emitted).toHaveLength(1);
    expect(cursor()).toBe(6);
  });

  it('starts from the project state file only while the account cursor does not exist', async () => {
    mkdirSync(join(omcRoot, 'email'), { recursive: true });
    writeFileSync(join(omcRoot, 'email', 'state.json'), JSON.stringify({ lastId: 9 }));
    const emitted: ChannelEvent[] = [];
    await poll(config({ trustFrom: true }), mailboxRunner(12, mail('')), emitted);
    expect(emitted).toHaveLength(1);
    expect(cursor()).toBe(12);
  });

  it('moves a renumbered cursor down without delivering, and delivers the next mail', async () => {
    setCursor(9);
    const emitted: ChannelEvent[] = [];
    await poll(config({ trustFrom: true }), mailboxRunner(2, mail('')), emitted);
    expect(emitted).toHaveLength(0);
    expect(cursor()).toBe(2);
    await poll(config({ trustFrom: true }), mailboxRunner(3, mail('')), emitted);
    expect(emitted).toHaveLength(1);
    expect(cursor()).toBe(3);
  });
});

describe('the first poll of an account without a cursor', () => {
  /** The date as himalaya prints it in the envelope list, minute precision, UTC. */
  const when = (minutesAgo: number): string =>
    `${new Date(Date.now() - minutesAgo * 60_000).toISOString().slice(0, 16).replace('T', ' ')}+00:00`;

  it('sends the mail of the window; an envelope without a date takes the Date header of its message, then nothing again', async () => {
    const listed = [
      { id: '51', from: [{ name: null, email: SENDER }], subject: 'old', hasAttachment: false, date: when(180) },
      { id: '52', from: [{ name: null, email: SENDER }], subject: 'new', hasAttachment: false, date: when(5) },
      { id: '53', from: [{ name: null, email: SENDER }], subject: 'newer', hasAttachment: false, date: when(4) },
      { id: '54', from: [{ name: null, email: SENDER }], subject: 'no list date, Date header in window', hasAttachment: false },
      { id: '55', from: [{ name: null, email: SENDER }], subject: 'no list date, Date header old', hasAttachment: false },
    ];
    const run: HimalayaRunner = async (args) => {
      if (args[0] === 'envelope') return JSON.stringify({ envelopes: listed, nextPage: null });
      const minutesAgo = args[2] === '54' ? 2 : args[2] === '55' ? 180 : undefined;
      const date = minutesAgo === undefined ? '' : `Date: ${new Date(Date.now() - minutesAgo * 60_000).toUTCString()}\r\n`;
      return `From: ${SENDER}\r\nSubject: hi\r\nMessage-ID: <${args[2]}@example.org>\r\n${date}\r\nhello\r\n`;
    };
    const emitted: ChannelEvent[] = [];
    const logged: string[] = [];
    const first = () =>
      pollMailbox({
        config: config({ trustFrom: true }),
        omcRoot,
        stateDir: stateDir(),
        mailboxDir: mailboxDir(),
        admits: () => true,
        run,
        emit: async (event) => {
          emitted.push(event);
          return true;
        },
        log: (line) => logged.push(line),
      });
    await first();
    expect(emitted.map((event) => event.eventId)).toEqual(['email-52', 'email-53', 'email-54']);
    expect(cursor()).toBe(55);
    expect(logged.some((line) => line.includes('no cursor'))).toBe(true);
    await first();
    expect(emitted).toHaveLength(3);
  });
});

describe('one poll per account', () => {
  const owner = (pid: number, isAlive: (pid: number) => boolean = () => true): LeaseOwner => ({
    pid,
    now: () => Date.now(),
    isAlive,
  });

  /** The poll of one session: its own lease owner, and an emit that the test controls. */
  const sessionPoll = (lease: LeaseOwner, run: HimalayaRunner, emit: MailboxPoll['emit']): Promise<void> =>
    pollMailbox({
      config: config({ trustFrom: true }),
      omcRoot,
      stateDir: stateDir(),
      mailboxDir: mailboxDir(),
      admits: () => true,
      run,
      emit,
      log: () => undefined,
      lease,
    });

  it('two sessions on one account hand a mail over once: the second one waits for the lease', async () => {
    setCursor(1);
    const emitted: ChannelEvent[] = [];
    let emitStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      emitStarted = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'envelope') {
        return JSON.stringify({ envelopes: [{ id: '2', from: [{ name: null, email: SENDER }], subject: 'hi', hasAttachment: false }], nextPage: null });
      }
      return mail('', args[2]);
    });
    const holding: MailboxPoll['emit'] = async (event) => {
      emitted.push(event);
      emitStarted();
      await gate;
      return true;
    };
    const second: MailboxPoll['emit'] = async (event) => {
      emitted.push(event);
      return true;
    };
    const first = sessionPoll(owner(1001), run, holding);
    await started;
    await sessionPoll(owner(1002), run, second);
    release();
    await first;
    expect(emitted).toHaveLength(1);
    expect(cursor()).toBe(2);
    expect(run.mock.calls.filter((call) => call[0][0] === 'envelope')).toHaveLength(2);
  });

  it('keeps the lease after a poll and gives it up when the source stops', async () => {
    setCursor(1);
    const lists = vi.fn(async (args: readonly string[]) => (args[0] === 'envelope' ? '{"envelopes":[],"nextPage":null}' : ''));
    const listings = (): number => lists.mock.calls.filter(([args]) => args[0] === 'envelope').length;
    await sessionPoll(owner(1001), lists, async () => true);
    expect(holdsLease(leaseFile(stateDir(), AGENT), owner(1001))).toBe(true);
    await sessionPoll(owner(1002), lists, async () => true);
    expect(listings()).toBe(1);
    releaseAccountLease(stateDir(), AGENT, owner(1001));
    await sessionPoll(owner(1002), lists, async () => true);
    expect(listings()).toBe(2);
  });

  it('gives the lease up after three failed listings and takes it back only after one TTL', async () => {
    setCursor(1);
    let now = 1_000_000;
    const clocked = (pid: number): LeaseOwner => ({ pid, now: () => now, isAlive: () => true });
    const failing = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'envelope') throw new Error('himalaya envelope list failed');
      return '';
    });
    const lists = vi.fn(async (args: readonly string[]) => (args[0] === 'envelope' ? '{"envelopes":[],"nextPage":null}' : ''));
    const listings = (): number => lists.mock.calls.filter(([args]) => args[0] === 'envelope').length;
    const lease = leaseFile(stateDir(), AGENT);
    const a = clocked(1001);
    const b = clocked(1002);
    for (let i = 0; i < 3; i += 1) {
      await expect(sessionPoll(a, failing, async () => true)).rejects.toThrow(/envelope list/);
    }
    expect(holdsLease(lease, a)).toBe(false);
    await sessionPoll(b, lists, async () => true);
    expect(holdsLease(lease, b)).toBe(true);
    releaseAccountLease(stateDir(), AGENT, b);
    // The session that gave the lease up does not take it back before one TTL has passed.
    await sessionPoll(a, lists, async () => true);
    expect(listings()).toBe(1);
    now += LEASE_TTL_MS - 1;
    await sessionPoll(a, lists, async () => true);
    expect(listings()).toBe(1);
    now += 1;
    await sessionPoll(a, lists, async () => true);
    expect(listings()).toBe(2);
    expect(holdsLease(lease, a)).toBe(true);
    releaseAccountLease(stateDir(), AGENT, a);
  });

  it('a lease of a session that is gone does not block the poll', async () => {
    setCursor(1);
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(leaseFile(stateDir(), AGENT), JSON.stringify({ pid: 999, refreshedAt: Date.now() }));
    const emitted: ChannelEvent[] = [];
    const run = mailboxRunner(2, mail(''));
    await sessionPoll(owner(1002, () => false), run, async (event) => {
      emitted.push(event);
      return true;
    });
    expect(emitted).toHaveLength(1);
    expect(cursor()).toBe(2);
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
      if (args[0] !== 'envelope') return mail('', args[2]);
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
      return mail('', args[2]);
    });
    const emitted: ChannelEvent[] = [];
    await poll(config({ trustFrom: true }), run, emitted);
    expect(emitted.map((event) => event.eventId)).toEqual(['email-42']);
    expect(cursor()).toBe(42);
  });

  it('sets the cursor at the first start from a listing that exits 3, past the unlisted entry', async () => {
    const run = vi.fn(async (args: readonly string[]) => {
      if (args[0] !== 'envelope') return mail('', args[2]);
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
      if (args[0] !== 'envelope') return mail('', args[2]);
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
    return mail('', args[2]);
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

describe('a body is decoded with its charset', () => {
  it('decodes a windows-1252 quoted-printable body, bytes 0x80-0x9f included', () => {
    const raw = 'Content-Type: text/plain; charset=windows-1252\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n=93a=94 =80\r\n';
    expect(bodyText(raw)).toBe('\u201ca\u201d \u20ac');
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
