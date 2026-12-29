/**
 * `omc stack status [--branch B] [--prompt]`: classify a dependent layer of a PR stack.
 * Read-only: it never pushes, rebases, retargets, or changes the current branch.
 * Gated by OMC_TEAM_STACK_BASE=1 (default off).
 */
export declare function stackCommand(args: string[]): Promise<void>;
