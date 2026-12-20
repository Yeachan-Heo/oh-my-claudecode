/**
 * The observation store: one JSON line per observation in .omc/memory/utility/observations.jsonl. Rows carry memory
 * ids, labels and evidence tiers only; no memory text, prompt or tool output is stored.
 */

import { createHash } from 'crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { getOmcRoot } from '../worktree-paths.js';
import {
  OBSERVATION_SCHEMA,
  UTILITY_EVIDENCE,
  UTILITY_LABELS,
  type UtilityObservation,
} from './types.js';

/** OMC_MEMORY_UTILITY=1 turns the observation hooks, the owner feedback and the ranking effect on. Default off. */
export function utilityEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_MEMORY_UTILITY === '1';
}

export function utilityDir(root: string): string {
  return join(getOmcRoot(root), 'memory', 'utility');
}

export function observationsPath(root: string): string {
  return join(utilityDir(root), 'observations.jsonl');
}

/** sha256 of the JSON of the parts: the same parts give the same id. */
export function observationId(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** A row the store and the reducer accept. The id count must fit the scope: one for item, at least one for set, none for none. */
export function isUtilityObservation(value: unknown): value is UtilityObservation {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  if (row.schema !== OBSERVATION_SCHEMA) return false;
  if (typeof row.observation_id !== 'string' || row.observation_id === '') return false;
  if (typeof row.created_at !== 'string') return false;
  if (!(UTILITY_LABELS as readonly unknown[]).includes(row.label)) return false;
  if (!(UTILITY_EVIDENCE as readonly unknown[]).includes(row.evidence)) return false;
  const memoryIds: unknown = row.memory_ids;
  if (!Array.isArray(memoryIds)) return false;
  const ids: unknown[] = memoryIds;
  if (!ids.every(id => typeof id === 'string' && id !== '')) return false;
  if (row.scope === 'item') return ids.length === 1;
  if (row.scope === 'set') return ids.length > 0;
  if (row.scope === 'none') return ids.length === 0;
  return false;
}

export function appendObservation(root: string, observation: UtilityObservation): void {
  mkdirSync(utilityDir(root), { recursive: true });
  appendFileSync(observationsPath(root), `${JSON.stringify(observation)}\n`, { mode: 0o600 });
}

/** Every valid row in file order. A damaged or foreign line is skipped, not an error. */
export function readObservations(root: string): UtilityObservation[] {
  const path = observationsPath(root);
  if (!existsSync(path)) return [];
  const rows: UtilityObservation[] = [];
  for (const line of readFileSync(path, 'utf-8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isUtilityObservation(parsed)) rows.push(parsed);
    } catch {
      // A line that is not JSON is skipped.
    }
  }
  return rows;
}
