// Types of lib/auto-checkpoint-switch.mjs for the TypeScript feature panel. Only the exports they use are declared.

/** Whether automatic checkpoints are on for `cwd`: OMC_AUTO_CHECKPOINT=0 turns them off, and a safe git repository turns them on. */
export function autoCheckpointsOn(cwd: string, env?: Record<string, string | undefined>): boolean;

/** The root of the git repository `cwd` lies in (a `.git` entry in it or an ancestor), or null outside git. */
export function gitRoot(cwd: string): string | null;
