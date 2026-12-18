/** Types of jev-compaction-state.mjs (the TypeScript sources import it). Only the exports the TypeScript sources use are declared. */

/** The workflow modes of a PreCompact checkpoint, as saveModeSummary returns them. */
export interface CheckpointModes {
  ultragoal?: { cycle: number; story: string; artifact: string };
  ralplan?: { phase: string };
  [mode: string]: unknown;
}

/**
 * Append one registry event per workflow mode of a PreCompact checkpoint (ultragoal: story and artifact; ralplan: phase), when
 * the compaction point is on (OMC_JEV names `compaction`). Fail-open: it never throws.
 */
export function recordModeCheckpoint(sessionId: string | undefined, activeModes: CheckpointModes, env?: NodeJS.ProcessEnv): void;
