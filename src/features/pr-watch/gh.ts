/**
 * Reads from GitHub through the `gh` CLI. Every call goes through a GhRunner, so tests replace gh without touching PATH.
 */

import { execFile } from 'node:child_process';
import type { PrCheck, PrFacts } from './transitions.js';

export interface GhResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type GhRunner = (args: string[], options?: { cwd?: string }) => Promise<GhResult>;

export interface PrRef {
  readonly url: string;
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

const GH_TIMEOUT_MS = 60_000;
const VIEW_FIELDS = 'state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefOid';
const PR_URL = /^https:\/\/([A-Za-z0-9.-]+)\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#]\S*)?$/;

/** Runs `gh` with the current environment. A failure to start gh (not on PATH) rejects; an exit code resolves. */
export const runGh: GhRunner = (args, options = {}) => new Promise((resolve, reject) => {
  execFile('gh', args, { cwd: options.cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: GH_TIMEOUT_MS, windowsHide: true }, (error, stdout, stderr) => {
    if (!error) {
      resolve({ code: 0, stdout, stderr });
      return;
    }
    if (typeof error.code !== 'number') {
      reject(error);
      return;
    }
    resolve({ code: error.code, stdout: String(stdout), stderr: String(stderr) });
  });
});

/**
 * `gh pr checks --json` exits 0 even when checks fail (judge by bucket), 8 while checks run, and 1 with
 * "no checks reported" when there are none. Any other exit is an error.
 */
export function parseChecksResult(code: number, stdout: string, stderr: string): PrCheck[] {
  if (code === 0 || code === 8) {
    const rows: unknown = JSON.parse(stdout.trim() || '[]');
    if (!Array.isArray(rows)) throw new Error('gh pr checks did not print a list');
    return rows.map((row: { name: unknown; bucket: unknown }) => ({ name: String(row.name), bucket: String(row.bucket) }));
  }
  if (code === 1 && /no checks reported/i.test(`${stderr}${stdout}`)) return [];
  throw new Error(`gh pr checks exited ${code}: ${stderr.trim() || stdout.trim()}`);
}

/** Owner, repo and number of a pull request URL; undefined for anything else. */
export function parsePrUrl(url: string): PrRef | undefined {
  const trimmed = url.trim();
  const match = PR_URL.exec(trimmed);
  if (!match) return undefined;
  return { url: trimmed, host: match[1].toLowerCase(), owner: match[2], repo: match[3], number: Number(match[4]) };
}

/** A PR URL, or a bare number resolved with `gh pr view <n>` in `cwd`. */
export async function resolvePrRef(ref: string, runner: GhRunner, cwd: string): Promise<PrRef> {
  const direct = parsePrUrl(ref);
  if (direct) return direct;
  if (!/^\d+$/.test(ref)) throw new Error(`not a pull request URL or number: ${ref}`);
  const result = await runner(['pr', 'view', ref, '--json', 'url'], { cwd });
  if (result.code !== 0) throw new Error(`gh pr view ${ref} failed: ${result.stderr.trim()}`);
  const parsed = parsePrUrl(String((JSON.parse(result.stdout) as { url?: unknown }).url ?? ''));
  if (!parsed) throw new Error(`gh pr view ${ref} did not return a pull request URL`);
  return parsed;
}

/** One read of a PR: `gh pr view` fields plus `gh pr checks`. */
export async function fetchPrFacts(url: string, runner: GhRunner, cwd: string): Promise<PrFacts> {
  const view = await runner(['pr', 'view', url, '--json', VIEW_FIELDS], { cwd });
  if (view.code !== 0) throw new Error(`gh pr view failed: ${view.stderr.trim()}`);
  const fields = JSON.parse(view.stdout) as Partial<Record<keyof Omit<PrFacts, 'checks'>, unknown>>;
  const checks = await runner(['pr', 'checks', url, '--json', 'name,bucket'], { cwd });
  return {
    state: String(fields.state ?? ''),
    isDraft: fields.isDraft === true,
    mergeable: String(fields.mergeable ?? ''),
    mergeStateStatus: String(fields.mergeStateStatus ?? ''),
    reviewDecision: String(fields.reviewDecision ?? ''),
    headRefOid: String(fields.headRefOid ?? ''),
    checks: parseChecksResult(checks.code, checks.stdout, checks.stderr),
  };
}
