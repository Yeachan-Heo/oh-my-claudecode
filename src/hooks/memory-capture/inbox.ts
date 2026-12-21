/**
 * The memory inbox: candidates captured from the user's words (OMC_MEMORY_CAPTURE=1) that wait for the owner's review.
 * The file is .omc/memory/inbox.jsonl, one JSON row per line. Nothing here writes to a trusted store.
 */

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { withFileLock } from '../../lib/file-lock.js';
import { findWorkspaceRoot, getGitTopLevel, resolveOmcPath } from '../../lib/worktree-paths.js';

export interface InboxRow {
  id: string;
  /** ISO time the candidate was captured. */
  time: string;
  session: string;
  text: string;
  /** The text the trigger matched. */
  trigger: string;
  status: 'candidate';
}

/**
 * The inbox file of a directory. A directory in git or in a workspace has the .omc of its repository, so one
 * inbox.jsonl. A directory outside any repository shares the non-git state anchor with others, so its file is named
 * by a hash of its path, as its project memory is.
 */
function inboxFileOf(root: string): string {
  if (getGitTopLevel(root) || findWorkspaceRoot(root)) return 'inbox.jsonl';
  return `inbox-${createHash('sha256').update(resolve(root)).digest('hex').slice(0, 16)}.jsonl`;
}

export function inboxPathOf(root: string): string {
  return resolveOmcPath(`memory/${inboxFileOf(root)}`, root);
}

/** Runs fn while the inbox is locked, so a capture and a review never interleave. */
export function withInboxLock<T>(root: string, fn: () => T | Promise<T>): Promise<T> {
  const path = inboxPathOf(root);
  mkdirSync(dirname(path), { recursive: true });
  return withFileLock(`${path}.lock`, fn, { timeoutMs: 5000 });
}

/** The rows of the inbox. A line that does not parse, or a row without a string id and text, is skipped. */
export function readInbox(root: string): InboxRow[] {
  const path = inboxPathOf(root);
  if (!existsSync(path)) return [];
  const rows: InboxRow[] = [];
  for (const line of readFileSync(path, 'utf-8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const row = JSON.parse(line) as InboxRow;
      if (typeof row?.id === 'string' && typeof row?.text === 'string') rows.push(row);
    } catch {
      // A torn line is dropped the next time the inbox is rewritten.
    }
  }
  return rows;
}

/** Replaces the inbox with `rows`. Call it under withInboxLock. */
export function writeInbox(root: string, rows: InboxRow[]): void {
  atomicWriteFileSync(inboxPathOf(root), rows.map(row => `${JSON.stringify(row)}\n`).join(''));
}

/** Adds rows at the end of the inbox. Call it under withInboxLock. */
export function appendInboxRows(root: string, rows: InboxRow[]): void {
  if (rows.length === 0) return;
  const path = inboxPathOf(root);
  mkdirSync(dirname(path), { recursive: true });
  // A torn last line (a run that died mid-append) would take the first new row with it, so it is closed off first.
  const existing = existsSync(path) ? readFileSync(path, 'utf-8') : '';
  const lead = existing !== '' && !existing.endsWith('\n') ? '\n' : '';
  appendFileSync(path, lead + rows.map(row => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600 });
}

/** The form in which two candidate texts are compared: Unicode form, case and spacing do not make a new candidate. */
export function normalizedText(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** The id of a candidate: the same text always has the same id. */
export function candidateIdOf(text: string): string {
  return `cand-${createHash('sha256').update(normalizedText(text)).digest('hex').slice(0, 12)}`;
}
