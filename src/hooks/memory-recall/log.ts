/**
 * Append-only logs of the recall hook under .omc/state/memory-recall/: shadow rows (what the on mode would
 * inject) and accepted hints. Both are read by `omc memory recall-log`.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { getOmcRoot } from '../../lib/worktree-paths.js';

export interface ShadowRow {
  ts: string;
  session_id: string;
  gate: 'pass' | 'skip';
  /** Ids of the candidates that the on mode would have injected. */
  candidates: string[];
  /** Verdicts of the judge, when one ran: id and verdict. */
  verdicts: Array<{ id: string; verdict: string }>;
  /** Bytes of the context the on mode would have injected. */
  bytes: number;
}

export interface WakeRow {
  ts: string;
  session_id: string;
  id: string;
  sentence: string;
}

/** A selector run of the async mode that gave no usable answer; no item is injected for it. */
export interface RecallFailedRow {
  ts: string;
  session_id: string;
  event: 'recall_failed';
  reason: string;
}

function logDir(root: string): string {
  return join(getOmcRoot(root), 'state', 'memory-recall');
}

export function shadowPath(root: string): string {
  return join(logDir(root), 'shadow.jsonl');
}

export function wakesPath(root: string): string {
  return join(logDir(root), 'wakes.ndjson');
}

export function recallFailedLogPath(root: string): string {
  return join(logDir(root), 'recall-failed.jsonl');
}

function appendLine(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  appendFileSync(path, `${JSON.stringify(value)}\n`);
}

export function appendShadow(root: string, row: ShadowRow): void {
  appendLine(shadowPath(root), row);
}

export function appendWake(root: string, row: WakeRow): void {
  appendLine(wakesPath(root), row);
}

export function appendRecallFailed(root: string, row: RecallFailedRow): void {
  appendLine(recallFailedLogPath(root), row);
}

/** The last `count` shadow rows, oldest first. Lines that do not parse are skipped. */
export function readShadowTail(root: string, count: number): ShadowRow[] {
  const path = shadowPath(root);
  if (!existsSync(path)) return [];
  const rows: ShadowRow[] = [];
  for (const line of readFileSync(path, 'utf-8').split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as ShadowRow);
    } catch {
      // A torn line is skipped; the rest of the log still reads.
    }
  }
  return rows.slice(Math.max(0, rows.length - count));
}
