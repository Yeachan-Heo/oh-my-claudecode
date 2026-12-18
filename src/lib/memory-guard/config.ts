/**
 * Switches of the memory write guard. Both are read at the moment of a write.
 */

export const CONFLICT_POLICIES = ['manual_review', 'newest_wins', 'append_only', 'auto_reinforce'] as const;

export type ConflictPolicy = (typeof CONFLICT_POLICIES)[number];

/** True when the write guard is on: OMC_MEMORY_GUARD=1. */
export function memoryGuardEnabled(): boolean {
  return process.env.OMC_MEMORY_GUARD === '1';
}

/**
 * The policy for a conflicting write: OMC_MEMORY_CONFLICT_POLICY, default manual_review.
 * manual_review flags both sides for the queue; newest_wins makes the new write replace the
 * older side; append_only and auto_reinforce keep both without flags. auto_reinforce needs a
 * model judge, which this build does not have, so it keeps both without flags as well.
 * An unknown value is an error, so a typo never silently changes the policy.
 */
export function conflictPolicy(): ConflictPolicy {
  const raw = process.env.OMC_MEMORY_CONFLICT_POLICY?.trim();
  if (raw === undefined || raw === '') return 'manual_review';
  if ((CONFLICT_POLICIES as readonly string[]).includes(raw)) return raw as ConflictPolicy;
  throw new Error(`OMC_MEMORY_CONFLICT_POLICY must be one of ${CONFLICT_POLICIES.join(', ')}; got "${raw}"`);
}
