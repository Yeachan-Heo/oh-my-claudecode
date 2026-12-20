/** Types of tdd-guard.mjs (the TypeScript sources import the init writer). */

/** One file of `omc tdd-guard init`: its path, and whether this run created it (false when it was kept). */
export interface TddGuardDefaultFile {
  path: string;
  created: boolean;
}

/**
 * Writes the default rules.json and instructions.md under <omcRoot>/tdd-guard, where omcRoot is the resolved state root of the project
 * (resolveOmcStateRoot in scripts/lib/state-root.mjs, getOmcRoot in src/lib/worktree-paths.ts). A file that exists is kept as it is.
 */
export function writeTddGuardDefaults(omcRoot: string): TddGuardDefaultFile[];
