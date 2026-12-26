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
import { mailEnvelopeText, mailPrompt, runIsolated } from './isolated.js';

type RunHimalaya = (args: readonly string[]) => Promise<string>;

const TRUST_LEVELS: readonly TrustLevel[] = ['unverified', 'asserted', 'verified'];
const SAFE_ACCOUNT = /^[a-z0-9._+-]+@[a-z0-9.-]+$/;
const MAX_PUSH_MESSAGES = 20;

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
  /** Lowercase address of the mailbox. It names the cursor file. */
  account: string;
  /** `<claude config dir>/.omc/mail`. */
  stateDir: string;
  config: TriggerConfig;
  emit: (event: ChannelEvent) => Promise<boolean>;
  notify: (text: string) => Promise<void>;
  log: (line: string) => void;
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

/**
 * One pass over the envelopes of a poll. The cursor moves past each mail after it is handled, and a failed mail is logged
 * and skipped, so one bad mail does not hold the mailbox.
 */
export async function runTriggerPoll(
  trigger: MailTrigger,
  envelopes: readonly EmailEnvelope[],
  run: RunHimalaya,
): Promise<void> {
  assertSafeAccount(trigger.account);
  await withAccountLock(trigger.account, async () => {
    const file = cursorFile(trigger.stateDir, trigger.account);
    const stored = readCursor(file);
    const plan = planPoll(envelopes, stored, trigger.account);
    if (plan.base !== stored) writeCursor(file, plan.base);
    let cursor: MailCursor = plan.base;
    for (const item of plan.fresh) {
      let handled = true;
      try {
        handled = await handleMail(trigger, run, item.uid, item.key);
      } catch (error) {
        trigger.log(`mail ${item.uid} failed: ${errorMessage(error)}`);
      }
      if (!handled) {
        trigger.log(`mail ${item.uid} kept for the next poll`);
        break;
      }
      cursor = markHandled(cursor, item);
      writeCursor(file, cursor);
    }
  });
}

/** Admits one mail by its UID and delivers it. The account lock holds until an isolated run ends. */
async function handleMail(trigger: MailTrigger, run: RunHimalaya, uid: number, key: string): Promise<boolean> {
  const raw = await run(['message', 'export', String(uid), '--full']);
  const decision = await admitMail(raw, trigger.config.admit, Date.now());
  if (!decision.admitted) {
    trigger.log(`mail ${uid} dropped: ${decision.reason}${decision.level ? ` (${decision.level})` : ''}`);
    return true;
  }
  const subject = headerValue(parseMessage(raw).headers, 'subject') ?? '';
  return deliverMail(trigger, mailEnvelopeText({ from: decision.sender, subject, body: bodyText(raw) }), key, decision.sender);
}

/** Hands one admitted mail, already wrapped in the envelope, to the configured delivery. False when the gate refuses it. */
export async function deliverMail(trigger: MailTrigger, envelope: string, key: string, sender: string): Promise<boolean> {
  if (trigger.config.delivery === 'inject') {
    let accepted = false;
    try {
      accepted = await trigger.emit({ content: redactTokens(envelope), eventId: key, sender });
    } catch (error) {
      trigger.log(`${key} emit failed: ${errorMessage(error)}`);
    }
    if (!accepted) {
      trigger.log(`${key} refused by the channel gate: list email:${sender} in OMC_CHANNEL_ALLOWED_SENDERS`);
    }
    return accepted;
  }
  const file = await runIsolated({ key, prompt: mailPrompt(envelope), outDir: join(trigger.stateDir, 'out') });
  if (trigger.config.deliver) {
    await trigger.notify(redactTokens(readFileSync(file, 'utf8').trimEnd()));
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

interface PendingPush {
  key: string;
  message: PushMessage;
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
  const fresh = await withAccountLock(trigger.account, async () => {
    const file = pushSeenFile(trigger.stateDir, trigger.account);
    const state = readPushState(file);
    const items: PendingPush[] = [];
    for (const message of messages) {
      const key = `mail:${trigger.account}:push:${message.id}`;
      if (state.seen.includes(key)) continue;
      if (!state.pending.some((entry) => entry.key === key)) state.pending.push({ key, message });
      items.push({ key, message });
    }
    if (items.length > 0) writeJsonFile(file, { seen: state.seen, pending: state.pending });
    return items;
  });
  if (fresh.length === 0) return { status: 200 };
  void processPush(trigger, fresh).catch((error: unknown) => {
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

async function processPush(trigger: MailTrigger, items: PendingPush[]): Promise<void> {
  for (const { key, message } of items) {
    try {
      // Without raw the mail carries no authentication, so it can only be unverified and the default minimum refuses it.
      const raw = message.raw ?? syntheticMail(message, Date.now());
      const decision = await admitMail(raw, trigger.config.admit, Date.now());
      if (!decision.admitted) {
        trigger.log(`push ${message.id} dropped: ${decision.reason}${decision.level ? ` (${decision.level})` : ''}`);
        await completePush(trigger, key);
        continue;
      }
      const subject = headerValue(parseMessage(raw).headers, 'subject') ?? '';
      const delivered = await deliverMail(
        trigger,
        mailEnvelopeText({ from: decision.sender, subject, body: bodyText(raw) }),
        key,
        decision.sender,
      );
      if (!delivered) {
        trigger.log(`push ${message.id} kept pending: the channel gate refused it`);
        continue;
      }
      await completePush(trigger, key);
    } catch (error) {
      trigger.log(`push ${message.id} failed: ${errorMessage(error)}`);
    }
  }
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
    ? parsed.pending.filter(
        (entry): entry is PendingPush =>
          typeof entry === 'object' &&
          entry !== null &&
          typeof (entry as PendingPush).key === 'string' &&
          typeof (entry as PendingPush).message === 'object' &&
          (entry as PendingPush).message !== null,
      )
    : [];
  return { seen, pending };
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
