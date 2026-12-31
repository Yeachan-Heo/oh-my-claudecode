// Types of lib/auto-memory-store.mjs for the TypeScript feature panel and tests. Only the exports they use are declared.

type Env = Record<string, string | undefined>;

/** The project a directory belongs to: the primary checkout of its git repository, or its memory root outside git. */
export function autoMemoryProjectOf(cwd: string): string;

/** The memory root of a directory: its git or workspace root, else the first directory above it with a project marker. */
export function projectMemoryRootOf(cwd: string): string;

/** The store of a project: <omcRoot>/auto-memory/<name>. `project` is a result of autoMemoryProjectOf. */
export function autoMemoryDir(omcRoot: string, project: string): string;

/** The store name a project directory had at `oldPath`: hashed by the path text, since the old path may be gone or a link. */
export function movedProjectName(oldPath: string): string;

/** Gives the consent of a project moved from `oldPath` to `project` (a result of autoMemoryProjectOf): the new name gets consent when the old one had it and the new one has no entry. Returns whether it did; with `dryRun` it writes nothing. */
export function carryConsent(oldPath: string, project: string, options?: { dryRun?: boolean }): boolean;

/** Whether autonomous memory is on for `cwd`: OMC_AUTO_MEMORY decides; otherwise the consent the user gave for the project. */
export function autoMemoryEnabled(env?: Env, cwd?: string): boolean;

/** Takes the lease of a store for its term and returns true; false while another owner holds a lease that is not past its term. */
export function acquireLease(dir: string, owner: string, now?: number): boolean;
