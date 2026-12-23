import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdsLease, LEASE_TTL_MS, type LeaseOwner } from '../../channel-lease.js';
import type { ChannelEvent } from '../../channel-sources.js';
import { cursorFile, leaseFile } from '../../../mail/cursor.js';
import { replyMessage } from '../email-message.js';
import {
  type EmailConfig,
  emailSourceEnabled,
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

function mail(extraHeaders: string): string {
  return `From: ${SENDER}\r\nSubject: hi\r\nMessage-ID: <m@example.org>\r\n${extraHeaders}\r\nhello\r\n`;
}

/** A himalaya stand-in: one envelope with the given id, and the raw message for the export. */
function mailboxRunner(id: number, raw: string, exportFails = false): HimalayaRunner {
  return vi.fn(async (args: readonly string[]) => {
    if (args[0] === 'envelope') return JSON.stringify([{ id, from: SENDER, subject: 'hi', has_attachment: false }]);
    if (args[0] === 'message') {
      if (exportFails) throw new Error('himalaya message export failed');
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
    run,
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

  it('sends only the mail of the window, and nothing older or undated, then nothing again', async () => {
    const listed = [
      { id: 51, from: SENDER, subject: 'old', has_attachment: false, date: when(180) },
      { id: 52, from: SENDER, subject: 'new', has_attachment: false, date: when(5) },
      { id: 53, from: SENDER, subject: 'newer', has_attachment: false, date: when(4) },
      { id: 54, from: SENDER, subject: 'undated', has_attachment: false },
    ];
    const run: HimalayaRunner = async (args) => {
      if (args[0] === 'envelope') return JSON.stringify(listed);
      return `From: ${SENDER}\r\nSubject: hi\r\nMessage-ID: <${args[2]}@example.org>\r\n\r\nhello\r\n`;
    };
    const emitted: ChannelEvent[] = [];
    const logged: string[] = [];
    const first = () =>
      pollMailbox({
        config: config({ trustFrom: true }),
        omcRoot,
        stateDir: stateDir(),
        run,
        emit: async (event) => {
          emitted.push(event);
          return true;
        },
        log: (line) => logged.push(line),
      });
    await first();
    expect(emitted.map((event) => event.eventId)).toEqual(['email-52', 'email-53']);
    expect(cursor()).toBe(54);
    expect(logged.some((line) => line.includes('no cursor'))).toBe(true);
    await first();
    expect(emitted).toHaveLength(2);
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
    pollMailbox({ config: config({ trustFrom: true }), omcRoot, stateDir: stateDir(), run, emit, log: () => undefined, lease });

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
      if (args[0] === 'envelope') return JSON.stringify([{ id: 2, from: SENDER, subject: 'hi', has_attachment: false }]);
      return mail('');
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
    expect(run.mock.calls.filter((call) => call[0][0] === 'envelope')).toHaveLength(1);
  });

  it('keeps the lease after a poll and gives it up when the source stops', async () => {
    setCursor(1);
    const lists = vi.fn(async (args: readonly string[]) => (args[0] === 'envelope' ? '[]' : ''));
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
    const lists = vi.fn(async (args: readonly string[]) => (args[0] === 'envelope' ? '[]' : ''));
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
  it('keeps the cursor when the export fails, and emits the mail on the next poll', async () => {
    setCursor(20);
    const emitted: ChannelEvent[] = [];
    await expect(poll(config({ trustFrom: true }), mailboxRunner(21, mail(''), true), emitted)).rejects.toThrow(/export/);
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

describe('reply and switch', () => {
  it('refuses a reply body with an MML directive, which himalaya would turn into an attachment', () => {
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
