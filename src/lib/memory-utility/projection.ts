/**
 * The projection file .omc/memory/utility/projection.json: the reducer's output, rebuilt after every recorded
 * observation. A projection built by another reducer (another identity) is rejected, so nothing reads stale numbers.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { atomicWriteJsonSync } from '../atomic-write.js';
import { readObservations, utilityDir } from './observations.js';
import { PROJECTION_SCHEMA } from './types.js';
import { rankFactor, reduceObservations, reducerIdentity, type UtilityProjection } from './reducer.js';

export function projectionPath(root: string): string {
  return join(utilityDir(root), 'projection.json');
}

/** Reduce every stored observation and write the projection. */
export function rebuildProjection(root: string): UtilityProjection {
  const projection = reduceObservations(readObservations(root));
  atomicWriteJsonSync(projectionPath(root), projection);
  return projection;
}

/** The stored projection, or null when it is missing, unreadable or built by another reducer. */
export function loadProjection(root: string): UtilityProjection | null {
  if (!existsSync(projectionPath(root))) return null;
  try {
    const parsed = JSON.parse(readFileSync(projectionPath(root), 'utf-8')) as UtilityProjection;
    if (parsed.schema !== PROJECTION_SCHEMA || parsed.reducer_identity !== reducerIdentity()) return null;
    if (!Array.isArray(parsed.subjects)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface UtilityEffect {
  /** Multiplier of the item's rank score in wiki_query. */
  factor: number;
  /** Kept out of automatic recall; the page itself is not changed. */
  attenuated: boolean;
}

/** The effect of each item subject, by memory id. Set subjects are reported, never applied to an item. */
export function utilityEffects(root: string): Map<string, UtilityEffect> {
  const effects = new Map<string, UtilityEffect>();
  for (const subject of loadProjection(root)?.subjects ?? []) {
    if (subject.kind !== 'item') continue;
    effects.set(subject.memory_ids[0], {
      factor: rankFactor(subject.utility, subject.confidence),
      attenuated: subject.attenuated,
    });
  }
  return effects;
}
