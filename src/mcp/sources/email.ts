/**
 * Mailbox source of the omc-channel server. Each poll lists the newest envelopes of the agent's mailbox through the
 * himalaya CLI and sends each envelope above the saved cursor as a channel event, oldest first. The first poll only
 * sets the cursor, so mail that arrived before the source started is not sent. The source runs only when OMC_EMAIL=1.
 * One session polls a mailbox at a time, for all projects of the user: the lease, the cursor and the threads of a
 * mailbox live in the global OMC state directory, under the mailbox address. Replies to mail the source emitted go out
 * through himalaya too, in the thread of that mail.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { redactTokens } from '../../notifications/redact.js';
import { registerSourceReply } from '../../notifications/channel-actions.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { type ChannelEvent, type ChannelSourceContext, registerChannelSource } from '../channel-sources.js';
import { acquireLease, LEASE_REFRESH_MS, processLeaseOwner, refreshLease, releaseLease } from '../channel-lease.js';
import {
  authenticationResult,
  bodyText,
  decodeHeaderWords,
  dropReason,
  type EmailEnvelope,
  headerValue,
  messageIdOf,
  parseEnvelopeList,
  parseItemErrors,
  parseMessage,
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

/** The mail that the source emitted, by chat id. A reply goes only to its sender. Kept in threads.json of the mailbox. */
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
const MAX_READ_FAILURES = 3;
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

/** Runs himalaya with the arguments as a list, without a shell, and writes `stdin` to it when given. */
export function runHimalaya(args: readonly string[], stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'himalaya',
      [...args],
      { encoding: 'utf8', maxBuffer: HIMALAYA_MAX_BYTES, timeout: HIMALAYA_TIMEOUT_MS },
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

export type HimalayaRunner = (args: readonly string[], stdin?: string) => Promise<string>;

export interface MailboxPoll {
  config: EmailConfig;
  /** The OMC root of the project: attachments are saved under it. */
  omcRoot: string;
  /** The global state directory of the mailbox: the cursor and the threads. */
  mailboxDir: string;
  run: HimalayaRunner;
  /** The sender gate. Mail from a sender it refuses is not read further: no attachment is saved and no thread kept. */
  admits: (sender: string) => boolean;
  emit: ChannelSourceContext['emit'];
  log: (line: string) => void;
}

/** One page of the listing: its envelopes, the cursor of the next page, and the entries himalaya could not list. */
interface ListedPage {
  envelopes: EmailEnvelope[];
  nextPage: string | undefined;
  unlisted: UnlistedEntry[];
}

interface EmailState {
  /** Id of the newest envelope already handled. */
  lastId: number;
}

/**
 * One poll. A message that cannot be read stops the poll and keeps the cursor; after MAX_READ_FAILURES reads it is given
 * up. Any other failure of one message is logged and skipped. The cursor moves past each envelope that is handled or
 * given up; a failed list leaves it where it was, so the next poll retries.
 */
export async function pollMailbox(poll: MailboxPoll): Promise<void> {
  const statePath = join(poll.mailboxDir, 'state.json');
  const state = readState(statePath);
  if (state === undefined) {
    const listing = await listPage(poll, undefined);
    writeJson(statePath, { lastId: Math.max(0, ...listingIds(listing)) });
    return;
  }
  const fresh = await newEnvelopes(poll, state.lastId);
  for (const envelope of fresh) {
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
    writeJson(statePath, { lastId: envelope.id });
  }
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

/**
 * The envelopes above the cursor, oldest first. Himalaya numbers the pages by position, so a mail deleted between two pages
 * can move an older mail across a page boundary that was already read. The first walk that brings mail is confirmed by a
 * second one. After that a walk repeats only for a mail whose id is below the newest of the first walk: that is the shifted
 * mail. Mail that arrives during the walks has a higher id and does not repeat them, so a steady flow of new mail cannot
 * hold the poll back. The walks are at most MAX_WALKS.
 */
async function newEnvelopes(poll: MailboxPoll, lastId: number): Promise<EmailEnvelope[]> {
  const found = new Map<number, EmailEnvelope>();
  let newest = Number.NEGATIVE_INFINITY;
  for (let walk = 1; walk <= MAX_WALKS; walk += 1) {
    let fresh = false;
    let shifted = false;
    for (const envelope of await walkAbove(poll, lastId)) {
      if (found.has(envelope.id)) continue;
      found.set(envelope.id, envelope);
      fresh = true;
      if (walk === 1) newest = Math.max(newest, envelope.id);
      else if (envelope.id < newest) shifted = true;
    }
    const again = walk === 1 ? fresh : shifted;
    if (!again) break;
  }
  return [...found.values()].sort((a, b) => a.id - b.id);
}

/**
 * One walk of the listing: the envelopes above the cursor, page by page, down to the first page whose oldest entry is not above
 * the cursor plus one. Every older page is already handled.
 */
async function walkAbove(poll: MailboxPoll, lastId: number): Promise<EmailEnvelope[]> {
  const above: EmailEnvelope[] = [];
  let page: string | undefined;
  do {
    const listing = await listPage(poll, page);
    above.push(...listing.envelopes.filter((envelope) => envelope.id > lastId));
    const oldest = Math.min(Number.POSITIVE_INFINITY, ...listingIds(listing));
    page = listing.nextPage !== undefined && oldest > lastId + 1 ? listing.nextPage : undefined;
  } while (page !== undefined);
  return above;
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
  const raw = await readMessage(poll, envelope.id);
  const message = parseMessage(raw);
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
  let attachments: string | undefined;
  if (envelope.hasAttachment && !config.skipAttachments) {
    try {
      attachments = await saveAttachments(envelope, poll);
    } catch (error) {
      log(`email ${envelope.id} attachments not saved: ${errorMessage(error)}`);
    }
  }
  const subject = decodeHeaderWords(headerValue(message.headers, 'subject') ?? '');
  const messageId = messageIdOf(headerValue(message.headers, 'message-id'));
  const chatId = messageId ?? `email-${envelope.id}`;
  const lines = [`From: ${sender}`, `Subject: ${subject}`];
  if (attachments !== undefined) lines.push(`Attachments: ${attachments}`);
  const event: ChannelEvent = {
    content: `${lines.join('\n')}\n\n${bodyText(raw)}`,
    sender,
    eventId: `email-${envelope.id}`,
    meta: { chat_id: chatId, email_id: envelope.id },
  };
  // The thread is stored before the event goes out, so a reply that follows at once finds it. A refused event gives the
  // previous thread of this chat id back.
  const previous = readThreads(poll.mailboxDir)[chatId];
  storeThread(poll.mailboxDir, chatId, {
    to: sender,
    subject,
    messageId,
    references: headerValue(message.headers, 'references') ?? '',
  });
  if (!(await poll.emit(event))) storeThread(poll.mailboxDir, chatId, previous);
}

async function readMessage(poll: MailboxPoll, id: number): Promise<string> {
  try {
    return await poll.run(['message', 'read', String(id), '--raw']);
  } catch (error) {
    throw new ReadFailed(errorMessage(error));
  }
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
async function saveAttachments(envelope: EmailEnvelope, poll: MailboxPoll): Promise<string> {
  const dir = join(poll.omcRoot, 'email', String(envelope.id));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await poll.run(['attachment', 'download', String(envelope.id), '--dir', dir]);
  return dir;
}

/**
 * The source factory: checks that himalaya is the 3.x line, then runs the mailbox. A failed check logs one error and the
 * source stays off; the other sources are not affected.
 */
function emailSource(ctx: ChannelSourceContext): void {
  const config = readEmailConfig(process.env);
  ownAddress = config.address;
  const dir = mailboxDirOf(config.address);
  mailboxDir = dir;
  checkHimalaya(runHimalaya)
    .then(() => {
      if (!ctx.signal.aborted) startMailbox(ctx, config, dir);
    })
    .catch((error: unknown) => {
      console.error(`[omc-channel] email: ${errorMessage(error)}`);
    });
}

/**
 * Takes the lease of the mailbox, polls at once and then every pollMs until the server stops. A session that finds the
 * lease held by another one (in any project) logs it and stays idle.
 */
function startMailbox(ctx: ChannelSourceContext, config: EmailConfig, dir: string): void {
  const leasePath = join(dir, 'lease.json');
  if (!acquireLease(leasePath, processLeaseOwner)) {
    console.error(`[omc-channel] email: the mailbox ${config.address} is polled by another session`);
    return;
  }
  const admits = ctx.admits ?? (() => false);
  let held = true;
  let running = false;
  const tick = (): void => {
    if (!held || running) return;
    running = true;
    pollMailbox({
      config,
      omcRoot: ctx.omcRoot,
      mailboxDir: dir,
      run: runHimalaya,
      admits,
      emit: ctx.emit,
      log: (line) => console.error(`[omc-channel] ${line}`),
    })
      .catch((error: unknown) => {
        console.error(`[omc-channel] email: ${errorMessage(error)}`);
      })
      .finally(() => {
        running = false;
      });
  };
  tick();
  const timer = setInterval(tick, config.pollMs);
  const refresh = setInterval(() => {
    if (refreshLease(leasePath, processLeaseOwner)) return;
    held = false;
    clearInterval(timer);
    clearInterval(refresh);
    console.error(`[omc-channel] email: lost the lease of ${config.address}; stopping`);
  }, LEASE_REFRESH_MS);
  ctx.signal.addEventListener(
    'abort',
    () => {
      clearInterval(timer);
      clearInterval(refresh);
      releaseLease(leasePath, processLeaseOwner);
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

/** Registers the source. Called by the server only when OMC_EMAIL=1. */
export function registerEmailSource(): void {
  registerChannelSource('email', emailSource, { singleton: true, durable: true, stateDir: mailboxStateDir });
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
