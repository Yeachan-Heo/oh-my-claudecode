// src/team/pane-input-lock.ts

/**
 * Serializes OMC writes into one tmux pane across processes, and keeps the per-pane record
 * of text OMC typed into the input field. Files live in the global OMC state root, not in a team
 * directory, because two teams can share one leader pane.
 */

import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import { withProcessIdentityFileLock } from './process-identity-lock.js';
import type { TmuxServerIdentity } from './types.js';

export const PANE_INPUT_BUSY = Symbol('pane-input-busy');

/** Runs `fn` while no other OMC process types into this pane. Returns PANE_INPUT_BUSY when the wait ends first. */
export async function withPaneInputLock<T>(
  socketPath: string,
  paneId: string,
  waitMs: number,
  fn: () => Promise<T>,
): Promise<T | typeof PANE_INPUT_BUSY> {
  let started = false;
  const run = async (): Promise<T> => {
    started = true;
    return fn();
  };
  try {
    return await withProcessIdentityFileLock(paneInputFile(socketPath, paneId, '.lock'), run, waitMs);
  } catch (error) {
    // An error from `fn` itself is the caller's; running `fn` again would type the text twice.
    if (started) throw error;
    if (error instanceof Error && error.message === 'process_identity_lock_timeout') return PANE_INPUT_BUSY;
    // Any other failure before `fn` starts: run it without the lock, as before this lock existed.
    return fn();
  }
}

export interface PaneInputRecord {
  schema_version: 1;
  server_pid: number;
  /** SHA-256 of the text OMC typed and has not seen leave the field, whitespace removed. */
  typed_sha256?: string;
  /** Used by the draft guard. The draft text itself is never stored. */
  wait?: {
    reason: 'leader_draft_pending' | 'pane_in_copy_mode';
    draft_sha256?: string;
    since: string;
    alerted_at?: string;
    /** Set before the stash key is sent, so one draft gets that key at most once. */
    stash_tried_at?: string;
  };
}

/** The record for this pane, or null when there is none, it is unreadable, or it belongs to another tmux server. */
export function readPaneInputRecord(identity: TmuxServerIdentity, paneId: string): PaneInputRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(paneInputFile(identity.socket_path, paneId, '.json'), 'utf8'));
  } catch {
    return null;
  }
  if (!isPaneInputRecord(parsed) || parsed.server_pid !== identity.server_pid) return null;
  return parsed;
}

/**
 * Writes the record atomically (temporary file, then rename). A record with neither `typed_sha256` nor `wait`
 * is removed instead. A failed write is swallowed: the record only shapes the next send and must not stop it.
 */
export function writePaneInputRecord(identity: TmuxServerIdentity, paneId: string, record: PaneInputRecord): void {
  try {
    const file = paneInputFile(identity.socket_path, paneId, '.json');
    if (record.typed_sha256 === undefined && record.wait === undefined) {
      rmSync(file, { force: true });
      return;
    }
    atomicWriteJsonSync(file, record);
  } catch {
    // Best effort by design: see the function comment.
  }
}

function paneInputFile(socketPath: string, paneId: string, suffix: '.lock' | '.json'): string {
  const key = createHash('sha256').update(`${socketPath}\0${paneId}`).digest('hex');
  return getGlobalOmcStatePath('pane-input', `${key}${suffix}`);
}

function isWait(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'object' || value === null) return false;
  const wait = value as PaneInputRecord['wait'];
  return typeof wait?.reason === 'string' && typeof wait.since === 'string';
}

function isPaneInputRecord(value: unknown): value is PaneInputRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Partial<PaneInputRecord>;
  return record.schema_version === 1
    && Number.isSafeInteger(record.server_pid)
    && (record.typed_sha256 === undefined || typeof record.typed_sha256 === 'string')
    && isWait(record.wait);
}
