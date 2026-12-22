/**
 * `omc stack status [--branch B] [--prompt]`: classify a dependent layer of a PR stack.
 * Read-only: it never pushes, rebases, retargets, or changes the current branch.
 * Gated by OMC_TEAM_STACK_BASE=1 (default off).
 */

import { execFileSync } from 'node:child_process';
import {
  buildStackSyncPrompt,
  deriveStackLifecycle,
  sanitizeStackText,
} from '../../features/stack-sync/derive.js';
import type { StackLayerEvidence, StackParentLayer } from '../../features/stack-sync/derive.js';
import { isStackBaseEnabled } from '../../team/git-worktree.js';

const PR_FIELDS = 'number,title,state,baseRefName,headRefName,headRefOid,statusCheckRollup,reviewDecision,mergeable';

const STACK_HELP = `Usage: omc stack status [--branch B] [--prompt]

Classify a dependent layer of a PR stack against its parent PR. Read-only.
Requires OMC_TEAM_STACK_BASE=1 and the gh CLI.
A parent branch deleted after its PR merged retargets the layer to the default
branch; the parent is then not found and the state is unknown.

Options:
  --branch B   Layer branch (default: current branch)
  --prompt     Print the sync prompt when the layer is actionable`;

interface PrCheck {
  __typename?: string;
  name?: string;
  context?: string;
  workflowName?: string;
  startedAt?: string;
  conclusion?: string;
  state?: string;
}

interface PrView {
  title: string;
  state: string;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  statusCheckRollup?: PrCheck[];
  reviewDecision?: string;
  mergeable?: string;
}

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf-8', stdio: 'pipe', windowsHide: true }).trim();
}

function viewPr(ref: string): PrView {
  if (ref.startsWith('-')) throw new Error('stack: branch must not start with "-"');
  const raw = execFileSync('gh', ['pr', 'view', ref, '--json', PR_FIELDS], { encoding: 'utf-8', stdio: 'pipe', windowsHide: true });
  return JSON.parse(raw) as PrView;
}

function tryViewPr(ref: string): PrView | null {
  try {
    return viewPr(ref);
  } catch {
    return null;
  }
}

function mergeBaseOf(a: string, b: string): string | null {
  try {
    return git(['merge-base', a, b]);
  } catch {
    return null;
  }
}

// CheckRun conclusions that end a run without success. A legacy StatusContext carries a `state` instead.
const FAILED_CHECK_CONCLUSIONS = new Set(['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE']);
const FAILED_STATUS_STATES = new Set(['FAILURE', 'ERROR']);

function startedAtOf(check: PrCheck): number {
  const time = Date.parse(check.startedAt ?? '');
  return Number.isNaN(time) ? 0 : time;
}

/** The key a check is compared by: its type, workflow and name (the context of a legacy status). */
function checkKey(check: PrCheck): string {
  return JSON.stringify([check.__typename ?? '', check.workflowName ?? '', check.name ?? check.context ?? '']);
}

/**
 * Drops an older cancelled run when a newer run of the same check exists: a cancel-in-progress or a rerun leaves the
 * cancelled run in the rollup next to the one that replaced it. Every other older run still counts, so an older failure
 * is not hidden by a later success. A tie keeps the later entry.
 */
function latestChecks(rollup: PrCheck[]): PrCheck[] {
  const newest = new Map<string, PrCheck>();
  for (const check of rollup) {
    const key = checkKey(check);
    const previous = newest.get(key);
    if (previous === undefined || startedAtOf(check) >= startedAtOf(previous)) newest.set(key, check);
  }
  return rollup.filter((check) => newest.get(checkKey(check)) === check || check.conclusion !== 'CANCELLED');
}

function blockersOf(child: PrView): string[] {
  const blockers: string[] = [];
  for (const check of latestChecks(child.statusCheckRollup ?? [])) {
    const failedStatus = check.state !== undefined && FAILED_STATUS_STATES.has(check.state);
    const failedRun = check.conclusion !== undefined && FAILED_CHECK_CONCLUSIONS.has(check.conclusion);
    if (failedStatus || failedRun) blockers.push('checks:FAILURE');
  }
  if (child.reviewDecision === 'CHANGES_REQUESTED') blockers.push('review:CHANGES_REQUESTED');
  if (child.mergeable === 'CONFLICTING') blockers.push('merge:CONFLICTING');
  return [...new Set(blockers)];
}

function collectEvidence(branch: string): { evidence: StackLayerEvidence; child: PrView } {
  const child = viewPr(branch);
  const parentView = child.baseRefName ? tryViewPr(child.baseRefName) : null;
  const parent: StackParentLayer | null = parentView
    ? {
      state: parentView.state,
      headRefName: parentView.headRefName,
      baseRefName: parentView.baseRefName,
      headRefOid: parentView.headRefOid,
    }
    : null;
  const mergeBaseOid = parent ? mergeBaseOf(child.headRefOid, parent.headRefOid) : null;
  return {
    child,
    evidence: {
      child: {
        state: child.state,
        headRefName: child.headRefName,
        baseRefName: child.baseRefName,
        headRefOid: child.headRefOid,
      },
      parent,
      mergeBaseOid,
      blockers: blockersOf(child),
    },
  };
}

function optionValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`stack: ${name} needs a value`);
  return value;
}

export async function stackCommand(args: string[]): Promise<void> {
  if (args.length === 0 || args[0] === '--help' || args[0] === 'help') {
    console.log(STACK_HELP);
    return;
  }
  if (args[0] !== 'status') {
    console.error(STACK_HELP);
    process.exitCode = 1;
    return;
  }
  if (!isStackBaseEnabled()) {
    console.error('omc stack requires OMC_TEAM_STACK_BASE=1');
    process.exitCode = 1;
    return;
  }

  const branch = optionValue(args, '--branch') ?? git(['branch', '--show-current']);
  if (!branch) throw new Error('stack: no branch (detached HEAD); pass --branch');
  const { child, evidence } = collectEvidence(branch);
  const lifecycle = deriveStackLifecycle(evidence);
  // A merged parent is already on its base branch: a retarget rebases onto that branch, not onto the merged head.
  const parentHead = lifecycle.state === 'upstream-merged-retarget'
    ? evidence.parent?.baseRefName ?? child.baseRefName
    : evidence.parent?.headRefName ?? child.baseRefName;

  console.log(`branch: ${sanitizeStackText(branch)}`);
  console.log(`state: ${lifecycle.state}`);
  console.log(`actionable: ${lifecycle.actionable}`);
  console.log(`blockers: ${lifecycle.blockers.length > 0 ? lifecycle.blockers.join(', ') : 'none'}`);

  if (args.includes('--prompt') && lifecycle.actionable) {
    console.log('');
    console.log(buildStackSyncPrompt({
      headRefName: child.headRefName,
      baseRefName: child.baseRefName,
      parentHeadRefName: parentHead,
      title: child.title,
      state: lifecycle.state,
    }));
  }
}
