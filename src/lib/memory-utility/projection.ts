/**
 * The projection file .omc/memory/utility/projection.json: the reducer's output, rebuilt after every recorded
 * observation. A projection built by another reducer (another identity) is rejected, so nothing reads stale numbers.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { atomicWriteJsonSync } from '../atomic-write.js';
import { withFileLockSync } from '../file-lock.js';
import { observationsPath, readObservations, utilityDir } from './observations.js';
import { PROJECTION_SCHEMA } from './types.js';
import { rankFactor, reduceObservations, reducerIdentity, type UtilityProjection } from './reducer.js';

export function projectionPath(root: string): string {
  return join(utilityDir(root), 'projection.json');
}

/**
 * Reduce every stored observation and write the projection. The read and the write run under one lock, so a rebuild
 * that read the rows before another rebuild's write cannot overwrite that write with the older rows.
 */
export function rebuildProjection(root: string): UtilityProjection {
  return withFileLockSync(`${projectionPath(root)}.lock`, () => {
    const projection = reduceObservations(readObservations(root));
    atomicWriteJsonSync(projectionPath(root), projection);
    return projection;
  }, { timeoutMs: 2000 });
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

/**
 * The effect of each item subject, by memory id. Set subjects are reported, never applied to an item. A projection that
 * another reducer wrote is rebuilt from the stored observations, so the effects do not stay empty until the next row.
 */
export function utilityEffects(root: string): Map<string, UtilityEffect> {
  const effects = new Map<string, UtilityEffect>();
  let projection = loadProjection(root);
  if (projection === null && existsSync(observationsPath(root))) {
    try {
      projection = rebuildProjection(root);
    } catch {
      projection = null; // A lock that is not free in time leaves the effects empty for this call, as before.
    }
  }
  for (const subject of projection?.subjects ?? []) {
    if (subject.kind !== 'item') continue;
    effects.set(subject.memory_ids[0], {
      factor: rankFactor(subject.utility, subject.confidence),
      attenuated: subject.attenuated,
    });
  }
  return effects;
}
