/**
 * The mail trigger runs on top of the mailbox source: it takes the envelopes that the source already listed and admits
 * each new mail (see admit.ts). An admitted mail either starts one isolated claude run, or goes to the session as an
 * untrusted-data envelope (inject). The state lives under the user's claude config dir, in `.omc/mail/`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChannelEvent } from '../mcp/channel-sources.js';
import { bodyText, headerValue, parseMessage, type EmailEnvelope } from '../mcp/sources/email-message.js';
import { getNotificationConfig } from '../notifications/config.js';
import { sendDiscordBot, sendTelegram } from '../notifications/dispatcher.js';
import { redactTokens } from '../notifications/redact.js';
import type { NotificationPayload, NotificationResult } from '../notifications/types.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { admitMail, type AdmitConfig, type TrustLevel } from './admit.js';
import { cursorFile, markHandled, planPoll, readCursor, writeCursor, type MailCursor } from './cursor.js';
import { mailEnvelopeText, mailPrompt, runIsolated } from './isolated.js';

type RunHimalaya = (args: readonly string[]) => Promise<string>;

const TRUST_LEVELS: readonly TrustLevel[] = ['unverified', 'asserted', 'verified'];
const SAFE_ACCOUNT = /^[a-z0-9._+-]+@[a-z0-9.-]+$/;

export interface TriggerConfig {
  admit: AdmitConfig;
  /** `isolated`: one claude run per mail. `inject`: the envelope goes to the session. */
  delivery: 'isolated' | 'inject';
  /** Sends the reply of an isolated run to the owner's Telegram or Discord bot. */
  deliver: boolean;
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
 * Reads `<stateDir>/trigger.json`. It is absent until the owner writes it, and then the trigger does nothing. Unknown
 * or malformed values are refused with the name of the field.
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
  const tokens = raw.tokens === undefined ? undefined : (raw.tokens as Record<string, string>);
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
      tokens,
    },
    delivery,
    deliver: raw.deliver === true,
  };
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
  if (!SAFE_ACCOUNT.test(trigger.account)) throw new Error('the mailbox address cannot name a cursor file');
  await withAccountLock(trigger.account, async () => {
    const file = cursorFile(trigger.stateDir, trigger.account);
    const stored = readCursor(file);
    const plan = planPoll(envelopes, stored, trigger.account);
    if (plan.base !== stored) writeCursor(file, plan.base);
    let cursor: MailCursor = plan.base;
    for (const item of plan.fresh) {
      try {
        await handleMail(trigger, run, item.envelope.id, item.key);
      } catch (error) {
        trigger.log(`mail ${item.envelope.id} failed: ${errorMessage(error)}`);
      }
      cursor = markHandled(cursor, item);
      writeCursor(file, cursor);
    }
  });
}

/** Admits one mail by its UID and delivers it. Returns after the isolated run ends, so one account runs one mail at a time. */
async function handleMail(trigger: MailTrigger, run: RunHimalaya, uid: number, key: string): Promise<void> {
  const raw = await run(['message', 'export', String(uid), '--full']);
  const decision = await admitMail(raw, trigger.config.admit, Date.now());
  if (!decision.admitted) {
    trigger.log(`mail ${uid} dropped: ${decision.reason}${decision.level ? ` (${decision.level})` : ''}`);
    return;
  }
  const headers = parseMessage(raw).headers;
  const envelope = mailEnvelopeText({
    from: decision.sender,
    subject: headerValue(headers, 'subject') ?? '',
    body: bodyText(raw),
  });
  await deliverMail(trigger, envelope, key);
}

/** Hands one admitted mail, already wrapped in the envelope, to the configured delivery. */
export async function deliverMail(trigger: MailTrigger, envelope: string, key: string): Promise<void> {
  if (trigger.config.delivery === 'inject') {
    await trigger.emit({ content: redactTokens(envelope), eventId: key });
    return;
  }
  const file = await runIsolated({ key, prompt: mailPrompt(envelope), outDir: join(trigger.stateDir, 'out') });
  if (trigger.config.deliver) {
    const reply = readFileSync(file, 'utf8').trimEnd();
    await trigger.notify(redactTokens(reply));
  }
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

const locks = new Map<string, Promise<unknown>>();

/** Serializes the work of one account: the poll and the push route share its cursor file. */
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
