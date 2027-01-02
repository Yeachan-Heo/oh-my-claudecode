// Types of lib/auto-memory-store.mjs for the TypeScript feature panel and tests. Only the exports they use are declared.

import type { EventsDb } from './observation-store.mjs';

type Env = Record<string, string | undefined>;

/** The project a directory belongs to: the primary checkout of its git repository, or its memory root outside git. */
export function autoMemoryProjectOf(cwd: string): string;

/**
 * The memory root of a directory: the directory itself inside a git repository or a workspace; otherwise the nearest directory from it upward
 * with a project marker, or the directory itself when there is none.
 */
export function projectMemoryRootOf(cwd: string): string;

/** The store of a project: <omcRoot>/auto-memory/<name>. `project` is a result of autoMemoryProjectOf. */
export function autoMemoryDir(omcRoot: string, project: string): string;

/** The store name a project directory had at `oldPath`: hashed by the path text, since the old path may be gone or a link. */
export function movedProjectName(oldPath: string): string;

/** Gives the consent of a project moved from `oldPath` to `project` (a result of autoMemoryProjectOf): the new name gets consent when the old one had it and the new one has no entry. Returns whether it did; with `dryRun` it writes nothing. */
export function carryConsent(oldPath: string, project: string, options?: { dryRun?: boolean }): boolean;

/**
 * The memory location of a directory: `root` is the project root its transcripts and skill drafts belong to, `omcRoot` the omc root that holds
 * the store and `dir` the store. Under OMC_MEMORY=1 `legacyDir` is the store the earlier versions kept under the home state root when it still
 * exists, otherwise null. Null when the memory location is refused (OMC_MEMORY=1).
 */
export function storeLocationOf(
  directory: string,
  env?: Env,
): Promise<{ root: string; omcRoot: string; dir: string; legacyDir: string | null } | null>;

/** Whether autonomous memory is on for `cwd`: OMC_AUTO_MEMORY decides; otherwise the consent the user gave for the project. */
export function autoMemoryEnabled(env?: Env, cwd?: string): boolean;

/**
 * Takes the lease of a store for its term and returns true. Returns false while another owner holds a lease that is not past its term, and while
 * another caller holds the lock of the lease file.
 */
export function acquireLease(dir: string, owner: string, now?: number): boolean;

/**
 * Stores the extracts of the store (raw/<session>.md) in the events database, one row per session. A session that was ever off-record is skipped.
 * The raw files stay. Returns the number of rows written or changed.
 */
export function importExtracts(db: EventsDb, dir: string, env?: Env): number;
