// src/team/mailbox-unread.ts

/**
 * Readers of team mailboxes for the leader's view of unread work.
 *
 * A message is unread while none of its delivery fields is set (`isUndelivered`). Its kind is `ack`,
 * `report` or `question` (`messageKind`). A question to the leader stays open until the leader answers
 * the asker directly or sets `answered_at`; a delivery receipt alone does not close it.
 *
 * `describeUnreadMail` turns the unread work into the lines `omc team status` prints: worker messages
 * that have waited more than five minutes, and the leader's reports and open questions with the commands
 * that read, mark and answer them.
 */

import { readFile, readdir } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import type { TeamDispatchRequest, TeamMessageKind } from './types.js';
import { absPath, TeamPaths } from './state-paths.js';
import { listDispatchRequests } from './dispatch-queue.js';
import { MAILBOX_REASON_TEXT } from './mailbox-reasons.js';
import { formatOmcCliInvocation, resolveOmcCliPrefix } from '../utils/omc-cli-rendering.js';
import { renderTeamApiText } from '../../scripts/lib/team-api-text-command.mjs';

const LEADER_WORKER = 'leader-fixed';
const TASK_FILE = /^(task-)?(\d{1,20})\.json$/;
/** A message to a worker is reported only once it has waited longer than this. */
const WORKER_UNREAD_AFTER_MS = 5 * 60_000;
/** Unread messages listed per worker; the rest are counted in a `more=` line. */
const WORKER_UNREAD_LINES = 3;
/** Characters of a message body shown on a status line. */
const PREVIEW_CHARS = 60;
const ANSWER_PLACEHOLDER = '<answer>';

export interface OpenLeaderQuestion {
  messageId: string;
  fromWorker: string;
  body: string;
  createdAt: string;
}

function safeString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function fieldOf(message: unknown, name: string): string {
  if (!message || typeof message !== 'object') return '';
  return safeString((message as Record<string, unknown>)[name]);
}

/** Whether a message is still unread: no `delivered_at`, `deliveredAt` or `delivered` is set. */
export function isUndelivered(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const candidate = message as Record<string, unknown>;
  if (candidate.delivered === true) return false;
  return [candidate.delivered_at, candidate.deliveredAt, candidate.delivered].every(
    (value) => safeString(value).trim() === '',
  );
}

/** The kind of a message: its `kind` when valid, else `ack` when the body starts with ACK, else `report`. */
export function messageKind(message: unknown): TeamMessageKind {
  const kind = fieldOf(message, 'kind');
  if (kind === 'ack' || kind === 'report' || kind === 'question') return kind;
  return /^ACK\b/.test(fieldOf(message, 'body')) ? 'ack' : 'report';
}

export function messageFromWorker(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const candidate = message as Record<string, unknown>;
  return safeString(candidate.from_worker ?? candidate.from).trim();
}

export function messageToWorker(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const candidate = message as Record<string, unknown>;
  return safeString(candidate.to_worker ?? candidate.to).trim();
}

function messageId(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const candidate = message as Record<string, unknown>;
  return safeString(candidate.message_id).trim() || safeString(candidate.id).trim();
}

/**
 * Parse the canonical mailbox JSON shape ({ worker, messages: [] } or a bare array).
 * Returns null when the file yields no message array (missing, malformed, mid-write, or no messages field).
 */
export async function readMailboxFileMessages(filePath: string): Promise<unknown[] | null> {
  try {
    if (!existsSync(filePath)) return null;
    const raw = await readFile(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).messages)) {
      return (parsed as Record<string, unknown>).messages as unknown[];
    }
    return null;
  } catch {
    // A malformed mailbox (e.g. mid-write) must never break idle accounting.
    return null;
  }
}

/** Parse the legacy JSONL mailbox shape (one message per line); the last row for a message id wins. */
export async function readMailboxFileMessagesJsonl(filePath: string): Promise<unknown[]> {
  try {
    if (!existsSync(filePath)) return [];
    const raw = await readFile(filePath, 'utf-8');
    const byMessageId = new Map<string, unknown>();
    const withoutId: unknown[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const id = messageId(parsed);
        if (id) byMessageId.set(id, parsed);
        else withoutId.push(parsed);
      } catch {
        // skip malformed legacy row
      }
    }
    return [...byMessageId.values(), ...withoutId];
  } catch {
    return [];
  }
}

async function readJsonRecord(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf-8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Names of the team's workers from config.json, in config order; empty when the config is missing or unreadable. */
async function readWorkerNames(teamName: string, cwd: string): Promise<Set<string>> {
  const config = await readJsonRecord(absPath(cwd, TeamPaths.config(teamName)));
  const workers: unknown = config?.workers;
  const list = Array.isArray(workers) ? workers : [];
  return new Set(list.map((worker) => fieldOf(worker, 'name').trim()).filter((name) => name !== ''));
}

/** Task statuses by owner, from the team's task files; a canonical `task-<id>.json` wins over its legacy twin. */
async function readTaskStatusesByOwner(teamName: string, cwd: string): Promise<Map<string, string[]>> {
  const statuses = new Map<string, string[]>();
  const dir = absPath(cwd, TeamPaths.tasks(teamName));
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return statuses;
  }
  const chosen = new Map<string, string>();
  for (const name of names) {
    const match = TASK_FILE.exec(name);
    if (!match) continue;
    const id = match[2]!;
    if (match[1] || !chosen.has(id)) chosen.set(id, name);
  }
  for (const name of chosen.values()) {
    const task = await readJsonRecord(join(dir, name));
    const owner = safeString(task?.owner).trim();
    const status = safeString(task?.status).trim();
    if (!owner || !status) continue;
    statuses.set(owner, [...(statuses.get(owner) ?? []), status]);
  }
  return statuses;
}

/** A team mailbox's messages: its canonical JSON when that yields a message array, else the legacy JSONL. */
async function readMailbox(teamName: string, cwd: string, worker: string): Promise<unknown[]> {
  const canonical = absPath(cwd, TeamPaths.mailbox(teamName, worker));
  return (await readMailboxFileMessages(canonical)) ?? readMailboxFileMessagesJsonl(`${canonical.slice(0, -'.json'.length)}.jsonl`);
}

/** A question to the leader that stays open: not answered, and asked by a worker of the team that still has open work. */
function isOpenLeaderQuestion(
  message: unknown,
  workers: ReadonlySet<string>,
  statusesByOwner: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (messageToWorker(message) !== LEADER_WORKER || messageKind(message) !== 'question') return false;
  if (fieldOf(message, 'answered_at').trim() !== '') return false;
  const asker = messageFromWorker(message);
  if (!workers.has(asker)) return false;
  const statuses = statusesByOwner.get(asker) ?? [];
  return statuses.length === 0 || statuses.some((status) => status !== 'completed' && status !== 'failed');
}

/** The time a message was created, in milliseconds; NaN when `created_at` is missing or not a date. */
function messageTime(message: unknown): number {
  return Date.parse(fieldOf(message, 'created_at'));
}

/** Oldest first. A message without a valid time sorts as the epoch. */
function byCreatedAt(a: unknown, b: unknown): number {
  const timeA = messageTime(a);
  const timeB = messageTime(b);
  return (Number.isFinite(timeA) ? timeA : 0) - (Number.isFinite(timeB) ? timeB : 0);
}

interface LeaderInbox {
  /** Open questions to the leader, oldest first. */
  questions: unknown[];
  /** Unread reports to the leader, oldest first: not an ack, not answered, not an open question. */
  reports: unknown[];
}

/** The leader's open questions and unread reports. An unreadable config, task or mailbox gives empty lists. */
async function readLeaderInbox(teamName: string, cwd: string): Promise<LeaderInbox> {
  const workers = await readWorkerNames(teamName, cwd);
  const statusesByOwner = await readTaskStatusesByOwner(teamName, cwd);
  const inbox = (await readMailbox(teamName, cwd, LEADER_WORKER)).filter(
    (message) => messageToWorker(message) === LEADER_WORKER,
  );
  const isOpen = (message: unknown): boolean => isOpenLeaderQuestion(message, workers, statusesByOwner);
  return {
    questions: inbox.filter(isOpen).sort(byCreatedAt),
    reports: inbox
      .filter((message) =>
        isUndelivered(message)
        && messageKind(message) !== 'ack'
        && fieldOf(message, 'answered_at').trim() === ''
        && !isOpen(message))
      .sort(byCreatedAt),
  };
}

/**
 * The open questions to the leader of a team, oldest first. An unreadable config or mailbox gives an empty list.
 * A delivery receipt does not close a question; `answered_at` and the leader's direct reply do.
 */
export async function listOpenLeaderQuestions(teamName: string, cwd: string): Promise<OpenLeaderQuestion[]> {
  const { questions } = await readLeaderInbox(teamName, cwd);
  return questions.map((message) => ({
    messageId: messageId(message),
    fromWorker: messageFromWorker(message),
    body: fieldOf(message, 'body'),
    createdAt: fieldOf(message, 'created_at'),
  }));
}

/** The command that reads the leader's mailbox without delivered messages. It also returns the open questions. */
export function leaderMailboxListCommand(teamName: string): string {
  const input = JSON.stringify({ team_name: teamName, worker: LEADER_WORKER, include_delivered: false });
  return formatOmcCliInvocation(`team api mailbox-list --input '${input}' --json`);
}

/** The command that marks one message of the leader delivered. */
export function leaderMarkDeliveredCommand(teamName: string, messageId: string): string {
  const input = JSON.stringify({ team_name: teamName, worker: LEADER_WORKER, message_id: messageId });
  return formatOmcCliInvocation(`team api mailbox-mark-delivered --input '${input}' --json`);
}

/** The text-form command in which the leader answers a worker. The answer goes in the here-document. */
export function leaderAnswerCommand(teamName: string, worker: string): string {
  return renderTeamApiText({
    prefix: resolveOmcCliPrefix(),
    operation: 'send-message',
    input: { team_name: teamName, from_worker: LEADER_WORKER, to_worker: worker },
    field: 'body',
    text: ANSWER_PLACEHOLDER,
    jsonOutput: true,
  });
}

/**
 * The age of a message at `now`: minutes below an hour, hours below a day, then days.
 * A missing or invalid time gives `unknown`.
 */
function formatAge(time: number, now: number): string {
  if (!Number.isFinite(time)) return 'unknown';
  const minutes = Math.max(0, Math.floor((now - time) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** The age of the oldest message in the list; `unknown` when none has a valid time. */
function oldestAge(messages: unknown[], now: number): string {
  const times = messages.map(messageTime).filter((time) => Number.isFinite(time));
  return formatAge(Math.min(...times), now);
}

function isControlCharacter(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** The first characters of a message body on one line: whitespace runs become one space and control characters go. */
function previewText(body: string): string {
  const flat = [...body.replace(/\s+/g, ' ')].filter((char) => !isControlCharacter(char)).join('').trim();
  return [...flat].slice(0, PREVIEW_CHARS).join('');
}

/** What the status says about a worker's unread message: the notification state, or the reason it was not sent. */
function notificationReason(request: TeamDispatchRequest | undefined): string {
  if (!request) return 'no notification was recorded';
  if (request.status === 'notified' || request.status === 'delivered') return 'notified, not marked read yet';
  const code = request.last_reason?.trim() ?? '';
  if (code === '') return 'no notification was recorded';
  return Object.hasOwn(MAILBOX_REASON_TEXT, code) ? `${MAILBOX_REASON_TEXT[code]} (${code})` : code;
}

/** Worker messages that are still unread after the threshold: the oldest few per worker, then a count of the rest. */
async function workerUnreadLines(teamName: string, cwd: string, now: number): Promise<string[]> {
  const requests = await listDispatchRequests(teamName, cwd, { kind: 'mailbox' });
  const requestByMessage = new Map<string, TeamDispatchRequest>();
  for (const request of requests) {
    if (request.message_id) requestByMessage.set(request.message_id, request);
  }

  const lines: string[] = [];
  for (const worker of await readWorkerNames(teamName, cwd)) {
    if (worker === LEADER_WORKER) continue;
    const unread = (await readMailbox(teamName, cwd, worker))
      .filter((message) => messageToWorker(message) === worker && isUndelivered(message))
      .filter((message) => {
        const time = messageTime(message);
        return !Number.isFinite(time) || now - time > WORKER_UNREAD_AFTER_MS;
      })
      .sort(byCreatedAt);
    for (const message of unread.slice(0, WORKER_UNREAD_LINES)) {
      const id = messageId(message);
      const reason = notificationReason(requestByMessage.get(id));
      const preview = previewText(fieldOf(message, 'body'));
      lines.push(
        `unread worker=${worker} age=${formatAge(messageTime(message), now)} from=${messageFromWorker(message) || 'unknown'}`
        + ` message_id=${id || 'unknown'} reason=${JSON.stringify(reason)} text=${JSON.stringify(preview)}`,
      );
    }
    if (unread.length > WORKER_UNREAD_LINES) lines.push(`unread worker=${worker} more=${unread.length - WORKER_UNREAD_LINES}`);
  }
  return lines;
}

/** The leader's unread reports and open questions, each with the command that reads or answers it. Nothing when there are none. */
async function leaderUnreadLines(teamName: string, cwd: string, now: number): Promise<string[]> {
  const { questions, reports } = await readLeaderInbox(teamName, cwd);
  if (questions.length === 0 && reports.length === 0) return [];

  const lines = [
    `leader_unread reports=${reports.length} questions=${questions.length} oldest=${oldestAge([...reports, ...questions], now)}`,
    `read: ${leaderMailboxListCommand(teamName)}`,
    `mark handled: ${leaderMarkDeliveredCommand(teamName, '<message_id>')}`,
  ];
  for (const question of questions) {
    const worker = messageFromWorker(question);
    const preview = previewText(fieldOf(question, 'body'));
    lines.push(`question worker=${worker} age=${formatAge(messageTime(question), now)} text=${JSON.stringify(preview)}`);
    lines.push(...leaderAnswerCommand(teamName, worker).split('\n'));
  }
  return lines;
}

/**
 * The lines that show unread mail in `omc team status`: worker messages older than five minutes, oldest first,
 * then the leader's unread reports and open questions. Empty when nothing is unread.
 */
export async function describeUnreadMail(teamName: string, cwd: string, now = Date.now()): Promise<string[]> {
  return [
    ...(await workerUnreadLines(teamName, cwd, now)),
    ...(await leaderUnreadLines(teamName, cwd, now)),
  ];
}
