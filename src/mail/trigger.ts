/**
 * The mail trigger runs on top of the mailbox source. It takes every envelope that the source lists, and each new mail is
 * either refused (the cursor moves past it, with a log line), handed to the normal path of the source (a mail refused on
 * sender, level or age: that path has its own gates), or delivered: one isolated claude run, or one envelope to the session
 * (inject). The push route takes the same path for mail that a relay posts. The state lives under the claude config dir,
 * in `.omc/mail/`; the account's cursor is shared with the normal path of the mailbox source.
 *
 * Work runs in a queue per mailbox, one job at a time, outside the poll and outside the lock that the push route waits on.
 * A job either returns (the mail is handled or refused) or throws (the mail may pass on a later attempt). A thrown job is
 * retried up to MAX_MAIL_ATTEMPTS times, then given up with a log line. The cursor moves past a UID only when its job ends,
 * so a retry never skips the mail behind it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isOffRecordEgress } from '../../scripts/lib/off-record-gate.mjs';
import type { IngressResult, IngressRoute } from '../ingress/http.js';
import { holdsLease, type LeaseOwner, processLeaseOwner } from '../mcp/channel-lease.js';
import { bodyText, decodeHeaderWords, dropReason, headerValue, messageIdOf, parseMessage, type EmailEnvelope } from '../mcp/sources/email-message.js';
import { getNotificationConfig } from '../notifications/config.js';
import { sendDiscordBot, sendTelegram } from '../notifications/dispatcher.js';
import { redactTokens } from '../notifications/redact.js';
import type { NotificationPayload, NotificationResult } from '../notifications/types.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import {
  admitMail,
  loadMailauth,
  mailauthInstalled,
  type AdmitConfig,
  type AdmitRejection,
  type MailauthLoader,
  type TrustLevel,
} from './admit.js';
import {
  cursorFile,
  handledFile,
  leaseFile,
  markSeen,
  planPoll,
  readCursor,
  readHandled,
  startCursor,
  writeCursor,
  writeJsonFile,
} from './cursor.js';
import { mailEnvelopeText, mailPrompt, runIsolated } from './isolated.js';

type RunHimalaya = (args: readonly string[]) => Promise<string>;

const TRUST_LEVELS: readonly TrustLevel[] = ['unverified', 'asserted', 'verified'];
const SAFE_ACCOUNT = /^[a-z0-9._+-]+@[a-z0-9.-]+$/;
const MAX_PUSH_MESSAGES = 20;
/** A job that throws is tried this many times in all, then given up. Same bound as MAX_READ_FAILURES in email.ts. */
const MAX_MAIL_ATTEMPTS = 3;
const RETRY_DELAY_MS = 30_000;
/** Telegram refuses a message of more than 4096 characters. */
const TELEGRAM_TEXT_LIMIT = 4096;
/** Admission refusals that hand the mail to the normal path of the mailbox source, which applies its own gates. */
const TO_NORMAL_PATH: ReadonlySet<AdmitRejection> = new Set<AdmitRejection>(['sender-not-allowed', 'level-below-min', 'message-too-old']);

/** The owner's bot channels that a reply can go to. */
export type NotifyPlatform = 'telegram' | 'discord-bot';

export interface TriggerConfig {
  admit: AdmitConfig;
  /** `isolated`: one claude run per mail. `inject`: the envelope goes to the session. */
  delivery: 'isolated' | 'inject';
  /** Sends the reply of an isolated run to the owner's Telegram or Discord bot. */
  deliver: boolean;
  /** Local receiver for POST /hook/mail. Absent: no receiver. */
  ingress?: { port: number; token: string };
}

/** One admitted mail as the session gets it. The mailbox source builds the channel event from it. */
export interface SessionMail {
  /** Mailbox id of the mail. Absent for a pushed mail, which has no mailbox entry and so no attachments. */
  envelopeId: number | undefined;
  hasAttachment: boolean;
  /** The event id in the session. */
  eventId: string;
  sender: string;
  subject: string;
  messageId: string | undefined;
  references: string;
  /** Builds the content from the attachments directory, when the attachments were saved. */
  content: (attachments: string | undefined) => string;
}

export interface MailTrigger {
  /** Lowercase address of the mailbox. It names the state files, and it is the own address that is never admitted. */
  account: string;
  /** `<claude config dir>/.omc/mail`. */
  stateDir: string;
  config: TriggerConfig;
  /** Sends one admitted mail to the session by the source's path. False: the channel gate refused it. */
  session: (mail: SessionMail) => Promise<boolean>;
  /** The normal path of the source for one envelope, for the mail that the trigger hands over. */
  passThrough: (envelope: EmailEnvelope) => Promise<void>;
  /** The lastId of the project's `email/state.json` from before the account cursor. Read only while that cursor does not exist. */
  legacyCursor: () => number | undefined;
  /** The owner's enabled bot channels. Throws when none is enabled. */
  platforms: () => NotifyPlatform[];
  /** Sends one piece of text to the owner over one channel. Throws when that channel does not deliver. */
  notify: (text: string, platform: NotifyPlatform) => Promise<void>;
  log: (line: string) => void;
  /** Wait between two attempts of a failed job. Absent: RETRY_DELAY_MS. */
  retryDelayMs?: number;
  /** The owner of the account lease. Absent: the process. Tests give each session its own. */
  lease?: LeaseOwner;
}

export function mailStateDir(): string {
  return join(getClaudeConfigDir(), '.omc', 'mail');
}

/**
 * Reads `<stateDir>/trigger.json`. It is absent until the owner writes it, and then the trigger does nothing. Unknown or
 * malformed values are refused with the name of the field. Token values never appear in an error message. `min` verified
 * needs the mailauth package: the check loads it through `load`, the same import that admission uses.
 */
export async function readTriggerConfig(
  stateDir: string,
  authservId: string | undefined,
  load: MailauthLoader = loadMailauth,
): Promise<TriggerConfig | undefined> {
  const file = join(stateDir, 'trigger.json');
  if (!existsSync(file)) return undefined;
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  if (!Array.isArray(raw.allowedSenders) || !raw.allowedSenders.every((sender) => typeof sender === 'string')) {
    throw new Error('trigger.json allowedSenders must be a list of addresses or @domains');
  }
  const min = raw.min ?? 'verified';
  if (!TRUST_LEVELS.includes(min as TrustLevel)) {
    throw new Error('trigger.json min must be unverified, asserted or verified');
  }
  if (min === 'verified' && !(await mailauthInstalled(load))) {
    throw new Error('trigger.json min verified needs the optional mailauth package, which is not installed');
  }
  if (typeof raw.maxAgeMinutes !== 'number' || !Number.isSafeInteger(raw.maxAgeMinutes) || raw.maxAgeMinutes < 1) {
    throw new Error('trigger.json maxAgeMinutes must be a whole number of minutes, at least 1');
  }
  const delivery = raw.delivery ?? 'isolated';
  if (delivery !== 'isolated' && delivery !== 'inject') {
    throw new Error('trigger.json delivery must be isolated or inject');
  }
  if (raw.deliver !== undefined && typeof raw.deliver !== 'boolean') {
    throw new Error('trigger.json deliver must be true or false');
  }
  return {
    admit: {
      allowedSenders: raw.allowedSenders as string[],
      min: min as TrustLevel,
      maxAgeMinutes: raw.maxAgeMinutes,
      authservId,
      tokens: raw.tokens === undefined ? undefined : (raw.tokens as Record<string, string>),
      mailauth: load,
    },
    delivery,
    deliver: raw.deliver === true,
    ingress: readIngress(raw.ingress),
  };
}

function readIngress(value: unknown): TriggerConfig['ingress'] {
  if (value === undefined) return undefined;
  const ingress = value as { port?: unknown; token?: unknown } | null;
  if (typeof ingress !== 'object' || ingress === null || !Number.isSafeInteger(ingress.port)) {
    throw new Error('trigger.json ingress.port must be a port number');
  }
  const port = ingress.port as number;
  if (port < 1 || port > 65535) throw new Error('trigger.json ingress.port must be a port number');
  if (typeof ingress.token !== 'string' || ingress.token.length < 16) {
    throw new Error('trigger.json ingress.token must be a string of at least 16 characters');
  }
  return { port, token: ingress.token };
}

/** A mail that admission accepted, kept across the attempts of its job so that a retry does not admit or run it again. */
interface AdmittedMail {
  sender: string;
  subject: string;
  body: string;
  messageId: string | undefined;
  references: string;
  envelopeId: number | undefined;
  hasAttachment: boolean;
  /** The dedupe key of a mail without Message-ID, and the event id of its delivery. */
  eventKey: string;
  label: string;
}

/** The state of one job across its attempts. */
interface JobState {
  admitted?: AdmittedMail;
  /** The reply file of the isolated run. A retry reads it and does not run claude again. */
  reply?: string;
  /** Reply pieces already sent to each owner platform. A retry sends each platform only what it has not got. */
  sent: Record<NotifyPlatform, number>;
}

interface MailJob {
  /** `uid:<n>` for a poll, the dedupe key for a push. A second job with the same id waits for nothing: it is not queued. */
  id: string;
  /** Set for a poll job. The cursor moves to it when the job ends, unless the queue was reset meanwhile. */
  uid: number | undefined;
  /** The queue epoch when the job was queued. A cursor reset bumps the epoch. */
  epoch: number;
  /** One attempt. Resolves to the key to record as handled, or undefined. Throws when the mail may pass on a later attempt. */
  run: (state: JobState) => Promise<string | undefined>;
  /** Runs when the attempts are used up before the mail was admitted: the poll job then hands the mail to the normal path. */
  giveUp?: () => Promise<void>;
}

interface MailQueue {
  jobs: MailJob[];
  epoch: number;
  draining: boolean;
}

const queues = new Map<string, MailQueue>();

/** One queue per session: sessions are separate processes, and the owner's pid tells apart the sessions of one process. */
function queueKey(trigger: MailTrigger): string {
  return `${(trigger.lease ?? processLeaseOwner).pid}:${cursorFile(trigger.stateDir, trigger.account)}`;
}

/** True while a mail job of this session runs or waits in its queue. The mailbox source keeps the account lease until then. */
export function mailJobsPending(trigger: MailTrigger): boolean {
  return (queues.get(queueKey(trigger))?.jobs.length ?? 0) > 0;
}

function queueOf(trigger: MailTrigger): MailQueue {
  const key = queueKey(trigger);
  let queue = queues.get(key);
  if (queue === undefined) {
    queue = { jobs: [], epoch: 0, draining: false };
    queues.set(key, queue);
  }
  return queue;
}

function enqueue(queue: MailQueue, job: Omit<MailJob, 'epoch'>): void {
  if (queue.jobs.some((queued) => queued.id === job.id)) return;
  queue.jobs.push({ ...job, epoch: queue.epoch });
}

/**
 * One poll of the mailbox. The stored cursor is the account's cursor, shared with the normal path, so a mail that the normal
 * path already handled is not handled again, and a mail that waited while no session ran is not lost. The cursor moves only
 * on a renumbering; each UID above it is queued. The poll returns before any mail runs, so a claude run never holds the tick
 * or the account lock.
 */
export async function runTriggerPoll(trigger: MailTrigger, envelopes: readonly EmailEnvelope[], run: RunHimalaya): Promise<void> {
  assertSafeAccount(trigger.account);
  const queue = queueOf(trigger);
  await withAccountLock(trigger.account, async () => {
    // Only the holder of the account lease polls. Another session plans nothing and moves no cursor.
    if (!holdsAccount(trigger)) return;
    const file = cursorFile(trigger.stateDir, trigger.account);
    const own = readCursor(file);
    const stored = startCursor(own, trigger.legacyCursor);
    let notBeforeMs: number | undefined;
    if (stored === undefined) {
      const windowMinutes = trigger.config.admit.maxAgeMinutes;
      notBeforeMs = Date.now() - windowMinutes * 60_000;
      trigger.log(`no cursor and no email/state.json: admitting only mail of the last ${windowMinutes} minutes`);
    }
    const plan = planPoll(envelopes, stored, notBeforeMs);
    if (plan.renumbered) {
      trigger.log(`mailbox UIDs fell below the cursor ${stored?.lastUid ?? 0}: cursor moved to ${plan.base.lastUid}, nothing delivered`);
      queue.epoch += 1;
      // The running job (index 0) keeps its place; queued poll jobs have UIDs of the old numbering and are dropped.
      queue.jobs = queue.jobs.filter((job, index) => index === 0 || job.uid === undefined);
    }
    if (own?.lastUid !== plan.base.lastUid) writeCursor(file, plan.base);
    for (const uid of plan.fresh) {
      const envelope = envelopes.find((item) => item.id === uid);
      if (envelope !== undefined) {
        enqueue(queue, {
          id: `uid:${uid}`,
          uid,
          run: (state) => pollMail(trigger, run, envelope, state),
          giveUp: () => {
            trigger.log(`mail ${uid} handed to the normal path`);
            return trigger.passThrough(envelope);
          },
        });
      }
    }
  });
  kick(trigger, queue);
}

async function pollMail(trigger: MailTrigger, run: RunHimalaya, envelope: EmailEnvelope, state: JobState): Promise<string | undefined> {
  const raw = await run(['message', 'read', String(envelope.id), '--raw']);
  return handleRaw(trigger, { raw, eventKey: `mail:${trigger.account}:uid:${envelope.id}`, label: `mail ${envelope.id}`, envelope }, state);
}

interface RawMail {
  raw: string;
  /** The dedupe key of a mail without Message-ID, and the event id of its delivery. */
  eventKey: string;
  label: string;
  /** Set for a mail of the mailbox. A pushed mail has none. */
  envelope?: EmailEnvelope;
}

/**
 * Handles one raw mail. A mail already handled, a mail that the trigger does not take, and a mail that admission or the
 * sender gate refuses all return normally and are logged: that is a refusal, and the cursor moves past it. A refusal on
 * sender, level or age goes to the normal path first. Only a mail that was delivered is recorded as handled, so a refused
 * copy does not hide a later genuine one with the same Message-ID. Only a failure that may pass on a later attempt throws.
 */
async function handleRaw(trigger: MailTrigger, mail: RawMail, state: JobState): Promise<string | undefined> {
  const message = parseMessage(mail.raw);
  const messageId = messageIdOf(headerValue(message.headers, 'message-id'));
  const recorded = messageId === undefined ? mail.eventKey : `mid:${messageId}`;
  if (state.admitted === undefined) {
    if (messageId !== undefined && readHandled(handledFile(trigger.stateDir, trigger.account)).includes(recorded)) {
      trigger.log(`${mail.label} dropped: already handled`);
      return recorded;
    }
    const reason = dropReason(message.headers, trigger.account);
    if (reason !== undefined) {
      trigger.log(`${mail.label} dropped: ${reason}`);
      return undefined;
    }
    const decision = await admitMail(mail.raw, trigger.config.admit, Date.now());
    if (!decision.admitted) {
      trigger.log(`${mail.label} dropped: ${decision.reason}${decision.level ? ` (${decision.level})` : ''}`);
      if (mail.envelope !== undefined && TO_NORMAL_PATH.has(decision.reason)) {
        trigger.log(`${mail.label} handed to the normal path`);
        await trigger.passThrough(mail.envelope);
      }
      return undefined;
    }
    state.admitted = {
      sender: decision.sender,
      subject: decodeHeaderWords(headerValue(message.headers, 'subject') ?? ''),
      body: bodyText(mail.raw),
      messageId,
      references: headerValue(message.headers, 'references') ?? '',
      envelopeId: mail.envelope?.id,
      hasAttachment: mail.envelope?.hasAttachment ?? false,
      eventKey: mail.eventKey,
      label: mail.label,
    };
  }
  return (await deliver(trigger, state.admitted, state)) ? recorded : undefined;
}

/**
 * Hands one admitted mail to the configured delivery. Inject goes through the source's session path with the sender of the
 * admission; a `false` from the channel gate is a refusal, logged with the entry to add. Isolated keeps the reply of its run
 * in `state`, so a failed notification retries without a second claude run. Resolves to true when the mail was delivered.
 */
async function deliver(trigger: MailTrigger, mail: AdmittedMail, state: JobState): Promise<boolean> {
  if (trigger.config.delivery === 'inject') {
    const accepted = await trigger.session({
      envelopeId: mail.envelopeId,
      hasAttachment: mail.hasAttachment,
      eventId: mail.eventKey,
      sender: mail.sender,
      subject: mail.subject,
      messageId: mail.messageId,
      references: mail.references,
      content: (attachments) =>
        redactTokens(
          mailEnvelopeText({
            from: mail.sender,
            subject: mail.subject,
            body: attachments === undefined ? mail.body : `Attachments: ${attachments}\n\n${mail.body}`,
          }),
        ),
    });
    if (!accepted) {
      trigger.log(`${mail.label} refused by the channel gate: list email:${mail.sender} in OMC_CHANNEL_ALLOWED_SENDERS`);
    }
    return accepted;
  }
  if (state.reply === undefined) {
    state.reply = await runIsolated({
      key: mail.eventKey,
      prompt: mailPrompt(mailEnvelopeText({ from: mail.sender, subject: mail.subject, body: mail.body })),
      outDir: join(trigger.stateDir, 'out'),
    });
  }
  if (trigger.config.deliver) {
    await sendToOwner(trigger, redactTokens(readFileSync(state.reply, 'utf8').trimEnd()), state);
  }
  return true;
}

/**
 * Sends the pieces of a reply to every owner platform. Each platform keeps its own count, so a retry after one platform
 * failed sends that platform only what it has not got; the others are not sent again.
 */
async function sendToOwner(trigger: MailTrigger, text: string, state: JobState): Promise<void> {
  const pieces = splitReply(text, TELEGRAM_TEXT_LIMIT);
  const failures: string[] = [];
  for (const platform of trigger.platforms()) {
    try {
      for (const piece of pieces.slice(state.sent[platform])) {
        await trigger.notify(piece, platform);
        state.sent[platform] += 1;
      }
    } catch (error) {
      failures.push(`${platform}: ${errorMessage(error)}`);
    }
  }
  if (failures.length > 0) throw new Error(`mail reply not delivered to ${failures.join('; ')}`);
}

/** Cuts a text into pieces of at most `limit` UTF-16 units, never inside a character. Empty text gives no piece. */
export function splitReply(text: string, limit: number): string[] {
  const pieces: string[] = [];
  let current = '';
  for (const character of text) {
    if (current.length + character.length > limit) {
      pieces.push(current);
      current = '';
    }
    current += character;
  }
  if (current !== '') pieces.push(current);
  return pieces;
}

/** The owner's bot channels that are enabled. Throws when none is. */
export function enabledNotifyPlatforms(): NotifyPlatform[] {
  const config = getNotificationConfig();
  const platforms: NotifyPlatform[] = [];
  if (config?.telegram?.enabled) platforms.push('telegram');
  if (config?.['discord-bot']?.enabled) platforms.push('discord-bot');
  if (platforms.length === 0) throw new Error('no Telegram or Discord bot channel is enabled for the mail reply');
  return platforms;
}

/**
 * Sends one text to the owner over one bot channel. Throws when that channel is not enabled or does not deliver, and sends
 * nothing from an off-record session.
 */
export async function notifyOwner(text: string, platform: NotifyPlatform): Promise<void> {
  if (isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
    throw new Error('This session is off-record: nothing is sent to a chat.');
  }
  const config = getNotificationConfig();
  const payload: NotificationPayload = {
    event: 'script-message',
    sessionId: 'mail-trigger',
    message: text,
    timestamp: new Date().toISOString(),
  };
  const result: NotificationResult | undefined =
    platform === 'telegram' && config?.telegram?.enabled
      ? await sendTelegram(config.telegram, payload)
      : platform === 'discord-bot' && config?.['discord-bot']?.enabled
        ? await sendDiscordBot(config['discord-bot'], payload)
        : undefined;
  if (result === undefined) throw new Error(`${platform} is not enabled for the mail reply`);
  if (!result.success) throw new Error(`mail reply not delivered to ${platform}`);
}

/** The push route: POST /hook/mail, for a relay that posts new mail as JSON. */
export function mailWebhookRoute(trigger: MailTrigger): IngressRoute {
  return { method: 'POST', path: '/hook/mail', handle: (body) => acceptPush(trigger, body) };
}

interface PushMessage {
  id: string;
  from: string;
  subject: string | undefined;
  body: string | undefined;
  raw: string | undefined;
}

/**
 * Takes the mail of one push. A mail already handled, or already queued, answers 200 and runs nothing. New mail is queued
 * and answers 202; it is admitted and delivered in the queue, and only then recorded as handled.
 */
export async function acceptPush(trigger: MailTrigger, body: unknown): Promise<IngressResult> {
  let messages: PushMessage[];
  try {
    messages = parsePush(body);
  } catch (error) {
    trigger.log(`push refused: ${errorMessage(error)}`);
    return { status: 400 };
  }
  assertSafeAccount(trigger.account);
  // Only the holder of the account lease takes mail. Another session answers 503 and the relay posts again; the holder's poll
  // lists the mail in any case.
  if (!holdsAccount(trigger)) {
    trigger.log('push not taken: this session does not hold the mail lease');
    return { status: 503 };
  }
  const queue = queueOf(trigger);
  const handled = readHandled(handledFile(trigger.stateDir, trigger.account));
  let accepted = false;
  for (const message of messages) {
    // Without raw the mail carries no authentication, so it can only be unverified and the default minimum refuses it.
    const raw = message.raw ?? syntheticMail(message, Date.now());
    const eventKey = `mail:${trigger.account}:push:${message.id}`;
    const messageId = messageIdOf(headerValue(parseMessage(raw).headers, 'message-id'));
    const id = messageId === undefined ? eventKey : `mid:${messageId}`;
    if (handled.includes(id) || queue.jobs.some((job) => job.id === id)) continue;
    enqueue(queue, {
      id,
      uid: undefined,
      run: (state) => handleRaw(trigger, { raw, eventKey, label: `push ${message.id}` }, state),
    });
    accepted = true;
  }
  if (!accepted) return { status: 200 };
  kick(trigger, queue);
  return { status: 202 };
}

function kick(trigger: MailTrigger, queue: MailQueue): void {
  drain(trigger, queue).catch((error: unknown) => {
    trigger.log(`mail queue stopped: ${errorMessage(error)}`);
  });
}

/** Runs the queued jobs one by one. Only one drain runs per queue; a job added meanwhile is picked up by the same loop. */
async function drain(trigger: MailTrigger, queue: MailQueue): Promise<void> {
  if (queue.draining) return;
  queue.draining = true;
  try {
    for (let job = queue.jobs[0]; job !== undefined; job = queue.jobs[0]) {
      // The lease is gone (the session slept, or another session took it): no new job starts. The queued mail polls are dropped:
      // the next holder lists them again from the cursor, in UID order, and the cursor stays below the unfinished one. Pushed mail
      // stays queued and checks the handled keys before it runs.
      if (!holdsAccount(trigger)) {
        const kept = queue.jobs.filter((queued) => queued.uid === undefined);
        trigger.log(`${queue.jobs.length - kept.length} queued mail poll dropped, ${kept.length} push kept: the mail lease is no longer held`);
        queue.jobs = kept;
        break;
      }
      // The cursor is already past this UID (another holder moved it on): the mail is not run again.
      if (job.uid !== undefined && job.uid <= (readCursor(cursorFile(trigger.stateDir, trigger.account))?.lastUid ?? 0)) {
        trigger.log(`mail ${job.uid} skipped: the cursor is already past it`);
        queue.jobs.shift();
        continue;
      }
      const recorded = await attempt(trigger, job);
      await commit(trigger, queue, job, recorded);
      queue.jobs.shift();
    }
  } finally {
    queue.draining = false;
  }
}

/**
 * Runs one job until it returns or its attempts are used up. A job given up records nothing. A poll job given up before its
 * mail was admitted goes to the normal path of the source, so the mail is not lost.
 */
async function attempt(trigger: MailTrigger, job: MailJob): Promise<string | undefined> {
  const state: JobState = { sent: { telegram: 0, 'discord-bot': 0 } };
  for (let tries = 1; ; tries += 1) {
    try {
      return await job.run(state);
    } catch (error) {
      if (tries >= MAX_MAIL_ATTEMPTS) {
        trigger.log(`${job.id} given up after ${tries} failed attempts: ${errorMessage(error)}`);
        if (job.giveUp !== undefined && state.admitted === undefined) {
          await job.giveUp().catch((handOverError: unknown) => {
            trigger.log(`${job.id} normal path failed: ${errorMessage(handOverError)}`);
          });
        }
        return undefined;
      }
      trigger.log(`${job.id} failed, attempt ${tries} of ${MAX_MAIL_ATTEMPTS}, will retry: ${errorMessage(error)}`);
      await sleep(trigger.retryDelayMs ?? RETRY_DELAY_MS);
    }
  }
}

/** Moves the cursor past a poll job and records the handled key. A cursor reset since the job was queued skips the move. */
async function commit(trigger: MailTrigger, queue: MailQueue, job: MailJob, recorded: string | undefined): Promise<void> {
  try {
    await withAccountLock(trigger.account, async () => {
      // A session that lost the lease neither moves the cursor nor records the key: the next holder runs the mail again.
      if (!holdsAccount(trigger)) {
        trigger.log(`${job.id} not saved: the mail lease is no longer held`);
        return;
      }
      if (recorded !== undefined) {
        const file = handledFile(trigger.stateDir, trigger.account);
        writeJsonFile(file, { seen: markSeen(readHandled(file), recorded) });
      }
      if (job.uid !== undefined && job.epoch === queue.epoch) {
        const file = cursorFile(trigger.stateDir, trigger.account);
        if (job.uid > (readCursor(file)?.lastUid ?? 0)) writeCursor(file, { lastUid: job.uid });
      }
    });
  } catch (error) {
    trigger.log(`${job.id} state not saved: ${errorMessage(error)}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A mail built from the fields of a push that carries no raw message. Each header value stays on one line. */
function syntheticMail(message: PushMessage, nowMs: number): string {
  const line = (value: string) => value.replace(/[\r\n]+/g, ' ');
  const headers = [
    `From: ${line(message.from)}`,
    `Subject: ${line(message.subject ?? '')}`,
    `Date: ${new Date(nowMs).toUTCString()}`,
  ];
  return `${headers.join('\r\n')}\r\n\r\n${message.body ?? ''}\r\n`;
}

function parsePush(body: unknown): PushMessage[] {
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_PUSH_MESSAGES) {
    throw new Error(`messages must be a list of 1 to ${MAX_PUSH_MESSAGES} mails`);
  }
  return messages.map((item: unknown): PushMessage => {
    const record = item as Record<string, unknown> | null;
    if (typeof record !== 'object' || record === null) throw new Error('each message must be an object');
    const { id, from, subject, body: text, raw } = record;
    if (typeof id !== 'string' || id.length === 0 || id.length > 256) {
      throw new Error('each message needs an id of up to 256 characters');
    }
    if (typeof from !== 'string' || !from.includes('@') || from.length > 320) {
      throw new Error('each message needs a from address');
    }
    for (const value of [subject, text, raw]) {
      if (value !== undefined && typeof value !== 'string') throw new Error('subject, body and raw must be strings');
    }
    return {
      id,
      from,
      subject: subject as string | undefined,
      body: text as string | undefined,
      raw: raw as string | undefined,
    };
  });
}

export function assertSafeAccount(account: string): void {
  if (!SAFE_ACCOUNT.test(account)) throw new Error('the mailbox address cannot name a state file');
}

/** True while this session holds the account lease: only its holder polls, commits and takes pushes. */
function holdsAccount(trigger: MailTrigger): boolean {
  return holdsLease(leaseFile(trigger.stateDir, trigger.account), trigger.lease ?? processLeaseOwner);
}

const locks = new Map<string, Promise<unknown>>();

/** Serializes the short state-file updates of one account. A mail run never holds it. */
export function withAccountLock<T>(account: string, task: () => Promise<T>): Promise<T> {
  const next = (locks.get(account) ?? Promise.resolve()).then(task);
  locks.set(
    account,
    next.catch(() => undefined),
  );
  return next;
}

function errorMessage(error: unknown): string {
  return redactTokens(error instanceof Error ? error.message : String(error));
}
