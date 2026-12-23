/**
 * Integration branch: one local branch rebuilt from an ordered list of source
 * branches, with drift detection against the last sync receipt.
 *
 * Ported from loopx `loopx/capabilities/integration_branch/core.py` (Apache-2.0).
 * The port keeps the fail-closed contract: the candidate is built in a
 * temporary detached worktree, and the local integration branch moves only
 * after every merge succeeded. Nothing here pushes, changes the source or base
 * refs, or opens a pull request. The plan is local, git-ignored state under the
 * OMC state root.
 */

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  GIT_FETCH_TIMEOUT_MS,
  IntegrationBranchError,
  git,
  type GitRun,
  isAncestor,
  repositoryRoot,
  resolveCommit,
  resolveOptionalCommit,
  resolveTree,
  runGit,
} from './git.js';
import {
  assertIgnoredPlan,
  integrationUpstream,
  isSymbolicRef,
  planPathFor,
  readPlan,
  resolveRemoteRefMapping,
  resolvedState,
  writePlan,
} from './plan.js';
import type {
  CandidateSource,
  IntegrationPlan,
  ResolvedRef,
  ResolvedState,
  SyncReceipt,
} from './plan.js';

export { IntegrationBranchError } from './git.js';
export { configureIntegrationBranch, PLAN_SCHEMA_VERSION } from './plan.js';
export type {
  CandidateSource,
  ConfigureOptions,
  ConfigurePayload,
  IntegrationPlan,
  ResolvedRef,
  ResolvedState,
  SyncReceipt,
} from './plan.js';

const STATUS_SCHEMA_VERSION = 'omc_integration_branch_status_v0';
const SYNC_SCHEMA_VERSION = 'omc_integration_branch_sync_v0';

export interface DriftReason {
  kind: string;
  [field: string]: unknown;
}

export interface RemoteRefresh {
  requested: boolean;
  remotes: string[];
}

export interface StatusPayload {
  ok: true;
  schema_version: string;
  status: 'in_sync' | 'drifted';
  sync_required: boolean;
  plan_file: string;
  plan: IntegrationPlan;
  resolved: ResolvedState;
  drift_reasons: DriftReason[];
  remote_refresh: RemoteRefresh;
  write_boundary: string;
}

export interface StatusOptions {
  repoPath: string;
  refreshRemotes?: boolean;
}

/**
 * The fetch refspecs for `--refresh-remotes`, grouped by remote: the remote-tracking
 * refs behind the base and the sources, plus the integration upstream. Nothing else
 * is fetched.
 */
function configuredRefspecs(repo: string, plan: IntegrationPlan): Map<string, string[]> {
  const refspecsByRemote = new Map<string, string[]>();
  const addRefspec = (remote: string, refspec: string): void => {
    const refspecs = refspecsByRemote.get(remote) ?? [];
    if (!refspecs.includes(refspec)) {
      refspecs.push(refspec);
    }
    refspecsByRemote.set(remote, refspecs);
  };

  for (const ref of [plan.base_ref, ...plan.source_refs]) {
    const mapping = resolveRemoteRefMapping(repo, ref);
    if (mapping !== null) addRefspec(mapping.remote, mapping.refspec);
  }

  // A destination under refs/heads/ is a local branch; a forced fetch into it would overwrite the integration branch.
  const upstream = integrationUpstream(repo, plan.integration_branch);
  if (upstream !== null && !upstream.trackingRef.startsWith('refs/heads/')) {
    addRefspec(upstream.remote, upstream.refspec);
  }
  return refspecsByRemote;
}

function refreshConfiguredRemotes(repo: string, plan: IntegrationPlan): RemoteRefresh {
  const refspecsByRemote = configuredRefspecs(repo, plan);
  for (const [remote, refspecs] of refspecsByRemote) {
    git(repo, ['fetch', '--no-tags', '--no-write-fetch-head', remote, ...refspecs], GIT_FETCH_TIMEOUT_MS);
  }
  return { requested: true, remotes: [...refspecsByRemote.keys()] };
}

/** Why the integration branch no longer matches its receipt; empty when it is in sync. */
function driftReasons(repo: string, plan: IntegrationPlan, resolved: ResolvedState): DriftReason[] {
  const receipt = plan.last_sync;
  if (receipt === null) {
    return [{ kind: 'never_synced' }];
  }
  const reasons: DriftReason[] = [];
  const { base, integration } = resolved;
  if (receipt.base_sha !== base.sha) {
    reasons.push({ kind: 'base_ref_moved', ref: base.ref, previous_sha: receipt.base_sha, current_sha: base.sha });
  }
  if (integration.sha === null) {
    reasons.push({ kind: 'integration_branch_missing', branch: integration.branch });
  } else if (receipt.integration_sha !== integration.sha) {
    reasons.push({
      kind: 'integration_head_changed',
      branch: integration.branch,
      previous_sha: receipt.integration_sha,
      current_sha: integration.sha,
    });
  }
  const upstream = integration.upstream;
  if (upstream !== null && upstream.sha !== null && integration.sha !== null && !isAncestor(repo, upstream.sha, integration.sha)) {
    reasons.push({
      kind: 'integration_remote_head_moved',
      branch: integration.branch,
      remote_ref: upstream.ref,
      local_sha: integration.sha,
      remote_sha: upstream.sha,
      relation: isAncestor(repo, integration.sha, upstream.sha) ? 'remote_ahead' : 'diverged',
    });
  }
  const currentRefs = resolved.sources.map((source) => source.ref);
  const receiptRefs = receipt.sources.map((source) => source.ref);
  if (!isDeepStrictEqual(receiptRefs, currentRefs)) {
    reasons.push({ kind: 'source_set_changed', previous_refs: receiptRefs, current_refs: currentRefs });
  }
  for (const source of resolved.sources) {
    const previous = receipt.sources.find((item) => item.ref === source.ref);
    const previousSha = previous === undefined ? null : previous.sha;
    if (previousSha !== source.sha) {
      reasons.push({ kind: 'source_ref_moved', ref: source.ref, previous_sha: previousSha, current_sha: source.sha });
    }
  }
  return reasons;
}

/**
 * Compare the base, the sources and the integration head with the last sync receipt.
 *
 * `refreshRemotes` fetches only the configured remote-tracking refs before resolving.
 */
export function integrationBranchStatus(options: StatusOptions): StatusPayload {
  const repo = repositoryRoot(options.repoPath);
  const planPath = planPathFor(repo);
  assertIgnoredPlan(repo, planPath);
  const plan = readPlan(repo, planPath);
  const remoteRefresh: RemoteRefresh =
    options.refreshRemotes === true ? refreshConfiguredRemotes(repo, plan) : { requested: false, remotes: [] };
  const resolved = resolvedState(repo, plan);
  const reasons = driftReasons(repo, plan, resolved);
  return {
    ok: true,
    schema_version: STATUS_SCHEMA_VERSION,
    status: reasons.length === 0 ? 'in_sync' : 'drifted',
    sync_required: reasons.length > 0,
    plan_file: planPath,
    plan,
    resolved,
    drift_reasons: reasons,
    remote_refresh: remoteRefresh,
    write_boundary:
      'remote-read-only integration inputs; optional refresh updates only configured local remote-tracking refs',
  };
}

export interface SyncOptions {
  repoPath: string;
  /** A manually resolved candidate commit, used instead of building one. */
  candidateRef?: string;
  refreshRemotes?: boolean;
  execute?: boolean;
}

export interface SyncPayload {
  ok: boolean;
  schema_version: string;
  status: 'already_in_sync' | 'preview_ready' | 'synced' | 'merge_failed';
  executed: boolean;
  updated: boolean;
  candidate_sha?: string | null;
  candidate_tree_sha?: string | null;
  candidate_source?: CandidateSource;
  source_ref?: string;
  source_sha?: string;
  error?: string;
  conflicted_files?: string[];
  integration_unchanged?: boolean;
  /** The integration head that the candidate lacks; set on a preview, and execution refuses to move the branch past it. */
  dropped_integration_sha?: string | null;
  status_packet: StatusPayload;
  write_boundary?: string;
}

/** The inputs of one candidate: start from `start`, then merge `sources` in order. */
interface CandidatePlan {
  source: CandidateSource;
  start: string;
  sources: ResolvedRef[];
}

type CandidateBuild =
  | { ok: true; sha: string }
  | { ok: false; sourceRef: string; sourceSha: string; error: string; conflictedFiles: string[] };

/**
 * An incremental candidate: the integration head already holds every source except the
 * ones that moved forward past the receipt. Null when a full rebuild is required.
 */
function incrementalCandidate(repo: string, plan: IntegrationPlan, resolved: ResolvedState): CandidatePlan | null {
  const receipt = plan.last_sync;
  const integrationSha = resolved.integration.sha;
  if (
    receipt === null ||
    integrationSha === null ||
    receipt.integration_sha !== integrationSha ||
    receipt.base_sha !== resolved.base.sha ||
    receipt.sources.length !== resolved.sources.length
  ) {
    return null;
  }
  const moved: ResolvedRef[] = [];
  for (const [index, current] of resolved.sources.entries()) {
    const previous = receipt.sources[index];
    if (previous.ref !== current.ref) {
      return null;
    }
    if (previous.sha === current.sha) {
      continue;
    }
    // A source that moved forward is merged on top; one that was rewritten needs a full rebuild.
    if (!isAncestor(repo, previous.sha, current.sha)) {
      return null;
    }
    moved.push(current);
  }
  return moved.length === 0 ? null : { source: 'incremental', start: integrationSha, sources: moved };
}

/**
 * Choose how the candidate is built. An upstream that holds commits the local branch
 * lacks is reconciled into the candidate, so a rebuilt branch never drops them.
 */
function candidatePlan(repo: string, plan: IntegrationPlan, resolved: ResolvedState): CandidatePlan {
  const base: ResolvedRef = { ref: resolved.base.ref, sha: resolved.base.sha };
  const local = resolved.integration.sha;
  const upstream = resolved.integration.upstream;
  const upstreamSha = upstream === null ? null : upstream.sha;
  if (upstream !== null && upstreamSha !== null && (local === null || !isAncestor(repo, upstreamSha, local))) {
    if (local === null || isAncestor(repo, local, upstreamSha)) {
      return { source: 'remote_reconciled', start: upstreamSha, sources: [base, ...resolved.sources] };
    }
    return {
      source: 'remote_reconciled',
      start: local,
      sources: [{ ref: upstream.ref, sha: upstreamSha }, base, ...resolved.sources],
    };
  }
  const incremental = incrementalCandidate(repo, plan, resolved);
  if (incremental !== null) {
    return incremental;
  }
  // The upstream is merged in again, so the candidate keeps it as an ancestor and a pushed branch stays in sync. A source
  // rewritten after the push therefore keeps its old commits on the branch (documented in the integration-branch skill).
  const upstreamInputs: ResolvedRef[] =
    upstream !== null && upstreamSha !== null ? [{ ref: upstream.ref, sha: upstreamSha }] : [];
  return { source: 'built', start: base.sha, sources: [...upstreamInputs, ...resolved.sources] };
}

function conflictedFiles(worktree: string): string[] {
  return runGit(worktree, ['diff', '--name-only', '--diff-filter=U'])
    .stdout.split('\n')
    .map((name) => name.trim())
    .filter((name) => name !== '');
}

/**
 * Remove the candidate checkout and its registration. Best effort: this runs while an
 * error may already be unwinding, so it never throws. A registration that cannot be
 * dropped stays visible in `git worktree list`.
 */
function retireCandidate(repo: string, worktree: string, temporaryRoot: string): void {
  try {
    runGit(repo, ['worktree', 'remove', '--force', '--force', worktree]);
  } catch {
    // Removed below together with its directory.
  }
  try {
    rmSync(temporaryRoot, { recursive: true, force: true });
  } catch {
    // Leftover temporary directory; the candidate commit is unaffected.
  }
}

/**
 * Merge the sources in order inside a temporary detached worktree. The worktree is
 * removed by its own path on every outcome; the user's hooks run as in a normal merge.
 */
function buildCandidate(repo: string, startSha: string, sources: readonly ResolvedRef[]): CandidateBuild {
  const temporaryRoot = realpathSync(mkdtempSync(join(tmpdir(), 'omc-integration-branch-')));
  const worktree = join(temporaryRoot, 'candidate');
  try {
    git(repo, ['worktree', 'add', '--detach', '--quiet', worktree, startSha]);
    for (const source of sources) {
      const merge = runGit(worktree, [
        '-c',
        'commit.gpgSign=false',
        'merge',
        '--no-ff',
        '--no-edit',
        '--no-gpg-sign',
        source.sha,
      ]);
      if (merge.status !== 0) {
        return {
          ok: false,
          sourceRef: source.ref,
          sourceSha: source.sha,
          error: merge.stderr.trim() || merge.stdout.trim(),
          conflictedFiles: conflictedFiles(worktree),
        };
      }
    }
    return { ok: true, sha: git(worktree, ['rev-parse', '--verify', 'HEAD^{commit}']) };
  } finally {
    retireCandidate(repo, worktree, temporaryRoot);
  }
}

/**
 * A supplied candidate is accepted only when it contains the base, every exact source head
 * and the integration upstream as ancestors. Anything less would drop a branch's commits.
 */
function resolveSuppliedCandidate(repo: string, candidateRef: string, resolved: ResolvedState): string {
  const candidateSha = resolveCommit(repo, candidateRef);
  const required: Array<{ kind: string; ref: string; sha: string }> = [
    { kind: 'base', ref: resolved.base.ref, sha: resolved.base.sha },
    ...resolved.sources.map((source) => ({ kind: 'source', ref: source.ref, sha: source.sha })),
  ];
  const upstream = resolved.integration.upstream;
  if (upstream !== null && upstream.sha !== null) {
    required.push({ kind: 'integration upstream', ref: upstream.ref, sha: upstream.sha });
  }
  for (const input of required) {
    if (!isAncestor(repo, input.sha, candidateSha)) {
      throw new IntegrationBranchError(
        `supplied candidate \`${candidateRef}\` does not contain ${input.kind} \`${input.ref}\` at \`${input.sha}\``,
      );
    }
  }
  return candidateSha;
}

/**
 * The integration head that the candidate would drop, or null. A head that the last sync produced is rebuilt freely, and
 * a missing branch has nothing to drop. Any other head may hold commits no source has, so the candidate must contain it.
 */
function droppedIntegrationHead(
  repo: string,
  receipt: SyncReceipt | null,
  head: string | null,
  candidateSha: string,
): string | null {
  if (head === null) return null;
  if (head === receipt?.integration_sha && receipt.carries_supplied === false) return null;
  return isAncestor(repo, head, candidateSha) ? null : head;
}

/**
 * Whether the candidate that `plan` builds carries the commits of a supplied candidate: an incremental candidate and a
 * remote-reconciled one that starts from the local head carry the receipt's flag, a built one carries none, and one that
 * starts from the upstream carries none (the upstream holds those commits, and a rebuild merges the upstream in).
 */
function startCarriesSupplied(plan: CandidatePlan, receipt: SyncReceipt | null, localSha: string | null): boolean {
  if (plan.source === 'built') return false;
  // A local head that the receipt did not produce holds commits of the user's own, so it counts as carrying them.
  const previous = receipt === null || receipt.integration_sha !== localSha || receipt.carries_supplied;
  if (plan.source === 'incremental') return previous;
  return plan.start === localSha ? previous : false;
}

/** Fail when a plan, base, source or upstream ref moved while the candidate was being built. */
function assertInputsUnchanged(repo: string, planPath: string, plan: IntegrationPlan, resolved: ResolvedState): void {
  if (!isDeepStrictEqual(readPlan(repo, planPath), plan)) {
    throw new IntegrationBranchError('integration branch plan changed while the candidate was being built; rerun sync');
  }
  for (const input of [resolved.base, ...resolved.sources]) {
    if (resolveCommit(repo, input.ref) !== input.sha) {
      throw new IntegrationBranchError(
        `ref \`${input.ref}\` changed while the candidate was being built; rerun sync`,
      );
    }
  }
  const upstream = resolved.integration.upstream;
  if (upstream !== null && resolveOptionalCommit(repo, upstream.ref) !== upstream.sha) {
    throw new IntegrationBranchError('integration upstream changed while the candidate was being built; rerun sync');
  }
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
}

/**
 * The worktrees of the repository, from the porcelain listing. That format exists in every Git this needs; the NUL-framed
 * variant needs Git 2.36. A worktree path that contains a line break is not supported.
 */
function listWorktrees(repo: string): WorktreeEntry[] {
  const run = runGit(repo, ['worktree', 'list', '--porcelain']);
  if (run.status !== 0) {
    throw new IntegrationBranchError(run.stderr.trim() || 'git worktree list failed');
  }
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const line of run.stdout.split('\n')) {
    if (line === '') {
      if (current !== null) {
        entries.push(current);
      }
      current = null;
    } else if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), branch: null };
    } else if (line.startsWith('branch ') && current !== null) {
      current.branch = line.slice('branch '.length);
    }
  }
  if (current !== null) {
    entries.push(current);
  }
  return entries;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The common git directory of the checkout at `cwd`, as an absolute path. `--git-common-dir` may print a path relative to
 * `cwd`, and `--path-format=absolute` needs Git 2.31, so the path is resolved here.
 */
function commonGitDir(cwd: string): GitRun {
  const run = runGit(cwd, ['rev-parse', '--git-common-dir']);
  return run.status === 0 ? { ...run, stdout: resolve(cwd, run.stdout.trim()) } : run;
}

/** Refuse to reset a checkout unless Git confirms it is this branch's own top-level worktree. */
function confirmCheckoutOwnership(repo: string, checkout: string, ref: string): void {
  const top = runGit(checkout, ['rev-parse', '--show-toplevel']);
  const checkoutCommon = commonGitDir(checkout);
  const repoCommon = commonGitDir(repo);
  const head = runGit(checkout, ['symbolic-ref', '--quiet', 'HEAD']);
  if (top.status !== 0 || checkoutCommon.status !== 0 || repoCommon.status !== 0) {
    throw new IntegrationBranchError(`cannot verify that ${checkout} is the checkout for ${ref}`);
  }
  if (canonicalPath(top.stdout.trim()) !== canonicalPath(checkout)) {
    throw new IntegrationBranchError(`worktree path ${checkout} is not the top of a checkout`);
  }
  if (canonicalPath(checkoutCommon.stdout.trim()) !== canonicalPath(repoCommon.stdout.trim())) {
    throw new IntegrationBranchError(`worktree ${checkout} belongs to a different repository`);
  }
  if (head.status !== 0 || head.stdout.trim() !== ref) {
    throw new IntegrationBranchError(`worktree ${checkout} is not checked out on ${ref}`);
  }
}

/**
 * Whether a rebase or a bisect in the worktree at `path` works on `branch`. Git lists such a worktree as detached, so the
 * branch listing cannot show it; the state lives in the worktree's own git directory.
 */
function isOperationOnBranch(path: string, branch: string): boolean {
  const gitDir = resolve(path, git(path, ['rev-parse', '--git-dir']));
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    const headName = join(gitDir, dir, 'head-name');
    if (existsSync(headName) && readFileSync(headName, 'utf8').trim() === `refs/heads/${branch}`) {
      return true;
    }
  }
  const bisectStart = join(gitDir, 'BISECT_START');
  return existsSync(bisectStart) && readFileSync(bisectStart, 'utf8').trim() === branch;
}

/**
 * Move the integration branch to the candidate. Both the unchecked-out and the checked-out branch move with a
 * compare-and-swap update-ref against the expected old head, so a concurrent commit made while the candidate or
 * checks were running is never dropped. A branch checked out in a clean worktree that Git confirms as its own also
 * has its index and working tree moved to the candidate; a dirty or foreign checkout is refused.
 */
function updateIntegrationBranch(repo: string, branch: string, expectedOldSha: string | null, candidateSha: string): void {
  const ref = `refs/heads/${branch}`;
  if (isSymbolicRef(repo, ref)) {
    throw new IntegrationBranchError(`integration branch \`${branch}\` must not be a symbolic ref`);
  }
  if (resolveOptionalCommit(repo, ref) !== expectedOldSha) {
    throw new IntegrationBranchError('integration branch changed while the candidate was being built; rerun sync');
  }
  const worktrees = listWorktrees(repo);
  const checkouts = worktrees.filter((entry) => entry.branch === ref);
  if (checkouts.length > 1) {
    throw new IntegrationBranchError(`integration branch \`${branch}\` is checked out in more than one worktree`);
  }
  for (const entry of worktrees) {
    if (existsSync(entry.path) && isOperationOnBranch(entry.path, branch)) {
      throw new IntegrationBranchError(
        `a rebase or bisect in ${entry.path} works on integration branch \`${branch}\``,
      );
    }
  }
  const checkout: WorktreeEntry | undefined = checkouts[0];
  if (checkout !== undefined) {
    confirmCheckoutOwnership(repo, checkout.path, ref);
    if (git(checkout.path, ['status', '--porcelain', '--untracked-files=all']) !== '') {
      throw new IntegrationBranchError(`integration branch worktree is dirty: ${checkout.path}`);
    }
  }
  const zero = '0'.repeat(candidateSha.length);
  const updateRef = runGit(repo, ['update-ref', '--no-deref', ref, candidateSha, expectedOldSha ?? zero]);
  if (updateRef.status !== 0) {
    throw new IntegrationBranchError('integration branch changed while the candidate was being built; rerun sync');
  }
  if (checkout === undefined) return;
  try {
    confirmCheckoutOwnership(repo, checkout.path, ref);
    git(checkout.path, expectedOldSha === null
      ? ['read-tree', '--reset', '-u', candidateSha]
      : ['read-tree', '-m', '-u', expectedOldSha, candidateSha]);
    confirmCheckoutOwnership(repo, checkout.path, ref);
  } catch (error) {
    if (resolveOptionalCommit(repo, ref) === candidateSha) {
      if (expectedOldSha === null) {
        runGit(repo, ['update-ref', '--no-deref', '-d', ref, candidateSha]);
      } else {
        runGit(repo, ['update-ref', '--no-deref', ref, expectedOldSha, candidateSha]);
      }
    }
    throw error;
  }
}

/**
 * Build the candidate that merges the base and the exact source heads in order.
 *
 * Without `execute` the candidate is only reported. With `execute` the local integration
 * branch moves after every merge succeeded, and the receipt is written and read back.
 */
export function syncIntegrationBranch(options: SyncOptions): SyncPayload {
  const repo = repositoryRoot(options.repoPath);
  const status = integrationBranchStatus({ repoPath: repo, refreshRemotes: options.refreshRemotes });
  const execute = options.execute === true;
  if (!status.sync_required) {
    if (options.candidateRef !== undefined) {
      throw new IntegrationBranchError('integration branch is already in sync; `--candidate-ref` was not applied');
    }
    const integrationSha = status.resolved.integration.sha;
    return {
      ok: true,
      schema_version: SYNC_SCHEMA_VERSION,
      status: 'already_in_sync',
      executed: execute,
      updated: false,
      candidate_sha: integrationSha,
      candidate_tree_sha: integrationSha === null ? null : resolveTree(repo, integrationSha),
      status_packet: status,
    };
  }

  const resolved = status.resolved;
  let candidateSha: string;
  let candidateSource: CandidateSource;
  let carriesSupplied: boolean;
  if (options.candidateRef !== undefined) {
    candidateSha = resolveSuppliedCandidate(repo, options.candidateRef, resolved);
    candidateSource = 'supplied';
    carriesSupplied = true;
  } else {
    const plan = candidatePlan(repo, status.plan, resolved);
    const built = buildCandidate(repo, plan.start, plan.sources);
    if (!built.ok) {
      return {
        ok: false,
        schema_version: SYNC_SCHEMA_VERSION,
        status: 'merge_failed',
        executed: false,
        updated: false,
        integration_unchanged: true,
        source_ref: built.sourceRef,
        source_sha: built.sourceSha,
        error: built.error,
        conflicted_files: built.conflictedFiles,
        status_packet: status,
      };
    }
    candidateSha = built.sha;
    candidateSource = plan.source;
    carriesSupplied = startCarriesSupplied(plan, status.plan.last_sync, resolved.integration.sha);
  }
  const candidateTreeSha = resolveTree(repo, candidateSha);
  const droppedSha = droppedIntegrationHead(repo, status.plan.last_sync, resolved.integration.sha, candidateSha);
  if (!execute) {
    return {
      ok: true,
      schema_version: SYNC_SCHEMA_VERSION,
      status: 'preview_ready',
      executed: false,
      updated: false,
      candidate_sha: candidateSha,
      candidate_tree_sha: candidateTreeSha,
      candidate_source: candidateSource,
      dropped_integration_sha: droppedSha,
      status_packet: status,
      write_boundary: 'candidate commit only; integration and source branches unchanged',
    };
  }
  if (droppedSha !== null) {
    throw new IntegrationBranchError(
      `integration branch \`${status.plan.integration_branch}\` head \`${droppedSha}\` is not in the candidate, ` +
        'so the sync would drop its commits; merge that head into a candidate and pass it with --candidate-ref',
    );
  }

  assertInputsUnchanged(repo, status.plan_file, status.plan, resolved);
  const branchUpdated = candidateSha !== resolved.integration.sha;
  if (branchUpdated) {
    updateIntegrationBranch(repo, status.plan.integration_branch, resolved.integration.sha, candidateSha);
  }
  writePlan(status.plan_file, {
    ...status.plan,
    last_sync: {
      base_sha: resolved.base.sha,
      integration_sha: candidateSha,
      candidate_tree_sha: candidateTreeSha,
      candidate_source: candidateSource,
      carries_supplied: carriesSupplied,
      sources: resolved.sources.map((source) => ({ ref: source.ref, sha: source.sha })),
    },
  });
  const refreshed = integrationBranchStatus({ repoPath: repo });
  if (refreshed.sync_required) {
    throw new IntegrationBranchError('integration branch sync did not produce an in-sync readback');
  }
  return {
    ok: true,
    schema_version: SYNC_SCHEMA_VERSION,
    status: 'synced',
    executed: true,
    updated: branchUpdated,
    candidate_sha: candidateSha,
    candidate_tree_sha: candidateTreeSha,
    candidate_source: candidateSource,
    status_packet: { ...refreshed, remote_refresh: status.remote_refresh },
    write_boundary: 'local integration branch and ignored sync receipt only; source branches and remote repositories unchanged',
  };
}
