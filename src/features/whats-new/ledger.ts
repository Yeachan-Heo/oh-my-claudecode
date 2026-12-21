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
import { z } from 'zod';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getGlobalOmcStateRoot } from '../../utils/paths.js';
import type { WhatsNewLedger } from './types.js';

const WhatsNewAnswerSchema = z.enum(['on', 'off', 'later']);

const WhatsNewLedgerSchema = z.object({
  seenVersion: z.string(),
  answered: z.record(z.string(), WhatsNewAnswerSchema),
});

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
  const result = WhatsNewLedgerSchema.safeParse(parsed);
  if (!result.success) throw new Error(`whats-new ledger has an unexpected shape: ${path}`);
  return result.data;
}

export function writeLedger(path: string, ledger: WhatsNewLedger): void {
  atomicWriteFileSync(path, `${JSON.stringify(ledger, null, 2)}\n`);
}
