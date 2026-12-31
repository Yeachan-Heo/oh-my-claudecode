/** Types of the shared checkout guard (scripts/lib/shared-checkout-guard.mjs). */

/** One branch change or worktree removal that a git command makes. */
export interface CheckoutChange {
  /** `switch`: a branch change (`git switch`, `git checkout` of a branch, `gh pr checkout`); `remove`: `git worktree remove`. */
  kind: 'switch' | 'remove';
  /** The directory the command runs in. Used for a switch. */
  dir: string;
  /** The branch a switch names; null when it creates or detaches a branch, or names none. Null for a remove. */
  ref: string | null;
  /** The worktree a remove deletes, resolved against dir; null for a switch. */
  path: string | null;
}

/** One other live session or team worker that works in a checkout. */
export interface OtherSession {
  /** The session id, `pid:<pid>` without one, or `<team>/<worker>` for a team worker. */
  id: string;
  /** The text the refusal names it with. */
  label: string;
}

/** The guard is on only with OMC_SHARED_CHECKOUT_GUARD=1. */
export function sharedCheckoutGuardOn(env?: NodeJS.ProcessEnv): boolean;

/** The top of the git checkout that holds dir (a `.git` file or directory counts), by realpath; null outside a repository. */
export function checkoutRoot(dir: string | null | undefined): string | null;

/** Records the checkout root a session runs in. Does nothing with the guard off; never throws. */
export function recordSessionCheckout(options: { sessionId?: string; cwd?: string; env?: NodeJS.ProcessEnv }): void;

/**
 * The other live sessions and team workers in the checkout root. Throws when `claude agents --json` cannot be read.
 */
export function otherSessions(options: {
  root: string;
  sessionId?: string;
  env?: NodeJS.ProcessEnv;
  omcRoot?: string;
  now?: number;
}): OtherSession[];

/**
 * The refusal text for changes that would move the work of another live session, or null to let the command through.
 * Every error, a missing sessionId and a call that runs past its 8 s budget give null. The session list is read at most once per call.
 */
export function sharedCheckoutRefusal(options: {
  changes: CheckoutChange[];
  sessionId?: string;
  directory: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
}): Promise<string | null>;
