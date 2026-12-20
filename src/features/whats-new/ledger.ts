/**
 * Decision ledger for `omc whats-new`: `<global OMC state root>/features-ledger.json`.
 *
 * `answered` holds the user's answer per switch id. `seenVersion` is the release at which the
 * user last recorded a decision; an entry whose `since` is newer than it is marked as new.
 * A missing ledger reads as no answers at version 0.0.0. A malformed ledger is an error,
 * never silently treated as empty, so a corrupt file cannot re-ask or drop decisions unnoticed.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getGlobalOmcStateRoot } from '../../utils/paths.js';

export type WhatsNewAnswer = 'on' | 'off' | 'later';

export interface WhatsNewLedger {
  seenVersion: string;
  answered: Record<string, WhatsNewAnswer>;
}

const ANSWERS: readonly string[] = ['on', 'off', 'later'];

export function ledgerPath(): string {
  return join(getGlobalOmcStateRoot(), 'features-ledger.json');
}

export function readLedger(path: string): WhatsNewLedger {
  if (!existsSync(path)) return { seenVersion: '0.0.0', answered: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`whats-new ledger is not valid JSON: ${path}`);
  }
  if (!isLedger(parsed)) throw new Error(`whats-new ledger has an unexpected shape: ${path}`);
  return parsed;
}

export function writeLedger(path: string, ledger: WhatsNewLedger): void {
  atomicWriteFileSync(path, `${JSON.stringify(ledger, null, 2)}\n`);
}

function isLedger(value: unknown): value is WhatsNewLedger {
  if (typeof value !== 'object' || value === null) return false;
  const { seenVersion, answered } = value as Record<string, unknown>;
  if (typeof seenVersion !== 'string') return false;
  if (typeof answered !== 'object' || answered === null || Array.isArray(answered)) return false;
  return Object.values(answered).every((answer) => typeof answer === 'string' && ANSWERS.includes(answer));
}
