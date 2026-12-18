/**
 * `omc crash`: lists, shows and reports the crash journal written by scripts/lib/crash-log.cjs (OMC_CRASH_LOG=1).
 * Rows are grouped by their signature. crash-index.json next to the journal records the issue address of each reported
 * signature. The reader and the writers share one directory, crashLogDir(), so a row written by a hook process is read here.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crashLogDir, packageRepository } from '../../../scripts/lib/crash-log.cjs';
import { CRASH_RULES, sanitizeCrashText, type CrashRule } from '../../crash/sanitize.js';

const JOURNAL_FILES = ['crashes.jsonl.2', 'crashes.jsonl.1', 'crashes.jsonl'];
const INDEX_FILE = 'crash-index.json';
const SIGNATURE = /^[0-9a-f]{64}$/;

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

export type CrashReportResult =
  | { status: 'unknown-signature'; exitCode: 1 }
  | { status: 'refused'; reason: string; exitCode: 1 }
  | { status: 'preview'; text: string; sha256: string; exitCode: 0 }
  | { status: 'wrong-confirm'; exitCode: 1 }
  | { status: 'existing'; url: string; exitCode: 0 }
  | { status: 'reported'; url: string; exitCode: 0 }
  | { status: 'manual'; text: string; exitCode: 2 }
  | { status: 'failed'; text: string; error: string; exitCode: 1 };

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

function writeIndex(dir: string, index: Record<string, IndexEntry>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`, 'utf8');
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

function reportBody(group: CrashGroup, rows: CrashRow[]): string {
  const last = rows[rows.length - 1];
  return [
    'A hook, MCP server or CLI process failed. Recorded by omc crash.',
    `kind: ${group.kind}`,
    `component: ${last.component}`,
    `hook: ${group.hook}`,
    `exit code: ${last.exit_code ?? 'none'}`,
    `occurrences: ${group.count} (first ${group.first}, last ${group.last})`,
    `omc version: ${last.version}, node ${last.node}, platform ${last.platform}`,
    `message: ${group.message}`,
  ].join('\n');
}

/** owner/repo for the issue: OMC_CRASH_REPO, otherwise the repository of package.json. */
function reportRepository(env: NodeJS.ProcessEnv): string | undefined {
  return env.OMC_CRASH_REPO || packageRepository();
}

function gh(args: string[]): { status: number; stdout: string } {
  const result = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true });
  return { status: result.status ?? -1, stdout: result.stdout ?? '' };
}

/**
 * Builds the report of one signature after sanitizing it. Without `confirm` it only returns the text and its sha256; the
 * confirmation is the first 12 characters of that sha256, so it is tied to the exact text. Then it checks for an
 * existing issue with the signature and creates one with `gh`. Without gh or a login the text is returned for manual
 * pasting, with exit code 2.
 */
export function crashReportCommand(
  signature: string,
  options: { confirm?: string; rules?: readonly CrashRule[]; env?: NodeJS.ProcessEnv },
): CrashReportResult {
  const env = options.env ?? process.env;
  if (!SIGNATURE.test(signature)) return { status: 'unknown-signature', exitCode: 1 };
  const rows = showCrash(signature, env);
  const group = listCrashGroups(env).find((candidate) => candidate.signature === signature);
  if (rows.length === 0 || !group) return { status: 'unknown-signature', exitCode: 1 };

  const sanitized = sanitizeCrashText(reportBody(group, rows), { env, rules: options.rules ?? CRASH_RULES });
  if (sanitized.refused) return { status: 'refused', reason: sanitized.reason, exitCode: 1 };
  const text = `signature: ${signature}\n${sanitized.text}`;
  const sha256 = createHash('sha256').update(text).digest('hex');
  if (options.confirm === undefined) return { status: 'preview', text, sha256, exitCode: 0 };
  if (options.confirm !== sha256.slice(0, 12)) return { status: 'wrong-confirm', exitCode: 1 };

  const repo = reportRepository(env);
  const ready = gh(['auth', 'status']).status === 0;
  if (!repo || !ready) return { status: 'manual', text, exitCode: 2 };

  const existing = gh(['issue', 'list', '--repo', repo, '--search', signature, '--state', 'all', '--json', 'url', '--limit', '5']);
  if (existing.status !== 0) return { status: 'manual', text, exitCode: 2 };
  let found: Array<{ url: string }>;
  try {
    found = JSON.parse(existing.stdout || '[]') as Array<{ url: string }>;
  } catch {
    return { status: 'manual', text, exitCode: 2 };
  }
  if (found.length > 0) return { status: 'existing', url: found[0].url, exitCode: 0 };

  const title = `Hook crash: ${group.hook} ${group.kind} (${signature.slice(0, 12)})`;
  const created = gh(['issue', 'create', '--repo', repo, '--title', title, '--body', text]);
  const url = created.stdout.trim().split('\n').pop() ?? '';
  if (created.status !== 0 || !url) return { status: 'failed', text, error: 'gh issue create failed', exitCode: 1 };

  const index = readIndex(crashLogDir(env));
  index[signature] = { ...index[signature], issue_url: url };
  writeIndex(crashLogDir(env), index);
  return { status: 'reported', url, exitCode: 0 };
}

/** Prints a report result for the terminal and returns its exit code. */
export function printCrashReport(result: CrashReportResult): number {
  switch (result.status) {
    case 'unknown-signature':
      console.error('No crash with this signature. Run "omc crash list" to see the signatures.');
      break;
    case 'refused':
      console.error(`Not reported: the sanitizer refused the text (${result.reason}).`);
      break;
    case 'preview':
      console.log(result.text);
      console.log(`\nsha256: ${result.sha256}`);
      console.log(`Nothing was sent. To file the issue, run again with --confirm ${result.sha256.slice(0, 12)}`);
      break;
    case 'wrong-confirm':
      console.error('The --confirm value does not match the sha256 of the current text. Nothing was sent.');
      break;
    case 'existing':
      console.log(`An issue for this signature already exists: ${result.url}`);
      break;
    case 'reported':
      console.log(`Issue created: ${result.url}`);
      break;
    case 'manual':
      console.log('gh is missing or not logged in, or the repository is unknown. Paste this text into a new issue by hand:\n');
      console.log(result.text);
      break;
    case 'failed':
      console.error(`gh issue create failed. Text for manual pasting:\n\n${result.text}`);
      break;
  }
  return result.exitCode;
}
