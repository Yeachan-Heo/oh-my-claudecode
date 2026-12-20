/**
 * Effect journal: one record per protected effect key, written under a lock before the provider is called.
 *
 * A record holds hashes and the provider's receipt only. Argument payloads are never written. Once a record is terminal
 * (accepted, rejected or no_change) it is not changed again, so a replay returns the stored decision.
 *
 * Contract source: docs/architecture/rfcs/provider-effect-acceptance-v0.md in the loopx project (Apache-2.0). The
 * journal keeps the provider's decision as its own fact and never decides for the provider.
 */

import { createHash } from 'crypto';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { dirname, join } from 'path';
import { atomicWriteJsonSync, ensureDirSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';

export type EffectState = 'intent' | 'dispatched' | 'accepted' | 'rejected' | 'no_change' | 'outcome_unknown';
export type EffectDecision = 'accepted' | 'rejected' | 'no_change';

export interface EffectReceipt {
  decision: EffectDecision;
  receipt_id: string | null;
  projection: Record<string, unknown> | null;
  source: 'provider' | 'owner';
}

export interface EffectRecord {
  scope: string;
  key: string;
  binding_sha256: string;
  state: EffectState;
  receipt?: EffectReceipt;
  updated_at: string;
}

export interface BeginResult {
  status: 'created' | 'existing' | 'binding_conflict';
  record: EffectRecord;
}

export interface TransitionResult {
  status: 'updated' | 'unchanged' | 'binding_conflict';
  changed: boolean;
  record: EffectRecord;
}

const LOCK_TIMEOUT_MS = 10_000;

// Which states a record may move to. A terminal state has no entry: once reached, the record is never changed.
const TRANSITIONS: Record<EffectState, readonly EffectState[]> = {
  intent: ['dispatched'],
  dispatched: ['accepted', 'rejected', 'no_change', 'outcome_unknown'],
  outcome_unknown: ['accepted', 'rejected', 'no_change'],
  accepted: [],
  rejected: [],
  no_change: [],
};

const SCOPE_PATTERN = /^[A-Za-z0-9._-]+$/;

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function isTerminalState(state: EffectState): boolean {
  return state === 'accepted' || state === 'rejected' || state === 'no_change';
}

/**
 * Hash of a record key. A lone UTF-16 surrogate is refused: UTF-8 text cannot carry it, so Buffer.from replaces it with
 * U+FFFD and two distinct keys would hash to one record path, aliasing one effect to another.
 */
function effectKeyHash(key: string): string {
  if (hasLoneSurrogate(key)) throw new Error('invalid effect key: unpaired UTF-16 surrogate');
  return sha256Hex(key);
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xdc00 && code <= 0xdfff) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    }
  }
  return false;
}

/** Path of the record of one key in one scope: state/effects/<scope>/<sha256(key)>.json. */
export function effectRecordPath(stateDir: string, scope: string, key: string): string {
  if (!SCOPE_PATTERN.test(scope) || scope === '.' || scope === '..') {
    throw new Error(`invalid effect scope: ${JSON.stringify(scope)}`);
  }
  return join(stateDir, 'effects', scope, `${effectKeyHash(key)}.json`);
}

export function readEffectRecord(stateDir: string, scope: string, key: string): EffectRecord | undefined {
  return readRecordAt(effectRecordPath(stateDir, scope, key));
}

/** Every record of one key, across scopes. Used by the owner command, which gets the key without the scope. */
export function findEffectRecordsByKey(stateDir: string, key: string): EffectRecord[] {
  const root = join(stateDir, 'effects');
  if (!existsSync(root)) return [];
  const fileName = `${effectKeyHash(key)}.json`;
  const records: EffectRecord[] = [];
  for (const scope of readdirSync(root)) {
    const record = readRecordAt(join(root, scope, fileName));
    if (record) records.push(record);
  }
  return records;
}

/**
 * Create the intent record for a key, or return the record that already holds it. The same key with another binding
 * is reported as binding_conflict and nothing is written.
 */
export function beginEffect(input: { stateDir: string; scope: string; key: string; bindingSha256: string }): BeginResult {
  const path = effectRecordPath(input.stateDir, input.scope, input.key);
  return withRecordLock<BeginResult>(path, () => {
    const existing = readRecordAt(path);
    if (existing) {
      return {
        status: existing.binding_sha256 === input.bindingSha256 ? 'existing' : 'binding_conflict',
        record: existing,
      };
    }
    const record: EffectRecord = {
      scope: input.scope,
      key: input.key,
      binding_sha256: input.bindingSha256,
      state: 'intent',
      updated_at: new Date().toISOString(),
    };
    atomicWriteJsonSync(path, record);
    return { status: 'created', record };
  });
}

/**
 * Move a record to a new state under the lock. A terminal record is never changed. When bindingSha256 is given, a record
 * with another binding is left alone and reported as binding_conflict. The owner command omits the binding.
 * A move follows TRANSITIONS; `intent` is set only by beginEffect. A terminal state needs a receipt whose decision is that
 * state, and a non-terminal state takes no receipt.
 */
export function transitionEffect(input: {
  stateDir: string;
  scope: string;
  key: string;
  bindingSha256?: string;
  to: EffectState;
  receipt?: EffectReceipt;
}): TransitionResult {
  const path = effectRecordPath(input.stateDir, input.scope, input.key);
  return withRecordLock<TransitionResult>(path, () => {
    const record = readRecordAt(path);
    if (!record) throw new Error(`effect record not found for scope ${input.scope}`);
    if (input.bindingSha256 !== undefined && record.binding_sha256 !== input.bindingSha256) {
      return { status: 'binding_conflict', changed: false, record };
    }
    if (isTerminalState(record.state)) return { status: 'unchanged', changed: false, record };
    const terminal = isTerminalState(input.to);
    if (terminal && input.receipt?.decision !== input.to) {
      throw new Error(`terminal state ${input.to} needs a receipt with decision ${input.to}`);
    }
    if (!terminal && input.receipt) throw new Error(`state ${input.to} takes no receipt`);
    if (!TRANSITIONS[record.state].includes(input.to)) {
      throw new Error(`no transition from ${record.state} to ${input.to}`);
    }
    const next: EffectRecord = {
      ...record,
      state: input.to,
      updated_at: new Date().toISOString(),
      ...(input.receipt ? { receipt: input.receipt } : {}),
    };
    atomicWriteJsonSync(path, next);
    return { status: 'updated', changed: true, record: next };
  });
}

function readRecordAt(path: string): EffectRecord | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, 'utf8')) as EffectRecord;
}

function withRecordLock<T>(path: string, fn: () => T): T {
  ensureDirSync(dirname(path));
  return withFileLockSync(lockPathFor(path), fn, { timeoutMs: LOCK_TIMEOUT_MS });
}
