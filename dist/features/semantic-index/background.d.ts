/**
 * The build that SessionStart runs in a detached child (scripts/session-start.mjs, flag --semantic-index-build). It does
 * nothing unless OMC_SEMANTIC_INDEX is 1 and OMC_DISABLE_TOOLS does not name the semantic group. One build per project
 * runs at a time (the lock is in build-lock.ts): a build that finds the lock held by a live process returns null, and
 * `omc index status` shows the build as running. A failed build is recorded next to the index, so the next session and
 * `omc index status` can say why the index is empty or stale.
 */
import { type BuildResult } from './indexer.js';
/**
 * Why an automatic build refuses this root, or null. The home directory and the filesystem root hold far more than one
 * project, so they are compared by their real paths and never indexed on their own.
 */
export declare function automaticBuildRefusal(root: string, home?: string): string | null;
export declare function runBackgroundBuild(directory: string, env?: NodeJS.ProcessEnv): Promise<BuildResult | null>;
