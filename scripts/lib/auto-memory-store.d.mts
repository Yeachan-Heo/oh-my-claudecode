// Types of lib/auto-memory-store.mjs for the TypeScript feature panel and tests. Only the exports they use are declared.

type Env = Record<string, string | undefined>;

/** The project a directory belongs to: the primary checkout of its git repository, or its memory root outside git. */
export function autoMemoryProjectOf(cwd: string): string;

/** The memory root of a directory: its git or workspace root, else the first directory above it with a project marker. */
export function projectMemoryRootOf(cwd: string): string;

/** The store of a project: <omcRoot>/auto-memory/<name>. `project` is a result of autoMemoryProjectOf. */
export function autoMemoryDir(omcRoot: string, project: string): string;

/** The store of the project of a directory and the omc root that holds it, or null when its memory location is refused (OMC_MEMORY=1). */
export function storeLocationOf(directory: string, env?: Env): Promise<{ omcRoot: string; dir: string } | null>;

/** Whether autonomous memory is on for `cwd`: OMC_AUTO_MEMORY decides; otherwise the consent the user gave for the project. */
export function autoMemoryEnabled(env?: Env, cwd?: string): boolean;

/** Takes the lease of a store for its term and returns true; false while another owner holds a lease that is not past its term. */
export function acquireLease(dir: string, owner: string, now?: number): boolean;
