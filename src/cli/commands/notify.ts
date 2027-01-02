import { Command } from 'commander';
import { readFileSync } from 'fs';
import { basename, resolve } from 'path';
import { isOffRecordEgress } from '../../../scripts/lib/off-record-gate.mjs';
import { allowFilePath, senderKey } from '../../notifications/platforms/inbound.js';
import { approvePairing, formatSender, lastUsedOf, listPairings, parseSender, revokePairing } from '../../notifications/platforms/pairing.js';
import { setupInstructions } from '../../notifications/platform-setup.js';
import { platformAdapter, platformAdapters, platformSwitchName } from '../../notifications/platforms/registry.js';
import { getEnabledPlatforms, getNotificationConfig, replyAccessSources } from '../../notifications/config.js';
import { dispatchNotifications } from '../../notifications/dispatcher.js';
import { redactTokens } from '../../notifications/redact.js';
import { outboxEnabled } from '../../notifications/outbox.js';
import { projectFile } from '../../notifications/channel-actions.js';
import { willRetryByItself } from '../../notifications/index.js';
import type { NotificationConfig, NotificationPayload, NotificationResult } from '../../notifications/types.js';

const SEND_EVENT = 'script-message';

/** The switch that turns on each built-in platform. Adapters use their OMC_<ID> switch. */
const BUILTIN_SWITCHES: Record<string, string> = {
  telegram: 'OMC_TELEGRAM',
  discord: 'OMC_DISCORD',
  'discord-bot': 'OMC_DISCORD',
  slack: 'OMC_SLACK',
  'slack-bot': 'OMC_SLACK',
  webhook: 'OMC_WEBHOOK',
};

export interface NotifySendOptions {
  message?: string;
  /** A file to read the message from; `-` reads stdin. */
  file?: string;
  /** A first line put before the message. */
  subject?: string;
  /** Comma-separated platform ids. */
  to?: string;
  list?: boolean;
  quiet?: boolean;
  json?: boolean;
}

export interface NotifySendDeps {
  config: NotificationConfig | null;
  /** The session the command runs in (CLAUDE_CODE_SESSION_ID); an off-record session sends nothing. */
  sessionId?: string;
  /** Checks a --file path and returns the path to read; a refusal throws. Used only when OMC_NOTIFY_SEND_FILE_IN_PROJECT=1. */
  checkFile(path: string): string;
  readFile(path: string): string;
  readStdin(): Promise<string>;
  stdinIsTTY: boolean;
}

export interface NotifySendOutcome {
  /** 0 sent to every platform, 1 a delivery failed, 2 a usage or configuration error. */
  code: 0 | 1 | 2;
  stdout: string[];
  stderr: string[];
}

function refuse(message: string): NotifySendOutcome {
  return { code: 2, stdout: [], stderr: [message] };
}

/** Runs `omc notify send`. The command is off unless OMC_NOTIFY_SEND=1, because a model can call it through Bash. */
export async function runNotifySend(options: NotifySendOptions, deps: NotifySendDeps): Promise<NotifySendOutcome> {
  if (process.env.OMC_NOTIFY_SEND !== '1') {
    return refuse('omc notify send is off: set OMC_NOTIFY_SEND=1 to let this command send chat messages.');
  }
  if (isOffRecordEgress({ sessionId: deps.sessionId })) {
    return refuse('omc notify send is off: this session is off-record (omc: off-record), so nothing is sent.');
  }
  if (!deps.config) {
    return refuse('No notification config: set the notifications block in .omc-config.json or the OMC_* platform variables.');
  }

  const enabled = getEnabledPlatforms(deps.config, SEND_EVENT);
  if (options.list) {
    return { code: 0, stdout: options.json ? [JSON.stringify(enabled)] : enabled, stderr: [] };
  }

  if (!options.to) return refuse('--to is required: name the platforms, for example --to telegram.');
  const targets = options.to.split(',').map((target) => target.trim()).filter((target) => target.length > 0);
  if (targets.length === 0) return refuse('--to names no platform.');
  for (const target of targets) {
    if (!enabled.includes(target)) {
      return refuse(`platform ${target} is not enabled: set ${BUILTIN_SWITCHES[target] ?? platformSwitchName(target)}=1 and configure it.`);
    }
  }

  let body: string;
  try {
    if (options.message !== undefined) {
      body = options.message;
    } else if (options.file !== undefined) {
      if (options.file === '-' && deps.stdinIsTTY) return refuse('no message: stdin is a terminal and no text was given.');
      body = options.file === '-' ? await deps.readStdin() : deps.readFile(filePathToRead(options.file, deps));
    } else if (deps.stdinIsTTY) {
      return refuse('no message: pass a message, --file, or pipe the text on stdin.');
    } else {
      body = await deps.readStdin();
    }
  } catch (error) {
    return refuse(`cannot read the message: ${error instanceof Error ? error.message : String(error)}`);
  }

  const text = body.replace(/\r?\n$/, '');
  if (text.trim() === '') return refuse('the message is empty.');

  const payload: NotificationPayload = {
    event: SEND_EVENT,
    sessionId: 'omc-notify-send',
    message: options.subject ? `${options.subject}\n${text}` : text,
    timestamp: new Date().toISOString(),
  };
  const dispatch = await dispatchNotifications(deps.config, SEND_EVENT, payload, undefined, targets);
  if (outboxEnabled()) {
    // A failed chat send that may be repeated is queued for a later try, and the chat worker is started for it.
    // Loaded here, not at import, so the queue stays out of the command while the switch is off.
    const chatQueue = await import('../../notifications/chat-outbox.js');
    chatQueue.queueFailedChats(deps.config, SEND_EVENT, payload, undefined, dispatch.results);
    chatQueue.ensureChatWorker();
  }
  // A target without a result was held by its handoff gate or did not run: it is reported as failed, never as sent.
  const answered = new Set(dispatch.results.map((result) => result.platform));
  const unanswered: NotificationResult[] = targets
    .filter((target) => !answered.has(target))
    .map((target) => ({
      platform: target,
      success: false,
      error: 'no result: the handoff gate held the send or the platform did not run',
    }));
  const results = [...dispatch.results, ...unanswered];

  const stdout: string[] = [];
  const stderr: string[] = [];
  for (const result of results) {
    if (result.success) {
      stdout.push(`${result.platform}: sent`);
    } else if (willRetryByItself(result)) {
      stdout.push(`${result.platform}: queued for retry`);
    } else {
      stderr.push(`${result.platform}: ${redactTokens(result.error ?? 'unknown error')}${waitNote(result)}`);
    }
  }
  // Only a message that went out, or that the chat queue repeats by itself, is accepted: any other failure fails the command.
  const sent = results.length > 0 && results.every((result) => result.success || willRetryByItself(result));
  if (options.json) {
    const jsonResults = results.map((result) => ({
      platform: result.platform,
      success: result.success,
      ...(result.messageId !== undefined && { messageId: result.messageId }),
      ...(result.queued === true && { queued: true }),
      ...(result.refusal !== undefined && { refusal: result.refusal }),
      ...(result.error !== undefined && { error: redactTokens(result.error) }),
    }));
    return { code: sent ? 0 : 1, stdout: [JSON.stringify({ results: jsonResults })], stderr };
  }
  return { code: sent ? 0 : 1, stdout: options.quiet ? [] : stdout, stderr };
}

/**
 * What a failed message kept in the queue waits for: a refused key waits for a new key; a refused part is dropped and the rest
 * goes out from the chat queue; a webhook or relay message waits for the next notification or for `omc relay flush`. Empty when
 * the queue did not keep the message.
 */
function waitNote(result: NotificationResult): string {
  if (!result.queued) return '';
  if (result.refusal !== undefined) return '; the refused part is dropped, the rest of the message goes out from the chat queue';
  return result.retry?.refusedKey === true
    ? '; the message waits for a new key'
    : '; the message goes out at the next notification or with omc relay flush';
}

/** The --file path to read: checked against the project only when OMC_NOTIFY_SEND_FILE_IN_PROJECT=1, else read as given. */
function filePathToRead(path: string, deps: NotifySendDeps): string {
  return process.env.OMC_NOTIFY_SEND_FILE_IN_PROJECT === '1' ? deps.checkFile(path) : path;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function sendCommand(): Command {
  return new Command('send')
    .description('Send a message to chat platforms (needs OMC_NOTIFY_SEND=1)')
    .argument('[message]', 'Message text; without it the text comes from --file or stdin')
    .option('--to <platforms>', 'Comma-separated platform ids, for example telegram')
    .option('--file <path>', 'Read the message from a file; - reads stdin')
    .option('--subject <line>', 'First line put before the message')
    .option('--list', 'Print the enabled platforms and exit')
    .option('--quiet', 'Print nothing on stdout when the send succeeds')
    .option('--json', 'Print the result as JSON')
    .action(async (message: string | undefined, options: NotifySendOptions) => {
      const outcome = await runNotifySend(
        { ...options, message },
        {
          config: getNotificationConfig(),
          sessionId: process.env.CLAUDE_CODE_SESSION_ID,
          // A relative path is relative to the directory the command runs in, then checked against the project.
          checkFile: (path) => projectFile(resolve(path)).filePath,
          readFile: (path) => readFileSync(path, 'utf8'),
          readStdin: readAllStdin,
          stdinIsTTY: process.stdin.isTTY === true,
        },
      );
      for (const line of outcome.stdout) console.log(line);
      for (const line of outcome.stderr) console.error(line);
      process.exitCode = outcome.code;
    });
}

/** One chat sender with access: a pairing entry (source "paired") or a source listed outside the pairing file. */
interface AccessRow {
  platform: string;
  sender: string;
  granted: string | null;
  lastUsed: string | null;
  source: string;
}

const ENVIRONMENT_NOTE = 'Environment entries are read from this shell; a running reply listener keeps the values it started with.';

/** Platform ids that name one chat: `discord` also covers discord-bot, and `slack` also covers slack-bot. */
function platformAliases(platform: string): string[] {
  if (platform === 'discord') return ['discord', 'discord-bot'];
  if (platform === 'slack') return ['slack', 'slack-bot'];
  return [platform];
}

function unpairedRow(platform: string, sender: string, source: string): AccessRow {
  return { platform, sender, granted: null, lastUsed: lastUsedOf(platform, sender), source };
}

/** A pairing file that cannot be used: it does not parse, or it cannot be read, and the read error code says why. */
function unusableFileProblem(file: string): string {
  try {
    readFileSync(file, 'utf8');
    return `${file} does not parse`;
  } catch (error) {
    return `${file} cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`;
  }
}

/**
 * Every chat sender with access. Problems (allow files or config parts that do not parse) are appended to `problems`; a
 * last-used file that does not parse is appended to `seenProblems`, because it hides no sender.
 */
function accessRows(problems: string[], seenProblems: string[]): AccessRow[] {
  const pairing = listPairings();
  for (const file of pairing.unreadable) {
    (basename(file).startsWith('seen-') ? seenProblems : problems).push(unusableFileProblem(file));
  }
  const rows: AccessRow[] = pairing.entries.map((entry) => ({
    platform: entry.platform,
    sender: entry.sender,
    granted: entry.granted,
    lastUsed: entry.lastUsed,
    source: 'paired',
  }));
  for (const adapter of platformAdapters()) {
    const variable = `${platformSwitchName(adapter.id)}_ALLOWED_USERS`;
    for (const sender of (process.env[variable] ?? '').split(',').map((id) => id.trim()).filter((id) => id !== '')) {
      rows.push(unpairedRow(adapter.id, sender, `environment: ${variable}`));
    }
  }
  for (const access of replyAccessSources((problem) => problems.push(problem))) {
    rows.push(unpairedRow(access.platform, access.sender, access.variable !== undefined ? `environment: ${access.variable}` : access.source));
  }
  return rows;
}

/** The sender as the list shows it. A quoted id is wrapped in single quotes, so a shell passes it back to revoke unchanged. */
function listedSender(id: string): string {
  const shown = formatSender(id);
  return shown.startsWith('"') ? `'${shown.replace(/'/g, "'\\''")}'` : shown;
}

/** Only a chat adapter records the last time a sender's message was accepted; other platforms never write that mark. */
function lastUsedText(row: AccessRow): string {
  if (row.lastUsed !== null) return row.lastUsed;
  return platformAdapter(row.platform) ? 'never recorded' : 'not recorded on this platform';
}

function renderRow(row: AccessRow): string {
  return `${row.platform}  ${listedSender(row.sender)}  granted ${row.granted ?? 'unknown'}  last used ${lastUsedText(row)}  ${row.source}`;
}

/** `omc notify pair list`: prints every chat sender with access. Returns the exit code. */
function printAccess(): number {
  const problems: string[] = [];
  const seenProblems: string[] = [];
  const rows = accessRows(problems, seenProblems);
  for (const problem of [...problems, ...seenProblems]) console.error(problem);
  if (rows.length === 0) {
    if (problems.length === 0 && seenProblems.length === 0) console.log('No chat senders have access.');
  } else {
    for (const row of rows) console.log(renderRow(row));
    console.log(ENVIRONMENT_NOTE);
  }
  return problems.length + seenProblems.length > 0 ? 1 : 0;
}

/**
 * `omc notify pair revoke`: removes the sender from the pairing file and names every other place that still lists it.
 * Exit 0 only when something was removed and no other place lists the sender. While an allow file or config part does not
 * parse, the senders in it are unknown: nothing is removed, the places that still list the sender are named, and the exit is 1.
 * A last-used file that does not parse does not block the removal; it is named as not read.
 */
function revokeAccess(platform: string, text: string): number {
  const sender = parseSender(text);
  const shown = formatSender(sender);
  const problems: string[] = [];
  const seenProblems: string[] = [];
  const rows = accessRows(problems, seenProblems);
  const aliases = platformAliases(platform);
  const key = senderKey(platform, sender);
  const matched = rows.filter((row) => aliases.includes(row.platform) && senderKey(row.platform, row.sender) === key);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    // Still-listing places are named even here; nothing is removed while a part does not parse.
    for (const row of matched.filter((entry) => entry.source !== 'paired')) console.log(stillAllowedLine(row));
    console.error('Nothing was removed.');
    return 1;
  }

  if (matched.length === 0) {
    console.error(`No access found for ${platform} sender ${shown}.`);
    return 1;
  }

  let removed = false;
  for (const alias of aliases) {
    const result = revokePairing(alias, sender);
    if (result === 'unreadable') {
      console.error(`${allowFilePath(alias)} cannot be read or does not parse; nothing was removed.`);
      return 1;
    }
    if (result === 'locked') {
      console.error(`${allowFilePath(alias)} is locked by another process, so the revoke stopped there. Run revoke again.`);
      return 1;
    }
    if (result === 'revoked' || result === 'revoked-seen-unreadable') removed = true;
    if (result === 'revoked-seen-unreadable') {
      console.error(`seen-${alias}.json was not read: it cannot be read or does not parse, so its last-used mark was left as it is.`);
    }
  }
  if (removed) console.log(`Revoked ${platform} sender ${shown}.`);

  const remaining = matched.filter((row) => row.source !== 'paired');
  for (const row of remaining) console.log(stillAllowedLine(row));
  console.log(ENVIRONMENT_NOTE);
  return removed && remaining.length === 0 ? 0 : 1;
}

/** The line that names one place that still allows a sender. */
function stillAllowedLine(row: AccessRow): string {
  return row.source === 'private chat'
    ? 'Still allowed: this is the private Telegram chat id from the notifications config (telegram chatId) or OMC_TELEGRAM_CHAT_ID. Clear that chat id to remove it.'
    : `Still allowed: ${formatSender(row.sender)} is listed in ${row.source}. Remove it there and restart the reply listener.`;
}

export function notifyCommand(): Command {
  const pair = new Command('pair').description('Pair a chat sender that is not allowed yet');
  pair
    .command('approve')
    .description('Allow the sender that holds this pairing code on a platform')
    .argument('<platform>', 'Chat platform id, for example ntfy')
    .argument('<code>', 'Pairing code sent to the owner')
    .action((platform: string, code: string) => {
      const adapter = platformAdapter(platform);
      if (!adapter || adapter.allowsPairing === false) {
        console.error(`platform ${platform} takes no pairing: its adapter sends no pairing code, so there is nothing to approve.`);
        process.exitCode = 1;
        return;
      }
      const result = approvePairing(platform, code);
      if (!result.ok) {
        console.error(result.error);
        process.exitCode = 1;
        return;
      }
      console.log(`Paired ${platform} sender ${result.senderId}`);
    });
  pair
    .command('list')
    .description('List the chat senders that have access, with the date each was granted and last used, and where each is listed')
    .action(() => {
      const code = printAccess();
      if (code !== 0) process.exitCode = code;
    });
  pair
    .command('revoke')
    .description('Remove a chat sender, written as the list shows it, from the pairing file and name the other places that still list it')
    .argument('<platform>', 'Chat platform id, as the list shows it')
    .argument('<sender>', 'Sender, as the list shows it')
    .action((platform: string, text: string) => {
      const code = revokeAccess(platform, text);
      if (code !== 0) process.exitCode = code;
    });

  const setup = new Command('setup')
    .description('Print the steps, variables and webhook address to connect a chat platform')
    .argument('<platform>', 'Chat platform id, for example teams or whatsapp-cloud')
    .action((platform: string) => {
      const text = setupInstructions(platform);
      if (text === null) {
        console.error(`No setup steps for platform ${platform}`);
        process.exitCode = 2;
        return;
      }
      console.log(text);
    });

  return new Command('notify')
    .description('Chat notification platforms')
    .addCommand(pair)
    .addCommand(setup)
    .addCommand(sendCommand());
}
