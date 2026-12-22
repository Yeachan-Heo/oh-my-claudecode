/**
 * The mail trigger runs on top of the mailbox source. It takes every envelope that the source lists, and each new mail is
 * either refused (the cursor moves past it, with a log line) or delivered: one isolated claude run, or one envelope to the
 * session (inject). The push route takes the same path for mail that a relay posts. The state lives under the claude
 * config dir, in `.omc/mail/`.
 *
 * Work runs in a queue per mailbox, one job at a time, outside the poll and outside the lock that the push route waits on.
 * A job either returns (the mail is handled or refused) or throws (the mail may pass later). A thrown job is retried up to
 * MAX_MAIL_ATTEMPTS times, then given up with a log line. The cursor moves past a UID only when its job ends, so a retry
 * never skips the mail behind it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IngressResult, IngressRoute } from '../ingress/http.js';
import type { ChannelEvent } from '../mcp/channel-sources.js';
import { bodyText, dropReason, headerValue, parseMessage, type EmailEnvelope } from '../mcp/sources/email-message.js';
import { getNotificationConfig } from '../notifications/config.js';
import { sendDiscordBot, sendTelegram } from '../notifications/dispatcher.js';
import { redactTokens } from '../notifications/redact.js';
import type { NotificationPayload, NotificationResult } from '../notifications/types.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { admitMail, mailauthInstalled, type AdmitConfig, type TrustLevel } from './admit.js';
import { cursorFile, handledFile, markSeen, planPoll, readCursor, readHandled, writeCursor, writeJsonFile } from './cursor.js';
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

export interface TriggerConfig {
  admit: AdmitConfig;
  /** `isolated`: one claude run per mail. `inject`: the envelope goes to the session. */
  delivery: 'isolated' | 'inject';
  /** Sends the reply of an isolated run to the owner's Telegram or Discord bot. */
  deliver: boolean;
  /** Local receiver for POST /hook/mail. Absent: no receiver. */
  ingress?: { port: number; token: string };
}

export interface MailTrigger {
  /** Lowercase address of the mailbox. It names the state files, and it is the own address that is never admitted. */
  account: string;
  /** `<claude config dir>/.omc/mail`. */
  stateDir: string;
  config: TriggerConfig;
  emit: (event: ChannelEvent) => Promise<boolean>;
  notify: (text: string) => Promise<void>;
  log: (line: string) => void;
  /** Wait between two attempts of a failed job. Absent: RETRY_DELAY_MS. */
  retryDelayMs?: number;
}

export function mailStateDir(): string {
  return join(getClaudeConfigDir(), '.omc', 'mail');
}

/**
 * Reads `<stateDir>/trigger.json`. It is absent until the owner writes it, and then the trigger does nothing. Unknown or
 * malformed values are refused with the name of the field. Token values never appear in an error message.
 */
export function readTriggerConfig(stateDir: string, authservId: string | undefined): TriggerConfig | undefined {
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
  if (min === 'verified' && !mailauthInstalled()) {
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

/** The state of one job across its attempts: the reply of an isolated run, and how many notifications were sent. */
interface JobState {
  reply?: string;
  sent: number;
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
}

interface MailQueue {
  jobs: MailJob[];
  epoch: number;
  draining: boolean;
}

const queues = new Map<string, MailQueue>();

function queueOf(trigger: MailTrigger): MailQueue {
  const key = cursorFile(trigger.stateDir, trigger.account);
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
 * One poll of the mailbox. The cursor moves only on a renumbering; each UID above it is queued. The poll returns before
 * any mail runs, so a claude run never holds the tick or the account lock.
 */
export async function runTriggerPoll(trigger: MailTrigger, envelopes: readonly EmailEnvelope[], run: RunHimalaya): Promise<void> {
  assertSafeAccount(trigger.account);
  const queue = queueOf(trigger);
  await withAccountLock(trigger.account, async () => {
    const file = cursorFile(trigger.stateDir, trigger.account);
    const stored = readCursor(file);
    const plan = planPoll(envelopes, stored);
    if (plan.renumbered) {
      trigger.log(`mailbox UIDs fell below the cursor ${stored?.lastUid ?? 0}: cursor moved to ${plan.base.lastUid}, nothing delivered`);
      queue.epoch += 1;
      // The running job (index 0) keeps its place; queued poll jobs have UIDs of the old numbering and are dropped.
      queue.jobs = queue.jobs.filter((job, index) => index === 0 || job.uid === undefined);
    }
    if (plan.base !== stored) writeCursor(file, plan.base);
    for (const uid of plan.fresh) {
      enqueue(queue, { id: `uid:${uid}`, uid, run: (state) => pollMail(trigger, run, uid, state) });
    }
  });
  kick(trigger, queue);
}

async function pollMail(trigger: MailTrigger, run: RunHimalaya, uid: number, state: JobState): Promise<string | undefined> {
  const raw = await run(['message', 'export', String(uid), '--full']);
  return handleRaw(trigger, { raw, eventKey: `mail:${trigger.account}:uid:${uid}`, label: `mail ${uid}` }, state);
}

interface RawMail {
  raw: string;
  /** The dedupe key of a mail without Message-ID, and the event id of its delivery. */
  eventKey: string;
  label: string;
}

/**
 * Handles one raw mail. A mail already handled, a mail that the trigger does not take, and a mail that admission or the
 * sender gate refuses all return normally and are logged: that is a refusal, and the cursor moves past it. Only a failure
 * that may pass on a later attempt throws. Returns the key to record as handled.
 */
async function handleRaw(trigger: MailTrigger, mail: RawMail, state: JobState): Promise<string> {
  const message = parseMessage(mail.raw);
  const messageId = headerValue(message.headers, 'message-id');
  const recorded = messageId === undefined ? mail.eventKey : `mid:${messageId}`;
  if (messageId !== undefined && readHandled(handledFile(trigger.stateDir, trigger.account)).includes(recorded)) {
    trigger.log(`${mail.label} dropped: already handled`);
    return recorded;
  }
  const reason = dropReason(message.headers, trigger.account);
  if (reason !== undefined) {
    trigger.log(`${mail.label} dropped: ${reason}`);
    return recorded;
  }
  const decision = await admitMail(mail.raw, trigger.config.admit, Date.now());
  if (!decision.admitted) {
    trigger.log(`${mail.label} dropped: ${decision.reason}${decision.level ? ` (${decision.level})` : ''}`);
    return recorded;
  }
  const subject = headerValue(message.headers, 'subject') ?? '';
  const envelope = mailEnvelopeText({ from: decision.sender, subject, body: bodyText(mail.raw) });
  await deliver(trigger, { sender: decision.sender, envelope, eventKey: mail.eventKey, label: mail.label }, state);
  return recorded;
}

/**
 * Hands one admitted mail, already wrapped in the envelope, to the configured delivery. Inject goes through the channel
 * gate with the sender of the admission: a `false` from the gate is a refusal, logged with the entry to add. Isolated
 * keeps the reply of its run in `state`, so a failed notification retries without a second claude run.
 */
async function deliver(
  trigger: MailTrigger,
  mail: { sender: string; envelope: string; eventKey: string; label: string },
  state: JobState,
): Promise<void> {
  if (trigger.config.delivery === 'inject') {
    const accepted = await trigger.emit({ content: redactTokens(mail.envelope), eventId: mail.eventKey, sender: mail.sender });
    if (!accepted) {
      trigger.log(`${mail.label} refused by the channel gate: list email:${mail.sender} in OMC_CHANNEL_ALLOWED_SENDERS`);
    }
    return;
  }
  if (state.reply === undefined) {
    state.reply = await runIsolated({ key: mail.eventKey, prompt: mailPrompt(mail.envelope), outDir: join(trigger.stateDir, 'out') });
  }
  if (!trigger.config.deliver) return;
  const text = redactTokens(readFileSync(state.reply, 'utf8').trimEnd());
  for (const chunk of splitReply(text, TELEGRAM_TEXT_LIMIT).slice(state.sent)) {
    await trigger.notify(chunk);
    state.sent += 1;
  }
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

/** Sends a text to the owner over the enabled Telegram and Discord bot channels. Throws when none is enabled. */
export async function notifyOwner(text: string): Promise<void> {
  const config = getNotificationConfig();
  const payload: NotificationPayload = {
    event: 'script-message',
    sessionId: 'mail-trigger',
    message: text,
    timestamp: new Date().toISOString(),
  };
  const results: NotificationResult[] = [];
  if (config?.telegram?.enabled) results.push(await sendTelegram(config.telegram, payload));
  if (config?.['discord-bot']?.enabled) results.push(await sendDiscordBot(config['discord-bot'], payload));
  if (results.length === 0) throw new Error('no Telegram or Discord bot channel is enabled for the mail reply');
  const failed = results.filter((result) => !result.success).map((result) => result.platform);
  if (failed.length > 0) throw new Error(`mail reply not delivered to ${failed.join(', ')}`);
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
  const queue = queueOf(trigger);
  const handled = readHandled(handledFile(trigger.stateDir, trigger.account));
  let accepted = false;
  for (const message of messages) {
    // Without raw the mail carries no authentication, so it can only be unverified and the default minimum refuses it.
    const raw = message.raw ?? syntheticMail(message, Date.now());
    const eventKey = `mail:${trigger.account}:push:${message.id}`;
    const messageId = headerValue(parseMessage(raw).headers, 'message-id');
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
      const recorded = await attempt(trigger, job);
      await commit(trigger, queue, job, recorded);
      queue.jobs.shift();
    }
  } finally {
    queue.draining = false;
  }
}

/** Runs one job until it returns or its attempts are used up. A job given up returns undefined and records nothing. */
async function attempt(trigger: MailTrigger, job: MailJob): Promise<string | undefined> {
  const state: JobState = { sent: 0 };
  for (let tries = 1; ; tries += 1) {
    try {
      return await job.run(state);
    } catch (error) {
      if (tries >= MAX_MAIL_ATTEMPTS) {
        trigger.log(`${job.id} given up after ${tries} failed attempts: ${errorMessage(error)}`);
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
      if (recorded !== undefined) {
        const file = handledFile(trigger.stateDir, trigger.account);
        writeJsonFile(file, { seen: markSeen(readHandled(file), recorded) });
      }
      if (job.uid !== undefined && job.epoch === queue.epoch) {
        const file = cursorFile(trigger.stateDir, trigger.account);
        const cursor = readCursor(file) ?? { lastUid: 0 };
        if (job.uid > cursor.lastUid) writeCursor(file, { lastUid: job.uid });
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

function assertSafeAccount(account: string): void {
  if (!SAFE_ACCOUNT.test(account)) throw new Error('the mailbox address cannot name a state file');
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
