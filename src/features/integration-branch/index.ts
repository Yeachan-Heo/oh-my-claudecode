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

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWriteJsonSync, ensureDirSync } from '../../lib/atomic-write.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

export const PLAN_SCHEMA_VERSION = 'omc_integration_branch_plan_v0';
const PLAN_FILE_NAME = 'integration-branch.json';
const STATUS_SCHEMA_VERSION = 'omc_integration_branch_status_v0';
const SYNC_SCHEMA_VERSION = 'omc_integration_branch_sync_v0';
const GIT_TIMEOUT_MS = 60_000;
const GIT_FETCH_TIMEOUT_MS = 300_000;
const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

export class IntegrationBranchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrationBranchError';
  }
}

export type CandidateSource = 'built' | 'incremental' | 'remote_reconciled' | 'supplied';

export interface ResolvedRef {
  ref: string;
  sha: string;
}

export interface SyncReceipt {
  base_sha: string;
  integration_sha: string;
  candidate_tree_sha: string;
  candidate_source: CandidateSource;
  /**
   * Whether the integration head holds commits that a rebuild from the base, the upstream and the sources would not
   * reproduce: those of a supplied candidate, and of a sync that started from such a head. Only a head without them is
   * rebuilt freely. A receipt without the field counts as true.
   */
  carries_supplied: boolean;
  sources: ResolvedRef[];
}

export interface IntegrationPlan {
  schema_version: string;
  base_ref: string;
  integration_branch: string;
  source_refs: string[];
  last_sync: SyncReceipt | null;
}

export interface ResolvedState {
  base: ResolvedRef;
  integration: {
    branch: string;
    sha: string | null;
    /** The configured upstream of the integration branch, when it has one. */
    upstream: { remote: string; ref: string; sha: string | null } | null;
  };
  sources: ResolvedRef[];
}

export interface ConfigureOptions {
  repoPath: string;
  baseRef: string;
  integrationBranch: string;
  sourceRefs: readonly string[];
  replace?: boolean;
}

export interface ConfigurePayload {
  ok: true;
  schema_version: string;
  status: 'configured';
  changed: boolean;
  plan_file: string;
  plan: IntegrationPlan;
  resolved: ResolvedState;
  write_boundary: string;
}

interface GitRun {
  status: number;
  stdout: string;
  stderr: string;
}

/** Run git and return its exit status and output. Throws only when git cannot run or does not finish in time. */
function runGit(cwd: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS): GitRun {
  const result = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    windowsHide: true,
  });
  if (result.error) {
    throw new IntegrationBranchError(`git ${args[0]} did not complete: ${result.error.message}`);
  }
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

/** Run git and return trimmed stdout; a non-zero exit becomes an error with git's own message. */
function git(cwd: string, args: readonly string[], timeoutMs?: number): string {
  const run = runGit(cwd, args, timeoutMs);
  if (run.status !== 0) {
    throw new IntegrationBranchError(run.stderr.trim() || run.stdout.trim() || `git ${args[0]} failed`);
  }
  return run.stdout.trim();
}

function repositoryRoot(repoPath: string): string {
  const run = runGit(resolve(repoPath), ['rev-parse', '--show-toplevel']);
  if (run.status !== 0) {
    throw new IntegrationBranchError(`not inside a git repository: ${repoPath}`);
  }
  return realpathSync(run.stdout.trim());
}

function planPathFor(repo: string): string {
  return join(getOmcRoot(repo), PLAN_FILE_NAME);
}

/** Whether `path` lies inside `root`, both resolved lexically. */
function isInside(root: string, path: string): boolean {
  const relativePath = relative(resolve(root), resolve(path));
  return relativePath !== '' && !isAbsolute(relativePath) && relativePath !== '..' && !relativePath.startsWith(`..${sep}`);
}

/**
 * The plan must be untracked, git-ignored state, so it can never be committed. A plan outside the repository cannot be
 * committed either, so it needs no ignore rule; it is accepted only under OMC_STATE_DIR, the state root the user chose.
 * A plan under another root, such as a workspace marker above the repositories, would be shared by several repositories.
 */
function assertIgnoredPlan(repo: string, planPath: string): void {
  if (!isInside(repo, planPath)) {
    const stateDir = process.env.OMC_STATE_DIR;
    if (stateDir && isInside(stateDir, planPath)) return;
    throw new IntegrationBranchError(
      'integration branch plan must live inside the repository, or under OMC_STATE_DIR (set it to a directory of its own)',
    );
  }
  const relativePath = relative(repo, planPath);
  const posixPath = relativePath.split(sep).join('/');
  if (runGit(repo, ['ls-files', '--error-unmatch', '--', posixPath]).status === 0) {
    throw new IntegrationBranchError('integration branch plan must be local ignored state, not a tracked file');
  }
  if (runGit(repo, ['check-ignore', '--quiet', '--', posixPath]).status !== 0) {
    throw new IntegrationBranchError('integration branch plan must be ignored by the repository before use');
  }
}

function validateBranchName(repo: string, name: string): string {
  const normalized = name.trim();
  if (normalized === '') {
    throw new IntegrationBranchError('integration branch must not be empty');
  }
  if (runGit(repo, ['check-ref-format', '--branch', normalized]).status !== 0) {
    throw new IntegrationBranchError(`invalid integration branch name: ${normalized}`);
  }
  return normalized;
}

function resolveCommit(repo: string, ref: string): string {
  const run = runGit(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (run.status !== 0) {
    throw new IntegrationBranchError(`ref \`${ref}\` does not resolve to a commit`);
  }
  return run.stdout.trim();
}

function resolveOptionalCommit(repo: string, ref: string): string | null {
  const run = runGit(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return run.status === 0 ? run.stdout.trim() : null;
}

function resolveTree(repo: string, commitSha: string): string {
  return git(repo, ['rev-parse', '--verify', `${commitSha}^{tree}`]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string') {
    throw new IntegrationBranchError(`integration branch plan field \`${key}\` must be a string`);
  }
  return value;
}

function normalizeSourceRefs(values: unknown[]): string[] {
  const refs = values
    .map((ref) => {
      if (typeof ref !== 'string') {
        throw new IntegrationBranchError('integration branch plan requires string list `source_refs`');
      }
      return ref.trim();
    })
    .filter((ref) => ref !== '');
  if (refs.length === 0) {
    throw new IntegrationBranchError('at least one source branch is required');
  }
  if (new Set(refs).size !== refs.length) {
    throw new IntegrationBranchError('source branches must be unique and ordered');
  }
  return refs;
}

function parseResolvedRefs(value: unknown): ResolvedRef[] {
  if (!Array.isArray(value)) {
    throw new IntegrationBranchError('`last_sync.sources` must be a list');
  }
  return value.map((item) => {
    if (!isRecord(item)) {
      throw new IntegrationBranchError('`last_sync.sources` entries must be objects');
    }
    return { ref: stringField(item, 'ref'), sha: stringField(item, 'sha') };
  });
}

const CANDIDATE_SOURCES: readonly CandidateSource[] = ['built', 'incremental', 'remote_reconciled', 'supplied'];

function isSymbolicRef(repo: string, ref: string): boolean {
  return runGit(repo, ['symbolic-ref', '--quiet', ref]).status === 0;
}

function parseReceipt(value: unknown): SyncReceipt | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isRecord(value)) {
    throw new IntegrationBranchError('`last_sync` must be an object or null');
  }
  const candidateSource = stringField(value, 'candidate_source');
  const source = CANDIDATE_SOURCES.find((known) => known === candidateSource);
  if (source === undefined) {
    throw new IntegrationBranchError(`\`last_sync.candidate_source\` is not known: ${candidateSource}`);
  }
  return {
    base_sha: stringField(value, 'base_sha'),
    integration_sha: stringField(value, 'integration_sha'),
    candidate_tree_sha: stringField(value, 'candidate_tree_sha'),
    candidate_source: source,
    carries_supplied: typeof value.carries_supplied === 'boolean' ? value.carries_supplied : true,
    sources: parseResolvedRefs(value.sources),
  };
}

/** The canonical full ref name for `ref`, resolving HEAD and symbolic or short ref aliases; unchanged when unknown. */
function canonicalRefName(repo: string, ref: string): string {
  const resolved = runGit(repo, ['rev-parse', '--symbolic-full-name', '--verify', ref]);
  const name = resolved.stdout.trim();
  return resolved.status === 0 && name !== '' ? name : ref;
}

function validatePlan(repo: string, raw: Record<string, unknown>): IntegrationPlan {
  if (raw.schema_version !== PLAN_SCHEMA_VERSION) {
    throw new IntegrationBranchError(`integration branch plan must use \`${PLAN_SCHEMA_VERSION}\``);
  }
  const baseRef = typeof raw.base_ref === 'string' ? raw.base_ref.trim() : '';
  if (baseRef === '') {
    throw new IntegrationBranchError('integration branch plan requires `base_ref`');
  }
  const integrationBranch = validateBranchName(repo, typeof raw.integration_branch === 'string' ? raw.integration_branch : '');
  const sourceValue: unknown = raw.source_refs;
  if (!Array.isArray(sourceValue)) {
    throw new IntegrationBranchError('integration branch plan requires string list `source_refs`');
  }
  const sourceRefs = normalizeSourceRefs(sourceValue);
  const integrationRef = `refs/heads/${integrationBranch}`;
  if (isSymbolicRef(repo, integrationRef)) {
    throw new IntegrationBranchError(`integration branch \`${integrationBranch}\` must not be a symbolic ref`);
  }
  const baseIdentity = canonicalRefName(repo, baseRef);
  if (baseIdentity === integrationRef || baseRef === integrationBranch || baseRef === integrationRef) {
    throw new IntegrationBranchError('integration branch must not also be the configured base ref');
  }
  const sourceIdentities = sourceRefs.map((ref) => canonicalRefName(repo, ref));
  if (sourceIdentities.includes(integrationRef) || sourceRefs.includes(integrationBranch) || sourceRefs.includes(integrationRef)) {
    throw new IntegrationBranchError('integration branch must not also be a source branch');
  }
  return {
    schema_version: PLAN_SCHEMA_VERSION,
    base_ref: baseRef,
    integration_branch: integrationBranch,
    source_refs: sourceRefs,
    last_sync: parseReceipt(raw.last_sync),
  };
}

function readPlan(repo: string, planPath: string): IntegrationPlan {
  if (!existsSync(planPath)) {
    throw new IntegrationBranchError(
      `integration branch plan not found: ${planPath}; run \`omc integration-branch configure\` first`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch (error) {
    throw new IntegrationBranchError(
      `integration branch plan is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(raw)) {
    throw new IntegrationBranchError('integration branch plan must be a JSON object');
  }
  return validatePlan(repo, raw);
}

function writePlan(planPath: string, plan: IntegrationPlan): void {
  ensureDirSync(dirname(planPath));
  atomicWriteJsonSync(planPath, plan);
}

/** The configured upstream of the integration branch, or null when it has none (or is local-only). */
function integrationUpstream(
  repo: string,
  branch: string,
): { remote: string; trackingRef: string; refspec: string } | null {
  const remote = runGit(repo, ['config', '--get', `branch.${branch}.remote`]);
  const merge = runGit(repo, ['config', '--get', `branch.${branch}.merge`]);
  const remoteName = remote.stdout.trim();
  const sourceRef = merge.stdout.trim();
  if (
    remote.status !== 0 ||
    merge.status !== 0 ||
    remoteName === '' ||
    remoteName === '.' ||
    !sourceRef.startsWith('refs/heads/')
  ) {
    return null;
  }
  const remoteBranch = sourceRef.slice('refs/heads/'.length);
  const trackingRef = `refs/remotes/${remoteName}/${remoteBranch}`;
  return { remote: remoteName, trackingRef, refspec: `+${sourceRef}:${trackingRef}` };
}

function resolvedState(repo: string, plan: IntegrationPlan): ResolvedState {
  const upstream = integrationUpstream(repo, plan.integration_branch);
  return {
    base: { ref: plan.base_ref, sha: resolveCommit(repo, plan.base_ref) },
    integration: {
      branch: plan.integration_branch,
      sha: resolveOptionalCommit(repo, `refs/heads/${plan.integration_branch}`),
      upstream:
        upstream === null
          ? null
          : {
              remote: upstream.remote,
              ref: upstream.trackingRef,
              sha: resolveOptionalCommit(repo, upstream.trackingRef),
            },
    },
    sources: plan.source_refs.map((ref) => ({ ref, sha: resolveCommit(repo, ref) })),
  };
}

/**
 * Write the ordered integration-branch plan under the OMC state root.
 *
 * A plan with other values is refused unless `replace` is set; replacing it
 * resets the sync receipt. Nothing outside the ignored plan file is written.
 */
export function configureIntegrationBranch(options: ConfigureOptions): ConfigurePayload {
  const repo = repositoryRoot(options.repoPath);
  const planPath = planPathFor(repo);
  assertIgnoredPlan(repo, planPath);
  const requested = validatePlan(repo, {
    schema_version: PLAN_SCHEMA_VERSION,
    base_ref: options.baseRef,
    integration_branch: options.integrationBranch,
    source_refs: [...options.sourceRefs],
    last_sync: null,
  });
  const resolved = resolvedState(repo, requested);

  let plan = requested;
  const existing = existsSync(planPath) ? readPlan(repo, planPath) : null;
  if (existing !== null) {
    const sameDefinition =
      existing.base_ref === requested.base_ref &&
      existing.integration_branch === requested.integration_branch &&
      isDeepStrictEqual(existing.source_refs, requested.source_refs);
    if (sameDefinition) {
      plan = existing;
    } else if (!options.replace) {
      throw new IntegrationBranchError(
        'integration branch plan already exists with different values; pass `--replace` to reset its sync receipt',
      );
    }
  }

  const changed = !isDeepStrictEqual(existing, plan);
  if (changed) {
    writePlan(planPath, plan);
  }
  return {
    ok: true,
    schema_version: PLAN_SCHEMA_VERSION,
    status: 'configured',
    changed,
    plan_file: planPath,
    plan,
    resolved,
    write_boundary: 'local ignored plan only; no branch, source ref, remote, or PR write',
  };
}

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

function isAncestor(repo: string, ancestor: string, descendant: string): boolean {
  return runGit(repo, ['merge-base', '--is-ancestor', ancestor, descendant]).status === 0;
}

/**
 * The fetch refspecs for `--refresh-remotes`, grouped by remote: the remote-tracking
 * refs behind the base and the sources, plus the integration upstream. Nothing else
 * is fetched.
 */
function configuredRefspecs(repo: string, plan: IntegrationPlan): Map<string, string[]> {
  const knownRemotes = git(repo, ['remote'])
    .split('\n')
    .map((name) => name.trim())
    .filter((name) => name !== '')
    .sort((a, b) => b.length - a.length);
  const refspecsByRemote = new Map<string, string[]>();
  const addRefspec = (remote: string, refspec: string): void => {
    const refspecs = refspecsByRemote.get(remote) ?? [];
    if (!refspecs.includes(refspec)) {
      refspecs.push(refspec);
    }
    refspecsByRemote.set(remote, refspecs);
  };

  for (const ref of [plan.base_ref, ...plan.source_refs]) {
    const symbolic = git(repo, ['rev-parse', '--symbolic-full-name', ref]);
    if (!symbolic.startsWith('refs/remotes/')) {
      continue;
    }
    const link = runGit(repo, ['symbolic-ref', '--quiet', symbolic]);
    const target = link.status === 0 && link.stdout.trim() !== '' ? link.stdout.trim() : symbolic;
    const remote = knownRemotes.find((name) => target.startsWith(`refs/remotes/${name}/`));
    if (remote === undefined) {
      continue;
    }
    const branch = target.slice(`refs/remotes/${remote}/`.length);
    addRefspec(remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`);
  }

  const upstream = integrationUpstream(repo, plan.integration_branch);
  if (upstream !== null) {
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
  const checkout = listWorktrees(repo).find((entry) => entry.branch === ref);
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
    git(checkout.path, expectedOldSha === null
      ? ['read-tree', '--reset', '-u', candidateSha]
      : ['read-tree', '-m', '-u', expectedOldSha, candidateSha]);
  } catch (error) {
    if (expectedOldSha !== null && resolveOptionalCommit(repo, ref) === candidateSha) {
      runGit(repo, ['update-ref', '--no-deref', ref, expectedOldSha, candidateSha]);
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
