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
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWriteJsonSync, ensureDirSync } from '../../lib/atomic-write.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

export const PLAN_SCHEMA_VERSION = 'omc_integration_branch_plan_v0';
const PLAN_FILE_NAME = 'integration-branch.json';
const STATUS_SCHEMA_VERSION = 'omc_integration_branch_status_v0';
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

/** The plan must be untracked, git-ignored state inside the repository, so it can never be committed. */
function assertIgnoredPlan(repo: string, planPath: string): void {
  const relativePath = relative(repo, planPath);
  if (relativePath === '' || isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith(`..${sep}`)) {
    throw new IntegrationBranchError('integration branch plan must live inside the repository state root');
  }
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
    sources: parseResolvedRefs(value.sources),
  };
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
  if (baseRef === integrationBranch || baseRef === integrationRef) {
    throw new IntegrationBranchError('integration branch must not also be the configured base ref');
  }
  if (sourceRefs.includes(integrationBranch) || sourceRefs.includes(integrationRef)) {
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
