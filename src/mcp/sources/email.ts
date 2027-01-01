/**
 * Mailbox source of the omc-channel server. Each poll lists the newest envelopes of the agent's mailbox through the
 * himalaya CLI and sends each envelope above the saved cursor as a channel event, oldest first. A first poll (an account
 * without a cursor and without the project's state file) sends only mail sent in the last 60 minutes
 * (FIRST_POLL_WINDOW_MINUTES); older mail is not sent. The source runs only when OMC_EMAIL=1.
 * One session polls a mailbox at a time, for all projects of the user: the lease and the cursor live in the mail state
 * directory of the Claude config dir (mail/cursor.ts), the threads in the global OMC state directory, under the mailbox
 * address. Replies to mail the source emitted go out through himalaya too, in the thread of that mail.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { startIngress } from '../../ingress/http.js';
import { redactTokens } from '../../notifications/redact.js';
import { registerSourceReply } from '../../notifications/channel-actions.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { type ChannelEvent, type ChannelSourceContext, registerChannelSource } from '../channel-sources.js';
import {
  assertSafeAccount,
  enabledNotifyPlatforms,
  mailStateDir,
  mailJobsPending,
  mailWebhookRoute,
  notifyOwner,
  readTriggerConfig,
  runTriggerPoll,
  type MailTrigger,
  type SessionMail,
  type TriggerConfig,
} from '../../mail/trigger.js';
import {
  cursorFile,
  FIRST_POLL_WINDOW_MINUTES,
  handledFile,
  leaseFile,
  planPoll,
  raiseCursor,
  readCursor,
  readHandled,
  recordHandled,
  startCursor,
  writeCursor,
} from '../../mail/cursor.js';
import {
  acquireLease,
  holdsLease,
  LEASE_TTL_MS,
  type LeaseOwner,
  processLeaseOwner,
  refreshLease,
  releaseLease,
  startLeaseKeepAlive,
} from '../channel-lease.js';
import {
  authenticationResult,
  bodyTextOf,
  decodeHeaderWords,
  dropReason,
  type EmailEnvelope,
  headerValue,
  messageIdOf,
  parseEnvelopeList,
  parseItemErrors,
  parseRawMessage,
  replyMessage,
  replySubject,
  senderAddress,
  type UnlistedEntry,
} from './email-message.js';

const DEFAULT_POLL_SECONDS = 15;
const ENVELOPE_PAGE_SIZE = 100;
const HIMALAYA_TIMEOUT_MS = 120_000;
const HIMALAYA_MAX_BYTES = 64 * 1024 * 1024;
/** Threads kept per mailbox. The oldest go first. */
const MAX_THREADS = 500;
/** The himalaya line the source is written for: the 3.x commands and the --json shapes of 3.0.0. */
const HIMALAYA_REQUIRED = 'himalaya 3.x';

let warnedNoAuthserv = false;

/** The mail that the source emitted or redelivered, by chat id. A reply goes only to its sender. Kept in threads.json of the mailbox. */
interface EmailThread {
  to: string;
  subject: string;
  messageId: string | undefined;
  references: string;
}

/** The mailbox state directory of this session. Set by the source factory; replies read the threads from it. */
let mailboxDir: string | undefined;
let ownAddress: string | undefined;

/** A himalaya read of one message that failed. The poll stops there and keeps the cursor, so the next poll reads it again. */
class ReadFailed extends Error {}

/** Failed reads per envelope id in this session. After MAX_READ_FAILURES the mail is given up, so one mail cannot hold back the rest. */
const readFailures = new Map<number, number>();
/**
 * Failed Date reads of the first poll, per mailbox account and envelope id. A mail with MAX_READ_FAILURES failures is not read again,
 * so one broken mail costs at most MAX_READ_FAILURES reads. Its count is kept until the cursor exists or the mail leaves the listing.
 */
const dateReadFailures = new Map<string, Map<number, number>>();
const MAX_READ_FAILURES = 3;
/** Failed listings in a row per account lease. At MAX_LIST_FAILURES the lease is given up once no mail job waits or runs, and not taken back before its pause ends. */
const listFailures = new Map<string, number>();
const listPauses = new Map<string, number>();
const MAX_LIST_FAILURES = 3;

/** The walks of the listing in one poll, at most. See newEnvelopes. */
const MAX_WALKS = 3;
/** Entries that himalaya could not list, by id and code, already logged in this session. */
const reportedUnlisted = new Set<string>();

export interface EmailConfig {
  /** The agent's own address, lowercase. Mail from it is never sent to the session. */
  address: string;
  pollMs: number;
  /** Authserv-id whose Authentication-Results header is trusted. Required unless trustFrom is set. */
  authservId: string | undefined;
  /** Skips the sender authentication check. */
  trustFrom: boolean;
  skipAttachments: boolean;
}

/**
 * Reads the source settings. OMC_EMAIL_ADDRESS is required; the poll interval is a whole number of seconds.
 * Without OMC_EMAIL_AUTHSERV_ID every mail is dropped, unless OMC_EMAIL_TRUST_FROM=1 turns the check off.
 */
export function readEmailConfig(env: NodeJS.ProcessEnv): EmailConfig {
  const address = env.OMC_EMAIL_ADDRESS?.trim().toLowerCase() ?? '';
  if (!/^[^\s@<>,]+@[^\s@<>,]+$/.test(address)) {
    throw new Error('OMC_EMAIL_ADDRESS must be the mailbox address of the agent');
  }
  const pollSeconds = env.OMC_EMAIL_POLL_SECONDS === undefined ? DEFAULT_POLL_SECONDS : Number(env.OMC_EMAIL_POLL_SECONDS);
  if (!Number.isInteger(pollSeconds) || pollSeconds < 1) {
    throw new Error('OMC_EMAIL_POLL_SECONDS must be a whole number of seconds, at least 1');
  }
  return {
    address,
    pollMs: pollSeconds * 1000,
    authservId: env.OMC_EMAIL_AUTHSERV_ID?.trim().toLowerCase() || undefined,
    trustFrom: env.OMC_EMAIL_TRUST_FROM === '1',
    skipAttachments: env.OMC_EMAIL_SKIP_ATTACHMENTS === '1',
  };
}

/** A himalaya command that printed its result and exited 3: some of its items failed. `stdout` is the printed result. */
export class HimalayaPartial extends Error {
  constructor(
    readonly command: string,
    readonly stdout: string,
  ) {
    super(`himalaya ${command} exited 3: some items failed`);
  }
}

/**
 * Runs himalaya with the arguments as a list, without a shell, and writes `stdin` to it when given. Its output is decoded
 * as `encoding`: utf8 for text, latin1 for a raw mail, where each byte stays one char.
 */
export function runHimalaya(
  args: readonly string[],
  stdin?: string,
  encoding: BufferEncoding = 'utf8',
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'himalaya',
      [...args],
      { encoding, maxBuffer: HIMALAYA_MAX_BYTES, timeout: HIMALAYA_TIMEOUT_MS },
      (error, stdout, stderr) => {
        if (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            reject(new Error('himalaya is not installed or not on PATH'));
            return;
          }
          const command = args.slice(0, 2).join(' ');
          // Exit 3: the command printed its result and some of its items failed. The printed result is still taken.
          if ((error as { code?: unknown }).code === 3) {
            reject(new HimalayaPartial(command, stdout));
            return;
          }
          const detail = redactTokens(stderr.split('\n')[0]?.trim() ?? '');
          reject(new Error(`himalaya ${command} failed${detail ? `: ${detail}` : ''}`));
          return;
        }
        resolve(stdout);
      },
    );
    // A helper that exits before it reads stdin must not raise an uncaught EPIPE; its exit status reaches the callback.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(stdin ?? '');
  });
}

export type HimalayaRunner = (args: readonly string[], stdin?: string, encoding?: BufferEncoding) => Promise<string>;

export interface MailboxPoll {
  config: EmailConfig;
  /** The OMC root of the project: attachments are saved under it. */
  omcRoot: string;
  /** The global state directory of the mailbox: the threads and the pending events. */
  mailboxDir: string;
  /** `<claude config dir>/.omc/mail`, where the account cursor, the handled keys and the lease live. */
  stateDir: string;
  run: HimalayaRunner;
  /** The sender gate. Mail from a sender it refuses is not read further: no attachment is saved and no thread kept. */
  admits: (sender: string) => boolean;
  emit: ChannelSourceContext['emit'];
  log: (line: string) => void;
  /** The mail trigger, on when OMC_MAIL_TRIGGER=1 and trigger.json exists. It takes the whole mailbox while it is on. */
  trigger?: MailTrigger;
  /** The lease holder of this poll. Sessions use their own process; tests inject another owner. */
  lease?: LeaseOwner;
}

/** One page of the listing: its envelopes, the cursor of the next page, and the entries himalaya could not list. */
interface ListedPage {
  envelopes: EmailEnvelope[];
  nextPage: string | undefined;
  unlisted: UnlistedEntry[];
}

interface EmailState {
  /** Id of the newest envelope of the project's old state file. Read only while the account cursor does not exist. */
  lastId: number;
}

/** The refresh timers of the account leases this process holds, by lease file and owner pid. */
const keepAlives = new Map<string, () => void>();

function keepAliveKey(lease: string, owner: LeaseOwner): string {
  return `${lease}\n${owner.pid}`;
}

function stopKeepAlive(lease: string, owner: LeaseOwner): void {
  const key = keepAliveKey(lease, owner);
  keepAlives.get(key)?.();
  keepAlives.delete(key);
}

/**
 * Gives up the account lease of this session when the source stops, so another session takes the account at once. Otherwise
 * the lease is kept for the life of the source: each poll takes or refreshes it, and a timer refreshes it between polls.
 */
export function releaseAccountLease(stateDir: string, account: string, owner: LeaseOwner = processLeaseOwner): void {
  const lease = leaseFile(stateDir, account);
  stopKeepAlive(lease, owner);
  releaseLease(lease, owner);
}

/**
 * One poll. A message that cannot be read stops the poll and keeps the cursor; after MAX_READ_FAILURES reads it is given
 * up. Any other failure of one message is logged and skipped. The cursor moves past each envelope that is handled or
 * given up; a failed list leaves it where it was, so the next poll retries.
 */
export async function pollMailbox(poll: MailboxPoll): Promise<void> {
  assertSafeAccount(poll.config.address);
  const owner = poll.lease ?? processLeaseOwner;
  const lease = leaseFile(poll.stateDir, poll.config.address);
  const key = keepAliveKey(lease, owner);
  // A session that gave the lease up after failed listings does not take it back before its pause has passed.
  if (owner.now() < (listPauses.get(key) ?? 0)) return;
  // Without the account lease this session does not list the mailbox and does not touch the cursor. A session that lost the
  // lease stops refreshing it, and tries again on its next poll.
  if (!takeLease(lease, owner)) {
    stopKeepAlive(lease, owner);
    return;
  }
  if (!keepAlives.has(key)) keepAlives.set(key, startLeaseKeepAlive(lease, owner));
  const lastUid = startCursor(readCursor(cursorFile(poll.stateDir, poll.config.address)), () => legacyLastId(poll.omcRoot))?.lastUid;
  let listing: Listing;
  try {
    listing = await listMailbox(poll, lastUid);
  } catch (error) {
    const failures = (listFailures.get(key) ?? 0) + 1;
    listFailures.set(key, failures);
    if (failures < MAX_LIST_FAILURES) throw error;
    // A trigger job that runs or waits keeps the lease: its commit needs the lease, and another holder would run its mail
    // again. The lease is refreshed meanwhile and the next poll lists again; a listing that succeeds resets the count.
    if (poll.trigger !== undefined && mailJobsPending(poll.trigger)) {
      if (failures === MAX_LIST_FAILURES) {
        poll.log(`mailbox listing failed ${failures} times in a row: the mail lease is kept until the queued mail jobs finish`);
      }
      throw error;
    }
    // Three listings in a row failed: this session releases the lease and pauses its polls for one TTL, then takes the lease back.
    // No hand-over to another session is promised.
    listFailures.delete(key);
    stopKeepAlive(lease, owner);
    releaseLease(lease, owner);
    listPauses.set(key, owner.now() + LEASE_TTL_MS);
    poll.log(`mailbox listing failed ${failures} times in a row: this session releases the mail lease and pauses its polls for ${LEASE_TTL_MS / 1000} s`);
    throw error;
  }
  listFailures.delete(key);
  await pollLeased(poll, lease, owner, listing);
}

/** Takes the lease, or refreshes it when `owner` already holds it. A stale lease of a dead holder is replaced. */
function takeLease(path: string, owner: LeaseOwner): boolean {
  return refreshLease(path, owner) || acquireLease(path, owner);
}

/**
 * Reads the Date header of each envelope the listing shows without a date. A mail given up after MAX_READ_FAILURES failures stays
 * without a date, unread, and the cursor moves past it. Counts of mails that left the listing are dropped.
 */
async function readDates(poll: MailboxPoll, envelopes: Listing['envelopes']): Promise<void> {
  const account = poll.config.address;
  const failures = dateReadFailures.get(account) ?? new Map<number, number>();
  dateReadFailures.set(account, failures);
  const listed = new Set(envelopes.map((envelope) => envelope.id));
  for (const id of failures.keys()) {
    if (!listed.has(id)) failures.delete(id);
  }
  for (const envelope of envelopes) {
    if (envelope.sentMs !== undefined) continue;
    const count = failures.get(envelope.id) ?? 0;
    if (count >= MAX_READ_FAILURES) continue;
    try {
      envelope.sentMs = await headerDateMs(poll, envelope.id);
      failures.delete(envelope.id);
    } catch (error) {
      if (!(error instanceof ReadFailed)) throw error;
      failures.set(envelope.id, count + 1);
      if (count + 1 < MAX_READ_FAILURES) throw error;
      poll.log(`email ${envelope.id} skipped after ${count + 1} failed Date reads: ${errorMessage(error)}`);
    }
  }
}

async function pollLeased(poll: MailboxPoll, lease: string, owner: LeaseOwner, listing: Listing): Promise<void> {
  const { envelopes } = listing;
  const file = cursorFile(poll.stateDir, poll.config.address);
  const own = readCursor(file);
  const stored = startCursor(own, () => legacyLastId(poll.omcRoot));
  // Without a cursor the poll plans by sent time, the trigger too. An envelope the listing shows without a usable date takes the
  // Date header of its message, so the window still applies. A Date header that cannot be read stops the poll and keeps the
  // cursor, until MAX_READ_FAILURES reads have failed; then the message is skipped with a log line and not read again.
  if (stored === undefined) {
    await readDates(poll, envelopes);
  } else {
    dateReadFailures.delete(poll.config.address);
  }
  // While the trigger is on it takes every envelope of the mailbox: one mail, one handler. Nothing goes to the session here.
  if (poll.trigger !== undefined) {
    await runTriggerPoll(poll.trigger, envelopes, poll.run);
    return;
  }
  let notBeforeMs: number | undefined;
  if (stored === undefined) {
    notBeforeMs = Date.now() - FIRST_POLL_WINDOW_MINUTES * 60_000;
    poll.log(`no cursor and no email/state.json: sending only mail of the last ${FIRST_POLL_WINDOW_MINUTES} minutes`);
  }
  const plan = planPoll(envelopes, stored, notBeforeMs);
  if (plan.renumbered) {
    poll.log(`mailbox UIDs fell below the cursor ${stored?.lastUid ?? 0}: cursor moved to ${plan.base.lastUid}, nothing delivered`);
  }
  // The cursor is written only while this session still holds the lease.
  if (!holdsLease(lease, owner)) return;
  if (own?.lastUid !== plan.base.lastUid) writeCursor(file, plan.base);
  if (stored === undefined) dateReadFailures.delete(poll.config.address);
  const fresh = envelopes.filter((envelope) => plan.fresh.includes(envelope.id)).sort((a, b) => a.id - b.id);
  for (const envelope of fresh) {
    if (!holdsLease(lease, owner)) {
      poll.log('mail lease lost: the next poll goes on from the cursor');
      return;
    }
    try {
      await handleEnvelope(envelope, poll);
      readFailures.delete(envelope.id);
    } catch (error) {
      if (!(error instanceof ReadFailed)) {
        poll.log(`email ${envelope.id} failed: ${errorMessage(error)}`);
      } else {
        const failures = (readFailures.get(envelope.id) ?? 0) + 1;
        if (failures < MAX_READ_FAILURES) {
          readFailures.set(envelope.id, failures);
          throw error;
        }
        readFailures.delete(envelope.id);
        poll.log(`email ${envelope.id} given up after ${failures} failed reads: ${errorMessage(error)}`);
      }
    }
    if (!holdsLease(lease, owner)) {
      poll.log('mail lease lost: the cursor is not moved');
      return;
    }
    raiseCursor(file, envelope.id);
  }
  // A first poll ends with the cursor past everything listed, so mail older than the window above the oldest delivered UID
  // is not sent by a later poll.
  if (stored === undefined && holdsLease(lease, owner)) {
    raiseCursor(file, listing.highest);
  }
}

/**
 * The Date header of one message in ms. Undefined, with a log line, when the header is missing or is no date: such a mail is not
 * sent by the first poll. A failed read throws ReadFailed.
 */
async function headerDateMs(poll: MailboxPoll, id: number): Promise<number | undefined> {
  const value = headerValue(parseRawMessage(await readMessage(poll, id)).headers, 'date');
  const ms = value === undefined ? Number.NaN : Date.parse(value);
  if (Number.isNaN(ms)) {
    poll.log(`email ${id} not sent by the first poll: no readable Date header`);
    return undefined;
  }
  return ms;
}

/** Fails with one readable line unless the himalaya on PATH is the 3.x line. The source calls it once, at start. */
export async function checkHimalaya(run: HimalayaRunner): Promise<void> {
  let output: string;
  try {
    output = await run(['--version']);
  } catch (error) {
    throw new Error(`${HIMALAYA_REQUIRED} is required: ${errorMessage(error)}`);
  }
  if (/(\d+)\.\d+\.\d+/.exec(output)?.[1] !== '3') {
    throw new Error(`${HIMALAYA_REQUIRED} is required, found: ${output.trim().split('\n')[0] || 'no version'}`);
  }
}

/** The himalaya command that lists one page of envelopes, newest first. The attachment flag is asked for, or the listing does not say. */
function listCommand(page: string | undefined): string[] {
  return [
    'envelope',
    'list',
    '--page-size',
    String(ENVELOPE_PAGE_SIZE),
    '--has-attachment',
    ...(page === undefined ? [] : ['--page-token', page]),
    '--json',
  ];
}

/** The envelopes a poll plans with, and the highest id the mailbox showed, unlisted entries included. */
interface Listing {
  envelopes: EmailEnvelope[];
  highest: number;
}

/**
 * The listing of one poll. Without a cursor it is the first page. With one it is the mail above the cursor; when there is
 * none and the whole head of the mailbox is below the cursor, the head is returned, so the plan sees the renumbering.
 */
async function listMailbox(poll: MailboxPoll, lastUid: number | undefined): Promise<Listing> {
  if (lastUid === undefined) {
    const head = await listPage(poll, undefined);
    return { envelopes: head.envelopes, highest: Math.max(0, ...listingIds(head)) };
  }
  const { envelopes, head } = await newEnvelopes(poll, lastUid);
  const highest = Math.max(0, ...listingIds(head), ...envelopes.map((envelope) => envelope.id));
  return { envelopes: envelopes.length === 0 && highest < lastUid ? head.envelopes : envelopes, highest };
}

/**
 * The envelopes above the cursor, oldest first. Himalaya numbers the pages by position, so a mail deleted between two pages
 * can move an older mail across a page boundary that was already read. The first walk that brings mail is confirmed by a
 * second one. After that a walk repeats only for a mail whose id is below the newest of the first walk: that is the shifted
 * mail. Mail that arrives during the walks has a higher id and does not repeat them, so a steady flow of new mail cannot
 * hold the poll back. The walks are at most MAX_WALKS. `head` is the first page of the first walk.
 */
async function newEnvelopes(poll: MailboxPoll, lastId: number): Promise<{ envelopes: EmailEnvelope[]; head: ListedPage }> {
  let head: ListedPage | undefined;
  const found = new Map<number, EmailEnvelope>();
  let newest = Number.NEGATIVE_INFINITY;
  for (let walk = 1; walk <= MAX_WALKS; walk += 1) {
    let fresh = false;
    let shifted = false;
    const walked = await walkAbove(poll, lastId);
    head ??= walked.head;
    for (const envelope of walked.above) {
      if (found.has(envelope.id)) continue;
      found.set(envelope.id, envelope);
      fresh = true;
      if (walk === 1) newest = Math.max(newest, envelope.id);
      else if (envelope.id < newest) shifted = true;
    }
    const again = walk === 1 ? fresh : shifted;
    if (!again) break;
  }
  return { envelopes: [...found.values()].sort((a, b) => a.id - b.id), head: head as ListedPage };
}

/**
 * One walk of the listing: the envelopes above the cursor, page by page, down to the first page whose oldest entry is not above
 * the cursor plus one. Every older page is already handled.
 */
async function walkAbove(poll: MailboxPoll, lastId: number): Promise<{ above: EmailEnvelope[]; head: ListedPage }> {
  let head: ListedPage | undefined;
  const above: EmailEnvelope[] = [];
  let page: string | undefined;
  do {
    const listing = await listPage(poll, page);
    head ??= listing;
    above.push(...listing.envelopes.filter((envelope) => envelope.id > lastId));
    const oldest = Math.min(Number.POSITIVE_INFINITY, ...listingIds(listing));
    page = listing.nextPage !== undefined && oldest > lastId + 1 ? listing.nextPage : undefined;
  } while (page !== undefined);
  return { above, head: head as ListedPage };
}

/**
 * One page of the listing. Exit 3 is taken when its `errors` name the entries that could not be listed. Those entries are logged
 * by id and code only, never with their content; any other failure stays an error.
 */
async function listPage(poll: MailboxPoll, page: string | undefined): Promise<ListedPage> {
  let text: string;
  try {
    text = await poll.run(listCommand(page));
  } catch (error) {
    if (!(error instanceof HimalayaPartial) || parseItemErrors(error.stdout).length === 0) throw error;
    text = error.stdout;
  }
  const unlisted = parseItemErrors(text);
  for (const entry of unlisted) {
    const key = `${entry.id ?? 'unknown'} ${entry.code ?? 'unknown'}`;
    if (reportedUnlisted.has(key)) continue;
    reportedUnlisted.add(key);
    poll.log(`email ${entry.id ?? 'unknown'} not listed by himalaya: ${entry.code ?? 'no code'}`);
  }
  return { ...parseEnvelopeList(text), unlisted };
}

/** The ids of one page: those of its envelopes and those of the entries that could not be listed. */
function listingIds(listing: ListedPage): number[] {
  return [
    ...listing.envelopes.map((envelope) => envelope.id),
    ...listing.unlisted.flatMap((entry) => (entry.id === undefined ? [] : [entry.id])),
  ];
}

async function handleEnvelope(envelope: EmailEnvelope, poll: MailboxPoll): Promise<void> {
  const { config, log } = poll;
  if (envelope.from === config.address) {
    log(`email ${envelope.id} dropped: sent by the agent itself`);
    return;
  }
  const message = parseRawMessage(await readMessage(poll, envelope.id));
  const sender = senderAddress(message.headers);
  const reason = dropReason(message.headers, config.address);
  if (sender === undefined || reason !== undefined) {
    log(`email ${envelope.id} dropped: ${reason ?? 'no sender address'}`);
    return;
  }
  if (!config.trustFrom) {
    if (config.authservId === undefined) {
      if (!warnedNoAuthserv) {
        warnedNoAuthserv = true;
        log('OMC_EMAIL_AUTHSERV_ID is not set: every mail is dropped until it is set or OMC_EMAIL_TRUST_FROM=1');
      }
      log(`email ${envelope.id} dropped: no authserv-id pinned`);
      return;
    }
    const check = authenticationResult(message.headers, config.authservId, sender);
    if (!check.ok) {
      log(`email ${envelope.id} dropped: ${check.reason}`);
      return;
    }
  }
  if (!poll.admits(sender)) {
    log(`email ${envelope.id} dropped: sender not allowed`);
    return;
  }
  // A Message-ID that the trigger or a push already handed over is not handed over again.
  const messageId = messageIdOf(headerValue(message.headers, 'message-id'));
  const handledKey = messageId === undefined ? undefined : `mid:${messageId}`;
  const handledPath = handledFile(poll.stateDir, config.address);
  if (handledKey !== undefined && readHandled(handledPath).includes(handledKey)) {
    log(`email ${envelope.id} dropped: already handled`);
    return;
  }
  const subject = decodeHeaderWords(headerValue(message.headers, 'subject') ?? '');
  const accepted = await sendToSession(sessionDeps(poll), {
    envelopeId: envelope.id,
    hasAttachment: envelope.hasAttachment,
    eventId: `email-${envelope.id}`,
    sender,
    subject,
    messageId,
    references: headerValue(message.headers, 'references') ?? '',
    content: (attachments) => {
      const lines = [`From: ${sender}`, `Subject: ${subject}`];
      if (attachments !== undefined) lines.push(`Attachments: ${attachments}`);
      return `${lines.join('\n')}\n\n${bodyTextOf(message)}`;
    },
  });
  if (accepted && handledKey !== undefined) recordHandled(handledPath, handledKey);
}

/** What the session path needs from the source: the directories, the sender gate, the himalaya runner, the channel emit and the switch. */
interface SessionDeps {
  omcRoot: string;
  mailboxDir: string;
  admits: MailboxPoll['admits'];
  run: HimalayaRunner;
  emit: ChannelSourceContext['emit'];
  log: (line: string) => void;
  skipAttachments: boolean;
}

function sessionDeps(poll: MailboxPoll): SessionDeps {
  const { omcRoot, mailboxDir, admits, run, emit, log } = poll;
  return { omcRoot, mailboxDir, admits, run, emit, log, skipAttachments: poll.config.skipAttachments };
}

/**
 * The one path by which an admitted mail reaches the session: its attachments, the thread for a reply, and the channel
 * event. The mailbox source and the mail trigger's inject both use it. Resolves to false when the sender gate or the
 * channel refuses; a refused sender gets no attachment saved and no thread kept.
 */
async function sendToSession(deps: SessionDeps, mail: SessionMail): Promise<boolean> {
  if (!deps.admits(mail.sender)) return false;
  let attachments: string | undefined;
  if (mail.envelopeId !== undefined && mail.hasAttachment && !deps.skipAttachments) {
    try {
      attachments = await saveAttachments(deps, mail.envelopeId);
    } catch (error) {
      deps.log(`email ${mail.envelopeId} attachments not saved: ${errorMessage(error)}`);
    }
  }
  const chatId = mail.messageId ?? mail.eventId;
  const thread: EmailThread = { to: mail.sender, subject: mail.subject, messageId: mail.messageId, references: mail.references };
  const event: ChannelEvent = {
    content: mail.content(attachments),
    sender: mail.sender,
    eventId: mail.eventId,
    meta: mail.envelopeId === undefined ? { chat_id: chatId } : { chat_id: chatId, email_id: mail.envelopeId },
    reply: thread,
  };
  // The thread is stored before the event goes out, so a reply that follows at once finds it. A refused event gives the
  // previous thread of this chat id back.
  const previous = readThreads(deps.mailboxDir)[chatId];
  storeThread(deps.mailboxDir, chatId, thread);
  const accepted = await deps.emit(event);
  if (!accepted) storeThread(deps.mailboxDir, chatId, previous);
  return accepted;
}

async function readMessage(poll: MailboxPoll, id: number): Promise<string> {
  try {
    // Latin1: the raw bytes of the mail survive, and the charset of each part decides its text.
    return await poll.run(['message', 'read', String(id), '--raw'], undefined, 'latin1');
  } catch (error) {
    throw new ReadFailed(errorMessage(error));
  }
}

/** Takes back the thread of a mail that is sent again after a restart, when threads.json no longer holds it. */
function restoreThread(chatId: string, reply: unknown): void {
  const { to, subject, messageId, references } = (reply ?? {}) as Partial<EmailThread>;
  if (typeof to !== 'string' || typeof subject !== 'string' || typeof references !== 'string') return;
  const dir = mailboxStateDir();
  if (readThreads(dir)[chatId] !== undefined) return;
  storeThread(dir, chatId, { to, subject, messageId: typeof messageId === 'string' ? messageId : undefined, references });
}

/** Sends a reply in the thread of an emitted mail. The recipient is the sender of that mail, never the model's choice. */
async function replyToEmail(chatId: string, text: string): Promise<string> {
  const thread = mailboxDir === undefined ? undefined : readThreads(mailboxDir)[chatId];
  if (thread === undefined || ownAddress === undefined) {
    throw new Error(`no mail thread for chat_id ${chatId} in this session`);
  }
  const references = [thread.references, thread.messageId].filter((value) => value !== '').join(' ');
  const outgoing = replyMessage({
      from: ownAddress,
      to: thread.to,
      subject: replySubject(thread.subject),
      inReplyTo: thread.messageId,
      references,
      body: text,
    });
  try {
    await runHimalaya(['message', 'send'], outgoing);
  } catch (error) {
    // Exit 3: the message went out and something after the send failed (the copy, a flag). Sending again would send twice.
    if (!(error instanceof HimalayaPartial)) throw error;
    return 'sent, but himalaya reported a failure after the send: do not send this reply again';
  }
  return 'sent';
}

/** Saves the attachments of one message under the OMC root of the project and returns that directory. */
async function saveAttachments(deps: SessionDeps, id: number): Promise<string> {
  const dir = join(deps.omcRoot, 'email', String(id));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await deps.run(['attachment', 'download', String(id), '--dir', dir]);
  return dir;
}

/**
 * The source factory: checks that himalaya is the 3.x line, then runs the mailbox. A failed check logs one error and the
 * source stays off; the other sources are not affected.
 */
function emailSource(ctx: ChannelSourceContext): void {
  const config = readEmailConfig(process.env);
  if (config.trustFrom) {
    console.error('[omc-channel] email: OMC_EMAIL_TRUST_FROM=1 turns sender authentication off (From can be forged)');
  }
  ownAddress = config.address;
  const dir = mailboxDirOf(config.address);
  mailboxDir = dir;
  checkHimalaya(runHimalaya)
    .then(async () => {
      let trigger: MailTrigger | undefined;
      // The trigger's start checks mailauth with the same import as admission, so the first poll waits for it.
      if (process.env.OMC_MAIL_TRIGGER === '1') {
        trigger = await startMailTrigger(ctx, config, dir).catch((error: unknown) => {
          console.error(`[omc-channel] mail trigger off: ${errorMessage(error)}`);
          return undefined;
        });
      }
      if (!ctx.signal.aborted) startPolling(ctx, config, dir, trigger);
    })
    .catch((error: unknown) => {
      console.error(`[omc-channel] email: ${errorMessage(error)}`);
    });
}

/** The poll of this session: its directories, the himalaya runner, the sender gate and the channel. */
function mailboxPoll(ctx: ChannelSourceContext, config: EmailConfig, dir: string): MailboxPoll {
  return {
    config,
    omcRoot: ctx.omcRoot,
    mailboxDir: dir,
    stateDir: mailStateDir(),
    run: runHimalaya,
    admits: ctx.admits ?? (() => false),
    emit: ctx.emit,
    log: (line) => console.error(`[omc-channel] ${line}`),
  };
}

/**
 * Polls at once and then every pollMs until the server stops. A session that finds the account lease held by another one
 * (in any project) does not list the mailbox and tries again on its next poll.
 */
function startPolling(ctx: ChannelSourceContext, config: EmailConfig, dir: string, trigger: MailTrigger | undefined): void {
  let running = false;
  const tick = (): void => {
    if (running) return;
    running = true;
    pollMailbox({ ...mailboxPoll(ctx, config, dir), trigger })
      .catch((error: unknown) => {
        console.error(`[omc-channel] email: ${errorMessage(error)}`);
      })
      .finally(() => {
        running = false;
      });
  };
  tick();
  const timer = setInterval(tick, config.pollMs);
  ctx.signal.addEventListener(
    'abort',
    () => {
      clearInterval(timer);
      releaseAccountLease(mailStateDir(), config.address);
    },
    { once: true },
  );
}

/** The global state directory of the mailbox at `address`: the cursor, the threads, the pending events and the lease. */
function mailboxDirOf(address: string): string {
  return getGlobalOmcStatePath('email', encodeURIComponent(address));
}

/** The state directory the environment names. It does not throw: a missing address fails in the factory, not here. */
function mailboxStateDir(): string {
  return mailboxDirOf((process.env.OMC_EMAIL_ADDRESS ?? '').trim().toLowerCase());
}

/** True when OMC_EMAIL=1 asks for the mailbox source. The server registers it only then. */
export function emailSourceEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_EMAIL === '1';
}

/**
 * The mail trigger of this session, built from trigger.json in the mail state directory. It is off when that file is absent.
 * Its push receiver starts only when the file names an ingress port. The token is never logged.
 */
async function startMailTrigger(ctx: ChannelSourceContext, config: EmailConfig, dir: string): Promise<MailTrigger | undefined> {
  const log = (line: string) => console.error(`[omc-channel] ${line}`);
  const stateDir = mailStateDir();
  let triggerConfig: TriggerConfig | undefined;
  try {
    triggerConfig = await readTriggerConfig(stateDir, config.authservId);
  } catch (error) {
    log(`mail trigger off: ${errorMessage(error)}`);
    return undefined;
  }
  if (triggerConfig === undefined) {
    log('OMC_MAIL_TRIGGER=1 but no trigger.json in the mail state directory: the mail trigger stays off');
    return undefined;
  }
  // The normal path of this source, for the mail the trigger hands over. It keeps the same account cursor as the trigger.
  const poll = mailboxPoll(ctx, config, dir);
  const trigger: MailTrigger = {
    account: config.address,
    stateDir,
    config: triggerConfig,
    session: (mail) => sendToSession(sessionDeps(poll), mail),
    passThrough: (envelope) => handleEnvelope(envelope, poll),
    legacyCursor: () => legacyLastId(ctx.omcRoot),
    platforms: enabledNotifyPlatforms,
    notify: notifyOwner,
    log,
  };
  const ingress = triggerConfig.ingress;
  if (ingress !== undefined) {
    startIngress({ port: ingress.port, token: ingress.token, routes: [mailWebhookRoute(trigger)] })
      .then((server) => {
        ctx.signal.addEventListener('abort', () => void server.close().catch(() => undefined), { once: true });
        log(`mail hook listening on 127.0.0.1:${server.port}`);
      })
      .catch((error: unknown) => log(`mail hook not started: ${errorMessage(error)}`));
  }
  return trigger;
}

/** Registers the source. Called by the server only when OMC_EMAIL=1. */
export function registerEmailSource(): void {
  // The lease lives in mailboxStateDir, shared by all projects. After three failed listings this session releases the lease and
  // pauses its own polls (pollMailbox); no runtime is handed the lease. No hand-over to another session is promised.
  registerChannelSource('email', emailSource, { singleton: true, durable: true, stateDir: mailboxStateDir, restoreReply: restoreThread });
  registerSourceReply('email', replyToEmail);
}

function readThreads(dir: string): Record<string, EmailThread> {
  return (readJson(join(dir, 'threads.json')) ?? {}) as Record<string, EmailThread>;
}

/** Sets the thread of a chat id, or removes it when `thread` is undefined. The oldest threads beyond MAX_THREADS go. */
function storeThread(dir: string, chatId: string, thread: EmailThread | undefined): void {
  const threads = readThreads(dir);
  delete threads[chatId];
  if (thread !== undefined) threads[chatId] = thread;
  const keys = Object.keys(threads);
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_THREADS))) delete threads[key];
  writeJson(join(dir, 'threads.json'), threads);
}

function readState(path: string): EmailState | undefined {
  const parsed = readJson(path) as Partial<EmailState> | undefined;
  if (parsed === undefined) return undefined;
  if (typeof parsed.lastId !== 'number' || !Number.isSafeInteger(parsed.lastId) || parsed.lastId < 0) {
    throw new Error(`${path} has no valid lastId`);
  }
  return { lastId: parsed.lastId };
}

/** The parsed JSON file, or undefined when it does not exist. */
function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const staged = `${path}.tmp`;
  writeFileSync(staged, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(staged, path);
}

/** The lastId of the project's old state file. Only the first poll of an account without its own cursor reads it. */
function legacyLastId(omcRoot: string): number | undefined {
  return readState(join(omcRoot, 'email', 'state.json'))?.lastId;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
