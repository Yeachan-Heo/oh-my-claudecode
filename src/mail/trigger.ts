/**
 * The mail trigger runs on top of the mailbox source: it takes the envelopes that the source already listed, admits each new
 * mail (see admit.ts), and either starts one isolated claude run or hands the envelope to the session (inject). The push
 * route takes the same path for mail that a relay posts. The state lives under the claude config dir, in `.omc/mail/`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IngressResult, IngressRoute } from '../ingress/http.js';
import type { ChannelEvent } from '../mcp/channel-sources.js';
import { bodyText, headerValue, parseMessage, type EmailEnvelope } from '../mcp/sources/email-message.js';
import { getNotificationConfig } from '../notifications/config.js';
import { sendDiscordBot, sendTelegram } from '../notifications/dispatcher.js';
import { redactTokens } from '../notifications/redact.js';
import type { NotificationPayload, NotificationResult } from '../notifications/types.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { admitMail, type AdmitConfig, type TrustLevel } from './admit.js';
import { cursorFile, markHandled, planPoll, readCursor, SEEN_LIMIT, writeCursor, writeJsonFile, type MailCursor } from './cursor.js';
import { mailEnvelopeText, mailPrompt, replyPath, runIsolated } from './isolated.js';

type RunHimalaya = (args: readonly string[]) => Promise<string>;
type MailHeaders = ReturnType<typeof parseMessage>['headers'];

const TRUST_LEVELS: readonly TrustLevel[] = ['unverified', 'asserted', 'verified'];
const SAFE_ACCOUNT = /^[a-z0-9._+-]+@[a-z0-9.-]+$/;
const MAX_PUSH_MESSAGES = 20;

/**
 * The waits before the second, third and fourth attempt of a push that the session did not take. A push that is still
 * pending after them stays in the state file: a relay retry or a restart delivers it.
 */
export const PUSH_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000, 600_000];

/** Mail ids whose push runs in this process, a run holds its id through its retries. A repeat of one is not started again. */
const pushInFlight = new Set<string>();

export interface TriggerConfig {
  admit: AdmitConfig;
  /** `isolated`: one claude run per mail. `inject`: the envelope goes to the session. */
  delivery: 'isolated' | 'inject';
  /** Sends the reply of an isolated run to the owner's Telegram or Discord bot. */
  deliver: boolean;
  /** Local receiver for POST /hook/mail. Absent: no receiver. */
  ingress?: { port: number; token: string };
}

/** The thread of a mail that the session took: a reply to its chat id goes to the sender, in the thread of the mail. */
export interface MailThread {
  to: string;
  subject: string;
  messageId: string | undefined;
  references: string;
}

export interface MailTrigger {
  /** Lowercase address of the mailbox. It names the cursor file. */
  account: string;
  /** `<claude config dir>/.omc/mail`. */
  stateDir: string;
  config: TriggerConfig;
  emit: (event: ChannelEvent) => Promise<boolean>;
  /** Keeps the thread of a mail that the session took, so a reply to its chat id reaches the sender. */
  remember: (chatId: string, thread: MailThread) => void;
  notify: (text: string) => Promise<void>;
  log: (line: string) => void;
  /** The waits before each retry of a push. Absent: PUSH_RETRY_DELAYS_MS. */
  retryDelaysMs?: readonly number[];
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

/** How one mail ended. `refused` is an admitted mail that the channel gate did not take: it stays deferred. */
type MailOutcome = 'dropped' | 'delivered' | 'refused' | 'failed';

/**
 * One pass over the envelopes of a poll. Returns the UIDs that the trigger owns in inject mode, the mail the session took
 * or is still owed: the mailbox source does not send those again. The cursor moves past each mail after it is handled. A
 * mail that the channel gate refuses is deferred and retried on the next polls, so it does not hold back later mail; a
 * failed mail is logged and skipped, so one bad mail does not hold the mailbox.
 */
export async function runTriggerPoll(
  trigger: MailTrigger,
  envelopes: readonly EmailEnvelope[],
  run: RunHimalaya,
): Promise<Set<number>> {
  assertSafeAccount(trigger.account);
  return withAccountLock(trigger.account, async () => {
    const owned = new Set<number>();
    const file = cursorFile(trigger.stateDir, trigger.account);
    const stored = readCursor(file);
    const plan = planPoll(envelopes, stored, trigger.account);
    if (plan.base !== stored) {
      if (stored?.deferred?.length) trigger.log(`${stored.deferred.length} deferred mail dropped: UIDVALIDITY changed`);
      writeCursor(file, plan.base);
    }
    let cursor: MailCursor = plan.base;
    const now = Date.now();
    for (const item of plan.base.deferred ?? []) {
      let outcome: MailOutcome = 'refused';
      if (now - item.since > trigger.config.admit.maxAgeMinutes * 60_000) {
        trigger.log(`mail ${item.uid} dropped: the channel gate refused it for longer than maxAgeMinutes`);
        outcome = 'dropped';
      } else {
        try {
          outcome = await handleMail(trigger, run, item.uid, item.key);
        } catch (error) {
          trigger.log(`mail ${item.uid} failed: ${errorMessage(error)}`);
        }
      }
      if (outcome !== 'refused') cursor = withoutDeferred(cursor, item.key);
      writeCursor(file, cursor);
    }
    for (const item of plan.fresh) {
      let outcome: MailOutcome = 'failed';
      try {
        outcome = await handleMail(trigger, run, item.uid, item.key);
      } catch (error) {
        trigger.log(`mail ${item.uid} failed: ${errorMessage(error)}`);
      }
      if (trigger.config.delivery === 'inject' && (outcome === 'delivered' || outcome === 'refused')) owned.add(item.uid);
      if (outcome === 'refused') {
        trigger.log(`mail ${item.uid} kept for the next poll: the channel gate refused it`);
        cursor = { ...cursor, deferred: [...(cursor.deferred ?? []), { uid: item.uid, key: item.key, since: Date.now() }] };
      }
      cursor = markHandled(cursor, item);
      writeCursor(file, cursor);
    }
    // A deferred mail is owned until it is delivered or dropped, so the source does not send it while the trigger retries.
    if (trigger.config.delivery === 'inject') for (const item of cursor.deferred ?? []) owned.add(item.uid);
    return owned;
  });
}

function withoutDeferred(cursor: MailCursor, key: string): MailCursor {
  const deferred = (cursor.deferred ?? []).filter((item) => item.key !== key);
  const { deferred: _deferred, ...rest } = cursor;
  return deferred.length > 0 ? { ...rest, deferred } : rest;
}

/** Admits one mail by its UID and delivers it. The account lock holds until an isolated run ends. */
async function handleMail(trigger: MailTrigger, run: RunHimalaya, uid: number, key: string): Promise<MailOutcome> {
  const raw = await run(['message', 'export', String(uid), '--full']);
  const decision = await admitMail(raw, trigger.config.admit, Date.now());
  if (!decision.admitted) {
    trigger.log(`mail ${uid} dropped: ${decision.reason}${decision.level ? ` (${decision.level})` : ''}`);
    return 'dropped';
  }
  const message = parseMessage(raw);
  const delivered = await deliverMail(trigger, {
    envelope: mailEnvelopeText({
      from: decision.sender,
      subject: headerValue(message.headers, 'subject') ?? '',
      body: bodyText(raw),
    }),
    key,
    sender: decision.sender,
    ...replyTarget(message.headers, decision.sender, `email-${uid}`),
    meta: { email_id: uid },
  });
  return delivered ? 'delivered' : 'refused';
}

/** The chat id that a reply answers: the Message-ID of the mail, or the fallback id, and the thread of the mail. */
function replyTarget(headers: MailHeaders, sender: string, fallbackChatId: string): { chatId: string; thread: MailThread } {
  const messageId = headerValue(headers, 'message-id');
  return {
    chatId: messageId ?? fallbackChatId,
    thread: {
      to: sender,
      subject: headerValue(headers, 'subject') ?? '',
      messageId,
      references: headerValue(headers, 'references') ?? '',
    },
  };
}

/** One admitted mail, ready for its delivery. */
export interface MailDelivery {
  /** The envelope text of the mail, as claude or the session reads it. */
  envelope: string;
  key: string;
  sender: string;
  chatId: string;
  thread: MailThread;
  meta: Record<string, string | number>;
}

/**
 * Hands one admitted mail to the configured delivery. Inject: the session takes it with its chat id, and false means the
 * channel gate refused it. Isolated: one claude run answers it, and a run whose reply file exists is not repeated, so a
 * retry after a failed notify does not run claude again.
 */
export async function deliverMail(trigger: MailTrigger, delivery: MailDelivery): Promise<boolean> {
  if (trigger.config.delivery === 'inject') {
    let accepted = false;
    try {
      accepted = await trigger.emit({
        content: redactTokens(delivery.envelope),
        eventId: delivery.key,
        sender: delivery.sender,
        meta: { ...delivery.meta, chat_id: delivery.chatId },
        reply: delivery.thread,
      });
    } catch (error) {
      trigger.log(`${delivery.key} emit failed: ${errorMessage(error)}`);
    }
    if (!accepted) {
      trigger.log(`${delivery.key} refused by the channel gate: list email:${delivery.sender} in OMC_CHANNEL_ALLOWED_SENDERS`);
      return false;
    }
    trigger.remember(delivery.chatId, delivery.thread);
    return true;
  }
  const outDir = join(trigger.stateDir, 'out');
  if (!existsSync(replyPath(outDir, delivery.key))) {
    await runIsolated({ key: delivery.key, prompt: mailPrompt(delivery.envelope), outDir });
  }
  if (trigger.config.deliver) {
    await trigger.notify(redactTokens(readFileSync(replyPath(outDir, delivery.key), 'utf8').trimEnd()));
  }
  return true;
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

/** A push that was accepted and not yet settled. `at` is the acceptance time, which the admission of the mail uses. */
interface PendingPush {
  key: string;
  message: PushMessage;
  at: number;
}

interface PushState {
  seen: string[];
  pending: PendingPush[];
}

/**
 * Takes the mail of one push. A mail id already delivered answers 200 and runs nothing. New mail, or mail whose earlier
 * delivery did not settle, answers 202 and stays pending in the state file until it is delivered. The ids live in their
 * own file, so a push never creates the mailbox cursor.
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
  const open = await withAccountLock(trigger.account, async () => {
    const file = pushSeenFile(trigger.stateDir, trigger.account);
    const state = readPushState(file);
    const entries: PendingPush[] = [];
    for (const message of messages) {
      const key = `mail:${trigger.account}:push:${message.id}`;
      if (state.seen.includes(key)) continue;
      let entry = state.pending.find((pending) => pending.key === key);
      if (entry === undefined) {
        entry = { key, message, at: Date.now() };
        state.pending.push(entry);
      }
      entries.push(entry);
    }
    if (entries.length > 0) writeJsonFile(file, { seen: state.seen, pending: state.pending });
    return entries;
  });
  if (open.length === 0) return { status: 200 };
  void processPush(trigger, open).catch((error: unknown) => {
    trigger.log(`push failed: ${errorMessage(error)}`);
  });
  return { status: 202 };
}

/** Retries the mail of an earlier push that was accepted but never settled, so a restart does not lose it. */
export async function resumePendingPushes(trigger: MailTrigger): Promise<void> {
  assertSafeAccount(trigger.account);
  const pending = await withAccountLock(trigger.account, async () => {
    return readPushState(pushSeenFile(trigger.stateDir, trigger.account)).pending;
  });
  if (pending.length > 0) await processPush(trigger, pending);
}

/** Marks one push delivered: it leaves pending and enters seen, so a later delivery of the same id answers 200. */
async function completePush(trigger: MailTrigger, key: string): Promise<void> {
  await withAccountLock(trigger.account, async () => {
    const file = pushSeenFile(trigger.stateDir, trigger.account);
    const state = readPushState(file);
    const next: PushState = {
      seen: [...state.seen, key].slice(-SEEN_LIMIT),
      pending: state.pending.filter((entry) => entry.key !== key),
    };
    writeJsonFile(file, next);
  });
}

async function pushSettled(trigger: MailTrigger, key: string): Promise<boolean> {
  return withAccountLock(trigger.account, async () => {
    return readPushState(pushSeenFile(trigger.stateDir, trigger.account)).seen.includes(key);
  });
}

/**
 * Runs the first attempt of the pushes that are not already in flight, one after another in batch order.
 * A push that does not settle then retries in the background on its own, so its waits do not hold back the others.
 * A push in flight keeps its key through its retries.
 */
async function processPush(trigger: MailTrigger, entries: PendingPush[]): Promise<void> {
  for (const entry of entries) {
    if (pushInFlight.has(entry.key)) continue;
    pushInFlight.add(entry.key);
    let settled: boolean;
    try {
      settled = await attemptPush(trigger, entry);
    } catch (error) {
      pushInFlight.delete(entry.key);
      throw error;
    }
    if (settled) {
      pushInFlight.delete(entry.key);
      continue;
    }
    void retryPush(trigger, entry)
      .catch((error: unknown) => trigger.log(`push ${entry.message.id} failed: ${errorMessage(error)}`))
      .finally(() => pushInFlight.delete(entry.key));
  }
}

/** Retries one push after its first attempt failed, with the waits of the retry list before each attempt. */
async function retryPush(trigger: MailTrigger, entry: PendingPush): Promise<void> {
  const delays = trigger.retryDelaysMs ?? PUSH_RETRY_DELAYS_MS;
  for (const delay of delays) {
    await wait(delay);
    if (await attemptPush(trigger, entry)) return;
  }
  trigger.log(`push ${entry.message.id} kept pending after ${delays.length + 1} attempts; a relay retry or a restart delivers it`);
}

/** One attempt at a push. True when it settled: delivered, or dropped by the admission. */
async function attemptPush(trigger: MailTrigger, { key, message, at }: PendingPush): Promise<boolean> {
  if (await pushSettled(trigger, key)) return true;
  try {
    // Without raw the mail carries no authentication, so it can only be unverified and the default minimum refuses it.
    // The admission is judged at the acceptance time, so a retry after a restart does not age the mail again.
    const raw = message.raw ?? syntheticMail(message, at);
    const decision = await admitMail(raw, trigger.config.admit, at);
    if (!decision.admitted) {
      trigger.log(`push ${message.id} dropped: ${decision.reason}${decision.level ? ` (${decision.level})` : ''}`);
      await completePush(trigger, key);
      return true;
    }
    const parsed = parseMessage(raw);
    const delivered = await deliverMail(trigger, {
      envelope: mailEnvelopeText({
        from: decision.sender,
        subject: headerValue(parsed.headers, 'subject') ?? '',
        body: bodyText(raw),
      }),
      key,
      sender: decision.sender,
      ...replyTarget(parsed.headers, decision.sender, `push-${message.id}`),
      meta: {},
    });
    if (!delivered) {
      trigger.log(`push ${message.id} kept pending: the channel gate refused it`);
      return false;
    }
    await completePush(trigger, key);
    return true;
  } catch (error) {
    trigger.log(`push ${message.id} failed: ${errorMessage(error)}`);
    return false;
  }
}

/** Resolves after `ms`. The timer does not keep the process alive; a pending push then waits for the next start. */
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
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

function pushSeenFile(stateDir: string, account: string): string {
  return join(stateDir, 'push', `${account}.json`);
}

function readPushState(file: string): PushState {
  if (!existsSync(file)) return { seen: [], pending: [] };
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { seen?: unknown; pending?: unknown };
  const seen = Array.isArray(parsed.seen) ? parsed.seen.filter((key): key is string => typeof key === 'string') : [];
  const pending = Array.isArray(parsed.pending)
    ? parsed.pending.filter(isPendingPush).map((entry) => {
        const at = (entry as { at?: unknown }).at;
        return { ...entry, at: typeof at === 'number' ? at : Date.now() };
      })
    : [];
  return { seen, pending };
}

function isPendingPush(entry: unknown): entry is PendingPush {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    typeof (entry as PendingPush).key === 'string' &&
    typeof (entry as PendingPush).message === 'object' &&
    (entry as PendingPush).message !== null
  );
}

function assertSafeAccount(account: string): void {
  if (!SAFE_ACCOUNT.test(account)) throw new Error('the mailbox address cannot name a state file');
}

const locks = new Map<string, Promise<unknown>>();

/** Serializes the work of one account: the poll and the push route share its state files. */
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
