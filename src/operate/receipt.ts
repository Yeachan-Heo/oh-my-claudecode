/**
 * The receipt written before a pane is restarted. A restart replaces the pane's process, so the loop first records
 * what the session was: its id, its transcript (size and the hash of the last 64 KiB) and the git state. The
 * receipt is read back before the restart; if it cannot be written or does not read back, nothing is restarted.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OperateState } from './state.js';

const TAIL_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 3000;

export interface RestartReceipt {
  operateId: string;
  paneId: string;
  sessionId: string;
  transcriptPath: string | null;
  transcriptSize: number | null;
  transcriptTailSha256: string | null;
  gitHead: string | null;
  /** Tracked files with uncommitted changes; null when git did not answer. */
  gitChangedFiles: number | null;
  at: string;
}

export function restartReceiptsDir(omcRoot: string): string {
  return join(omcRoot, 'state', 'operate', 'receipts');
}

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS, windowsHide: true });
  } catch {
    return null;
  }
}

function transcriptFingerprint(path: string): { size: number; sha256: string } | null {
  try {
    const size = statSync(path).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, 'r');
    try {
      readSync(fd, buffer, 0, length, size - length);
    } finally {
      closeSync(fd);
    }
    return { size, sha256: createHash('sha256').update(buffer).digest('hex') };
  } catch {
    return null;
  }
}

export function buildRestartReceipt(state: OperateState, cwd: string, at: Date = new Date()): RestartReceipt {
  const transcript = state.transcriptPath ? transcriptFingerprint(state.transcriptPath) : null;
  const head = git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'])?.trim() || null;
  const changed = git(cwd, ['status', '--porcelain', '--untracked-files=no']);
  return {
    operateId: state.id,
    paneId: state.paneId,
    sessionId: state.sessionId,
    transcriptPath: state.transcriptPath,
    transcriptSize: transcript?.size ?? null,
    transcriptTailSha256: transcript?.sha256 ?? null,
    gitHead: head,
    gitChangedFiles: changed === null ? null : changed.split('\n').filter((line) => line.trim() !== '').length,
    at: at.toISOString(),
  };
}

export function readRestartReceipt(path: string): RestartReceipt | null {
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as RestartReceipt;
  } catch {
    return null;
  }
}

export type ReceiptResult = { ok: true; path: string } | { ok: false; reason: string };

/** Writes the receipt and reads it back. Only a receipt that reads back as written counts as written. */
export function writeRestartReceipt(omcRoot: string, receipt: RestartReceipt): ReceiptResult {
  const dir = restartReceiptsDir(omcRoot);
  const path = join(dir, `${receipt.operateId}-${receipt.at.replace(/[:.]/g, '-')}.json`);
  try {
    mkdirSync(dir, { recursive: true });
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    return { ok: false, reason: `the restart receipt could not be written: ${error instanceof Error ? error.message : String(error)}` };
  }
  const readBack = readRestartReceipt(path);
  if (JSON.stringify(readBack) !== JSON.stringify(receipt)) {
    return { ok: false, reason: 'the restart receipt does not read back as written' };
  }
  return { ok: true, path };
}
