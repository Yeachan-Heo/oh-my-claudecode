export type TaskTool = 'builtin' | 'beads' | 'beads-rust';
export interface BeadsContextConfig {
    taskTool: TaskTool;
    injectInstructions: boolean;
    useMcp: boolean;
}
/** Outcome of `bd prime --hook-json`: its additionalContext, or the reason there is none. */
export type BeadsPrimeResult = {
    ok: true;
    context: string;
} | {
    ok: false;
    reason: string;
};
