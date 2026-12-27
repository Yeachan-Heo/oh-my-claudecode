/**
 * Mailbox source of the omc-channel server. Each poll lists the newest envelopes of the agent's mailbox through the
 * himalaya CLI and sends each envelope above the saved cursor as a channel event, oldest first. The first poll only
 * sets the cursor, so mail that arrived before the source started is not sent. The source runs only when OMC_EMAIL=1
 * and is a singleton: one session polls the mailbox at a time. Replies to mail the source emitted go out through
 * himalaya too, in the thread of that mail.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { startIngress } from '../../ingress/http.js';
import { redactTokens } from '../../notifications/redact.js';
import { registerSourceReply } from '../../notifications/channel-actions.js';
import {
  mailStateDir,
  mailWebhookRoute,
  notifyOwner,
  readTriggerConfig,
  resumePendingPushes,
  runTriggerPoll,
  type MailTrigger,
} from '../../mail/trigger.js';
import { type ChannelEvent, type ChannelSourceContext, registerChannelSource } from '../channel-sources.js';
import {
  authenticationResult,
  bodyText,
  dropReason,
  headerValue,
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

/** The mail that the source emitted or redelivered in this session, by chat id. A reply goes only to its sender. */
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
  run: HimalayaRunner;
  emit: ChannelSourceContext['emit'];
  log: (line: string) => void;
  /** The mail trigger, on when OMC_MAIL_TRIGGER=1 and trigger.json exists. It reads the same envelope list. */
  trigger?: MailTrigger;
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
  const statePath = join(poll.omcRoot, 'email', 'state.json');
  const envelopes = parseEnvelopeList(
    await poll.run(['envelope', 'list', '--output', 'json', '--page-size', String(ENVELOPE_PAGE_SIZE)]),
  );
  // In inject mode the trigger sends the mail it owns; the source sends the rest, so one mail reaches the session once.
  let owned = new Set<number>();
  if (poll.trigger !== undefined) {
    try {
      owned = await runTriggerPoll(poll.trigger, envelopes, poll.run);
    } catch (error) {
      poll.log(`mail trigger failed: ${errorMessage(error)}`);
    }
  }
  const state = readState(statePath);
  if (state === undefined) {
    writeState(statePath, { lastId: Math.max(0, ...envelopes.map((envelope) => envelope.id)) });
    return;
  }
  const fresh = envelopes.filter((envelope) => envelope.id > state.lastId).sort((a, b) => a.id - b.id);
  for (const envelope of fresh) {
    try {
      if (!owned.has(envelope.id)) await handleEnvelope(envelope, poll);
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
    writeState(statePath, { lastId: envelope.id });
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
  let attachments: string | undefined;
  if (envelope.hasAttachment && !config.skipAttachments) {
    try {
      attachments = await saveAttachments(envelope, poll);
    } catch (error) {
      log(`email ${envelope.id} attachments not saved: ${errorMessage(error)}`);
    }
  }
  const subject = headerValue(message.headers, 'subject') ?? '';
  const messageId = headerValue(message.headers, 'message-id');
  const chatId = messageId ?? `email-${envelope.id}`;
  const lines = [`From: ${sender}`, `Subject: ${subject}`];
  if (attachments !== undefined) lines.push(`Attachments: ${attachments}`);
  const thread: EmailThread = { to: sender, subject, messageId, references: headerValue(message.headers, 'references') ?? '' };
  const event: ChannelEvent = {
    content: `${lines.join('\n')}\n\n${bodyText(raw)}`,
    sender,
    eventId: `email-${envelope.id}`,
    meta: { chat_id: chatId, email_id: envelope.id },
    reply: thread,
  };
  threads.set(chatId, thread);
  if (!(await poll.emit(event))) threads.delete(chatId);
}

async function readMessage(poll: MailboxPoll, id: number): Promise<string> {
  try {
    return await poll.run(['message', 'export', String(id), '--full']);
  } catch (error) {
    throw new ReadFailed(errorMessage(error));
  }
}

/** Takes back the thread of a mail that is sent again after a restart. */
function restoreThread(chatId: string, reply: unknown): void {
  const { to, subject, messageId, references } = (reply ?? {}) as Partial<EmailThread>;
  if (typeof to !== 'string' || typeof subject !== 'string' || typeof references !== 'string') return;
  threads.set(chatId, { to, subject, messageId: typeof messageId === 'string' ? messageId : undefined, references });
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
async function saveAttachments(envelope: EmailEnvelope, poll: MailboxPoll): Promise<string> {
  const dir = join(poll.omcRoot, 'email', String(envelope.id));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await poll.run(['attachment', 'download', String(envelope.id), '--downloads-dir', dir]);
  return dir;
}

/** The source factory: polls at once and then every pollMs until the server stops. */
function emailSource(ctx: ChannelSourceContext): void {
  const config = readEmailConfig(process.env);
  ownAddress = config.address;
  const trigger = process.env.OMC_MAIL_TRIGGER === '1' ? startMailTrigger(ctx, config) : undefined;
  let running = false;
  const tick = (): void => {
    if (running) return;
    running = true;
    pollMailbox({
      config,
      omcRoot: ctx.omcRoot,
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
  ctx.signal.addEventListener('abort', () => clearInterval(timer), { once: true });
}

/** True when OMC_EMAIL=1 asks for the mailbox source. The server registers it only then. */
export function emailSourceEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_EMAIL === '1';
}

/**
 * The mail trigger of this session, built from trigger.json in the mail state directory. It is off when that file is absent.
 * Its push receiver starts only when the file names an ingress port. The token is never logged.
 */
function startMailTrigger(ctx: ChannelSourceContext, config: EmailConfig): MailTrigger | undefined {
  const log = (line: string) => console.error(`[omc-channel] ${line}`);
  const stateDir = mailStateDir();
  let triggerConfig: ReturnType<typeof readTriggerConfig>;
  try {
    triggerConfig = readTriggerConfig(stateDir, config.authservId);
  } catch (error) {
    log(`mail trigger off: ${errorMessage(error)}`);
    return undefined;
  }
  if (triggerConfig === undefined) {
    log('OMC_MAIL_TRIGGER=1 but no trigger.json in the mail state directory: the mail trigger stays off');
    return undefined;
  }
  const trigger: MailTrigger = {
    account: config.address,
    stateDir,
    config: triggerConfig,
    emit: ctx.emit,
    remember: (chatId, thread) => threads.set(chatId, thread),
    notify: notifyOwner,
    log,
  };
  void resumePendingPushes(trigger).catch((error: unknown) => log(`push resume failed: ${errorMessage(error)}`));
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
  registerChannelSource('email', emailSource, { singleton: true, durable: true, restoreReply: restoreThread });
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

function writeState(path: string, state: EmailState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const staged = `${path}.tmp`;
  writeFileSync(staged, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(staged, path);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
