/**
 * `omc crash`: lists and shows the crash journal written by scripts/lib/crash-log.cjs (OMC_CRASH_LOG=1).
 * Rows are grouped by their signature. crash-index.json next to the journal records which signatures have an issue
 * address. The reader and the writers share one directory, crashLogDir(), so a row written by a hook process is read here.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { crashLogDir } from '../../../scripts/lib/crash-log.cjs';

const JOURNAL_FILES = ['crashes.jsonl.2', 'crashes.jsonl.1', 'crashes.jsonl'];
const INDEX_FILE = 'crash-index.json';

export interface CrashRow {
  ts: string;
  component: string;
  hook: string;
  kind: string;
  exit_code: number | null;
  version: string;
  node: string;
  platform: string;
  signature: string;
  message: string;
}

export interface CrashGroup {
  signature: string;
  count: number;
  first: string;
  last: string;
  hook: string;
  kind: string;
  message: string;
  reported: boolean;
  issue_url?: string;
}

interface IndexEntry {
  issue_url?: string;
}

function readRows(dir: string): CrashRow[] {
  const rows: CrashRow[] = [];
  for (const name of JOURNAL_FILES) {
    const file = join(dir, name);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line) as CrashRow);
      } catch {
        // A torn line from an interrupted write is skipped, the rest of the journal stays readable.
      }
    }
  }
  return rows;
}

function readIndex(dir: string): Record<string, IndexEntry> {
  const file = join(dir, INDEX_FILE);
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, IndexEntry> : {};
  } catch {
    return {};
  }
}

/** Groups every row of the journal by signature, newest group first. */
export function listCrashGroups(env: NodeJS.ProcessEnv = process.env): CrashGroup[] {
  const dir = crashLogDir(env);
  const index = readIndex(dir);
  const groups = new Map<string, CrashGroup>();
  for (const row of readRows(dir)) {
    const existing = groups.get(row.signature);
    if (existing) {
      existing.count += 1;
      if (row.ts < existing.first) existing.first = row.ts;
      if (row.ts > existing.last) {
        existing.last = row.ts;
        existing.message = row.message;
      }
      continue;
    }
    const entry = index[row.signature];
    groups.set(row.signature, {
      signature: row.signature,
      count: 1,
      first: row.ts,
      last: row.ts,
      hook: row.hook,
      kind: row.kind,
      message: row.message,
      reported: Boolean(entry?.issue_url),
      ...(entry?.issue_url ? { issue_url: entry.issue_url } : {}),
    });
  }
  return [...groups.values()].sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : 0));
}

/** Every row of one signature, oldest first. Empty when the signature is unknown. */
export function showCrash(signature: string, env: NodeJS.ProcessEnv = process.env): CrashRow[] {
  return readRows(crashLogDir(env))
    .filter((row) => row.signature === signature)
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
}

export function crashListCommand(options: { json?: boolean }): void {
  const groups = listCrashGroups();
  if (options.json) {
    console.log(JSON.stringify(groups, null, 2));
    return;
  }
  if (groups.length === 0) {
    console.log('No crashes recorded. The journal is written only with OMC_CRASH_LOG=1.');
    return;
  }
  for (const group of groups) {
    const state = group.reported ? `reported ${group.issue_url}` : 'not reported';
    console.log(`${group.signature.slice(0, 12)}  x${group.count}  ${group.kind}  ${group.hook}  last ${group.last}  ${state}`);
  }
}

export function crashShowCommand(signature: string, options: { json?: boolean }): number {
  const rows = showCrash(signature);
  if (rows.length === 0) {
    console.error(`No crash with signature ${signature}.`);
    return 1;
  }
  if (options.json) console.log(JSON.stringify(rows, null, 2));
  else for (const row of rows) console.log(JSON.stringify(row));
  return 0;
}
