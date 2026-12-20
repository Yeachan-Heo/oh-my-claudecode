/**
 * Lifecycle of a dependent layer in a PR stack. Pure functions: the caller gathers the evidence
 * (GitHub PR state, git merge-base) and this module only classifies it.
 *
 * Only a layer still in progress (child PR OPEN) can ask for an action. Every other case reports
 * `unknown` or a non-actionable state, so a closed or missing layer never produces a sync prompt.
 */

export type StackLifecycleState =
  | 'upstream-merged-retarget'
  | 'upstream-updated-stale'
  | 'upstream-blocked'
  | 'up-to-date'
  | 'unknown';

export interface StackChildLayer {
  state: string;
  headRefName: string;
  baseRefName?: string;
  headRefOid: string;
}

export interface StackParentLayer {
  state: string;
  headRefName: string;
  /** The branch the parent PR targets. A merged parent's changes are on it. */
  baseRefName: string;
  headRefOid: string;
}

export interface StackLayerEvidence {
  child: StackChildLayer;
  /** Parent PR found by the child's base branch; null when there is no such PR. */
  parent: StackParentLayer | null;
  /** Commit the child was built on, from git merge-base of the two heads; null when unavailable. */
  mergeBaseOid: string | null;
  blockers: string[];
}

export interface StackLifecycle {
  state: StackLifecycleState;
  actionable: boolean;
  blockers: string[];
}

const FULL_SHA = /^[0-9a-f]{40}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const TEXT_LIMIT = 200;

/** Strip control characters and cap the length. Used for every ref and title shown or embedded. */
export function sanitizeStackText(value: string): string {
  return value.replace(CONTROL_CHARS, '').slice(0, TEXT_LIMIT);
}

function actionable(state: StackLifecycleState, blockers: string[]): StackLifecycle {
  return { state, actionable: true, blockers: [...blockers] };
}

export function deriveStackLifecycle(evidence: StackLayerEvidence): StackLifecycle {
  const { child, parent, mergeBaseOid, blockers } = evidence;
  if (child.state !== 'OPEN' || parent === null || (parent.state !== 'OPEN' && parent.state !== 'MERGED')) {
    return { state: 'unknown', actionable: false, blockers: [...blockers] };
  }
  if (!FULL_SHA.test(child.headRefOid) || !FULL_SHA.test(parent.headRefOid)
    || mergeBaseOid === null || !FULL_SHA.test(mergeBaseOid)) {
    return { state: 'unknown', actionable: false, blockers: [...blockers] };
  }
  if (parent.state === 'MERGED' && child.baseRefName === parent.headRefName) {
    return actionable('upstream-merged-retarget', blockers);
  }
  if (parent.headRefOid !== mergeBaseOid) {
    return actionable('upstream-updated-stale', blockers);
  }
  if (blockers.length > 0) {
    return { state: 'upstream-blocked', actionable: false, blockers: [...blockers] };
  }
  return { state: 'up-to-date', actionable: false, blockers: [] };
}

export interface StackSyncPromptInput {
  headRefName: string;
  baseRefName: string;
  parentHeadRefName: string;
  title: string;
  state: StackLifecycleState;
}

/**
 * Structured sync prompt for a dependent layer. Gives no authority to force-push, merge, or message anyone:
 * the human approves it before a layer receives it.
 */
export function buildStackSyncPrompt(input: StackSyncPromptInput): string {
  const head = sanitizeStackText(input.headRefName);
  const parent = sanitizeStackText(input.parentHeadRefName);
  const base = sanitizeStackText(input.baseRefName);
  return [
    `Sync layer ${head} (state: ${input.state}) onto ${parent}.`,
    `Layer title: ${sanitizeStackText(input.title)}`,
    `1. Run git status in the layer worktree. Stop if it has uncommitted changes.`,
    `2. Run git fetch origin.`,
    `3. Rebase ${head} onto origin/${parent} and retarget its PR from ${base} to ${parent}.`,
    `4. Run the project tests and record the results.`,
    `5. Report the new head SHA. Do not force-push without explicit approval.`,
  ].join('\n');
}
