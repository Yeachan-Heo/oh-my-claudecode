// src/team/mailbox-unread.ts

/**
 * Readers of team mailboxes for the leader's view of unread work.
 *
 * A message is unread while none of its delivery fields is set (`isUndelivered`). Its kind is `ack`,
 * `report` or `question` (`messageKind`). A question to the leader stays open until the leader answers
 * the asker directly or sets `answered_at`; a delivery receipt alone does not close it.
 */

import { readFile, readdir } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import type { TeamMessageKind } from './types.js';
import { absPath, TeamPaths } from './state-paths.js';

const LEADER_WORKER = 'leader-fixed';
const TASK_FILE = /^(task-)?(\d{1,20})\.json$/;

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

/** Names of the team's workers from config.json; empty when the config is missing or unreadable. */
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

/** The leader's mailbox: its canonical JSON when that yields a message array, else the legacy JSONL. */
async function readLeaderMailbox(teamName: string, cwd: string): Promise<unknown[]> {
  const canonical = absPath(cwd, TeamPaths.mailbox(teamName, LEADER_WORKER));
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

function createdAtTime(message: unknown): number {
  const time = Date.parse(fieldOf(message, 'created_at'));
  return Number.isFinite(time) ? time : 0;
}

/**
 * The open questions to the leader of a team, oldest first. An unreadable config or mailbox gives an empty list.
 * A delivery receipt does not close a question; `answered_at` and the leader's direct reply do.
 */
export async function listOpenLeaderQuestions(teamName: string, cwd: string): Promise<OpenLeaderQuestion[]> {
  const workers = await readWorkerNames(teamName, cwd);
  if (workers.size === 0) return [];
  const statusesByOwner = await readTaskStatusesByOwner(teamName, cwd);
  const messages = await readLeaderMailbox(teamName, cwd);
  return messages
    .filter((message) => isOpenLeaderQuestion(message, workers, statusesByOwner))
    .sort((a, b) => createdAtTime(a) - createdAtTime(b))
    .map((message) => ({
      messageId: messageId(message),
      fromWorker: messageFromWorker(message),
      body: fieldOf(message, 'body'),
      createdAt: fieldOf(message, 'created_at'),
    }));
}
