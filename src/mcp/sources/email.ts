/**
 * Mailbox source of the omc-channel server. Each poll lists the newest envelopes of the agent's mailbox through the
 * himalaya CLI and sends each envelope above the saved cursor as a channel event, oldest first. The first poll only
 * sets the cursor, so mail that arrived before the source started is not sent; an account without a cursor and without the
 * project's state file sends only mail sent within FIRST_POLL_WINDOW_MINUTES. The source runs only when OMC_EMAIL=1
 * and is a singleton: one session polls the mailbox at a time. Replies to mail the source emitted go out through
 * himalaya too, in the thread of that mail.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startIngress } from '../../ingress/http.js';
import { redactTokens } from '../../notifications/redact.js';
import { registerSourceReply } from '../../notifications/channel-actions.js';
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
import { type ChannelEvent, type ChannelSourceContext, registerChannelSource } from '../channel-sources.js';
import {
  authenticationResult,
  bodyText,
  dropReason,
  headerValue,
  messageIdOf,
  parseEnvelopeList,
  parseMessage,
  replyMessage,
  replySubject,
  senderAddress,
  type EmailEnvelope,
} from './email-message.js';

const DEFAULT_POLL_SECONDS = 15;
const ENVELOPE_PAGE_SIZE = 100;
const HIMALAYA_TIMEOUT_MS = 120_000;
const HIMALAYA_MAX_BYTES = 64 * 1024 * 1024;

let warnedNoAuthserv = false;

/** The mail that the source emitted in this session, by chat id. A reply goes only to its sender. */
interface EmailThread {
  to: string;
  subject: string;
  messageId: string | undefined;
  references: string;
}

const threads = new Map<string, EmailThread>();
let ownAddress: string | undefined;

/** A himalaya read of one message that failed. The poll stops there and keeps the cursor, so the next poll reads it again. */
class ReadFailed extends Error {}

/** Failed reads per envelope id in this session. After MAX_READ_FAILURES the mail is given up, so one mail cannot hold back the rest. */
const readFailures = new Map<number, number>();
const MAX_READ_FAILURES = 3;
/** Failed listings in a row per account lease. At MAX_LIST_FAILURES the lease is given up once no mail job waits or runs, and not taken back before its pause ends. */
const listFailures = new Map<string, number>();
const listPauses = new Map<string, number>();
const MAX_LIST_FAILURES = 3;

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
          const detail = redactTokens(stderr.split('\n')[0]?.trim() ?? '');
          reject(new Error(`himalaya ${args.slice(0, 2).join(' ')} failed${detail ? `: ${detail}` : ''}`));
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
  omcRoot: string;
  /** `<claude config dir>/.omc/mail`, where the account cursor lives. */
  stateDir: string;
  run: HimalayaRunner;
  emit: ChannelSourceContext['emit'];
  log: (line: string) => void;
  /** The mail trigger, on when OMC_MAIL_TRIGGER=1 and trigger.json exists. It takes the whole mailbox while it is on. */
  trigger?: MailTrigger;
  /** The lease holder of this poll. Sessions use their own process; tests inject another owner. */
  lease?: LeaseOwner;
}

interface EmailState {
  /** Id of the newest envelope of the project's old state file. Read only while the account cursor does not exist. */
  lastId: number;
}

/**
 * One poll. A message that cannot be read stops the poll and keeps the cursor; after MAX_READ_FAILURES reads it is given
 * up. Any other failure of one message is logged and skipped. The cursor moves past each envelope that is handled or
 * given up; a failed list leaves it where it was, so the next poll retries.
 */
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
  let envelopes: EmailEnvelope[];
  try {
    envelopes = parseEnvelopeList(
      await poll.run(['envelope', 'list', '--output', 'json', '--page-size', String(ENVELOPE_PAGE_SIZE)]),
    );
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
    // Three listings in a row failed: the lease goes to another session, and this one waits one TTL before it takes it back.
    listFailures.delete(key);
    stopKeepAlive(lease, owner);
    releaseLease(lease, owner);
    listPauses.set(key, owner.now() + LEASE_TTL_MS);
    poll.log(`mailbox listing failed ${failures} times in a row: the mail lease is given up for ${LEASE_TTL_MS / 1000} s`);
    throw error;
  }
  listFailures.delete(key);
  await pollLeased(poll, lease, owner, envelopes);
}

/** Takes the lease, or refreshes it when `owner` already holds it. A stale lease of a dead holder is replaced. */
function takeLease(path: string, owner: LeaseOwner): boolean {
  return refreshLease(path, owner) || acquireLease(path, owner);
}

async function pollLeased(poll: MailboxPoll, lease: string, owner: LeaseOwner, envelopes: EmailEnvelope[]): Promise<void> {
  // While the trigger is on it takes every envelope of the mailbox: one mail, one handler. Nothing goes to the session here.
  if (poll.trigger !== undefined) {
    await runTriggerPoll(poll.trigger, envelopes, poll.run);
    return;
  }
  const file = cursorFile(poll.stateDir, poll.config.address);
  const own = readCursor(file);
  const stored = startCursor(own, () => legacyLastId(poll.omcRoot));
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
    raiseCursor(file, Math.max(0, ...envelopes.map((envelope) => envelope.id)));
  }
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
  // A Message-ID that the trigger or a push already handed over is not handed over again.
  const messageId = messageIdOf(message.headers);
  const handledKey = messageId === undefined ? undefined : `mid:${messageId}`;
  const handledPath = handledFile(poll.stateDir, config.address);
  if (handledKey !== undefined && readHandled(handledPath).includes(handledKey)) {
    log(`email ${envelope.id} dropped: already handled`);
    return;
  }
  const subject = headerValue(message.headers, 'subject') ?? '';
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
      return `${lines.join('\n')}\n\n${bodyText(raw)}`;
    },
  });
  if (accepted && handledKey !== undefined) recordHandled(handledPath, handledKey);
}

/** What the session path needs from the source: the state directory, the himalaya runner, the channel emit and the switch. */
interface SessionDeps {
  omcRoot: string;
  run: HimalayaRunner;
  emit: ChannelSourceContext['emit'];
  log: (line: string) => void;
  skipAttachments: boolean;
}

function sessionDeps(poll: MailboxPoll): SessionDeps {
  return { omcRoot: poll.omcRoot, run: poll.run, emit: poll.emit, log: poll.log, skipAttachments: poll.config.skipAttachments };
}

/**
 * The one path by which an admitted mail reaches the session: its attachments, the thread for a reply, and the channel
 * event. The mailbox source and the mail trigger's inject both use it. Resolves to false when the channel gate refuses.
 */
async function sendToSession(deps: SessionDeps, mail: SessionMail): Promise<boolean> {
  let attachments: string | undefined;
  if (mail.envelopeId !== undefined && mail.hasAttachment && !deps.skipAttachments) {
    try {
      attachments = await saveAttachments(deps, mail.envelopeId);
    } catch (error) {
      deps.log(`email ${mail.envelopeId} attachments not saved: ${errorMessage(error)}`);
    }
  }
  const chatId = mail.messageId ?? mail.eventId;
  const event: ChannelEvent = {
    content: mail.content(attachments),
    sender: mail.sender,
    eventId: mail.eventId,
    meta: mail.envelopeId === undefined ? { chat_id: chatId } : { chat_id: chatId, email_id: mail.envelopeId },
  };
  threads.set(chatId, { to: mail.sender, subject: mail.subject, messageId: mail.messageId, references: mail.references });
  const accepted = await deps.emit(event);
  if (!accepted) threads.delete(chatId);
  return accepted;
}

async function readMessage(poll: MailboxPoll, id: number): Promise<string> {
  try {
    return await poll.run(['message', 'export', String(id), '--full']);
  } catch (error) {
    throw new ReadFailed(errorMessage(error));
  }
}

/** Sends a reply in the thread of an emitted mail. The recipient is the sender of that mail, never the model's choice. */
async function replyToEmail(chatId: string, text: string): Promise<string> {
  const thread = threads.get(chatId);
  if (thread === undefined || ownAddress === undefined) {
    throw new Error(`no mail thread for chat_id ${chatId} in this session`);
  }
  const references = [thread.references, thread.messageId].filter((value) => value !== '').join(' ');
  await runHimalaya(
    ['template', 'send'],
    replyMessage({
      from: ownAddress,
      to: thread.to,
      subject: replySubject(thread.subject),
      inReplyTo: thread.messageId,
      references,
      body: text,
    }),
  );
  return 'sent';
}

/** Saves the attachments of one message under the state directory and returns that directory. */
async function saveAttachments(deps: SessionDeps, id: number): Promise<string> {
  const dir = join(deps.omcRoot, 'email', String(id));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await deps.run(['attachment', 'download', String(id), '--downloads-dir', dir]);
  return dir;
}

/** The source factory: polls at once and then every pollMs until the server stops. With the trigger on, the first poll waits for its start. */
function emailSource(ctx: ChannelSourceContext): void {
  const config = readEmailConfig(process.env);
  ownAddress = config.address;
  if (process.env.OMC_MAIL_TRIGGER !== '1') {
    startPolling(ctx, config, undefined);
    return;
  }
  // The trigger's start checks mailauth with the same import as admission, so the first poll waits for it.
  startMailTrigger(ctx, config)
    .catch((error: unknown) => {
      console.error(`[omc-channel] mail trigger off: ${errorMessage(error)}`);
      return undefined;
    })
    .then((trigger) => {
      if (!ctx.signal.aborted) startPolling(ctx, config, trigger);
    });
}

function startPolling(ctx: ChannelSourceContext, config: EmailConfig, trigger: MailTrigger | undefined): void {
  let running = false;
  const tick = (): void => {
    if (running) return;
    running = true;
    pollMailbox({
      config,
      omcRoot: ctx.omcRoot,
      stateDir: mailStateDir(),
      run: runHimalaya,
      emit: ctx.emit,
      log: (line) => console.error(`[omc-channel] ${line}`),
      trigger,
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
  ctx.signal.addEventListener(
    'abort',
    () => {
      clearInterval(timer);
      releaseAccountLease(mailStateDir(), config.address);
    },
    { once: true },
  );
}

/** True when OMC_EMAIL=1 asks for the mailbox source. The server registers it only then. */
export function emailSourceEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_EMAIL === '1';
}

/**
 * The mail trigger of this session, built from trigger.json in the mail state directory. It is off when that file is absent.
 * Its push receiver starts only when the file names an ingress port. The token is never logged.
 */
async function startMailTrigger(ctx: ChannelSourceContext, config: EmailConfig): Promise<MailTrigger | undefined> {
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
  const poll: MailboxPoll = { config, omcRoot: ctx.omcRoot, stateDir, run: runHimalaya, emit: ctx.emit, log };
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
  registerChannelSource('email', emailSource, { singleton: true, durable: true });
  registerSourceReply('email', replyToEmail);
}

function readState(path: string): EmailState | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const parsed = JSON.parse(text) as Partial<EmailState>;
  if (typeof parsed.lastId !== 'number' || !Number.isSafeInteger(parsed.lastId) || parsed.lastId < 0) {
    throw new Error(`${path} has no valid lastId`);
  }
  return { lastId: parsed.lastId };
}

/** The lastId of the project's old state file. Only the first poll of an account without its own cursor reads it. */
function legacyLastId(omcRoot: string): number | undefined {
  return readState(join(omcRoot, 'email', 'state.json'))?.lastId;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
