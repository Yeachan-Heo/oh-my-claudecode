/**
 * Types of scripts/lib/pr-flow-guard.mjs (the team worker PR flow guard used by scripts/git-guardrails.mjs).
 */

/** The repository facts of one hook call, read by prFlowContext. */
export interface PrFlowContext {
  /** The worker branch, omc-team/<team>/<worker>. */
  ownBranch: string;
  /** The branch checked out in the hook directory, or null when HEAD is detached. */
  current: string | null;
  /** True when push.followTags makes a plain push send tags. */
  followsTags: boolean;
  /** True when push.recurseSubmodules or submodule.recurse makes a plain push recurse into submodules. */
  recurseSubmodules: boolean;
}

/** The PR flow context of one hook call, or null when the flow is off or the process is not a team worker. */
export function prFlowContext(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): PrFlowContext | null;

/** True when a git push with these arguments (the words after push) sends only the worker branch to origin. */
export function pushAllowed(args: string[], ctx: PrFlowContext | null): boolean;

/**
 * The reason a command is refused under the PR flow, or null when every part of it is allowed.
 * checkTime is called for each command read; it throws when the time to read is over.
 */
export function prFlowViolation(command: string, context: PrFlowContext, checkTime?: () => void): string | null;

/** The message shown to the model for a refused command. */
export function prFlowMessage(reason: string): string;
