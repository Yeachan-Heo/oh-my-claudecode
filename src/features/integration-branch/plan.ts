/**
 * Integration branch plan persistence, validation, upstream resolution and configure entry point.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWriteJsonSync, ensureDirSync } from '../../lib/atomic-write.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { IntegrationBranchError, repositoryRoot, resolveCommit, resolveOptionalCommit, runGit } from './git.js';

export const PLAN_SCHEMA_VERSION = 'omc_integration_branch_plan_v0';
const PLAN_FILE_NAME = 'integration-branch.json';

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


export function planPathFor(repo: string): string {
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
export function assertIgnoredPlan(repo: string, planPath: string): void {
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

export function isSymbolicRef(repo: string, ref: string): boolean {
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

export function readPlan(repo: string, planPath: string): IntegrationPlan {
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

export function writePlan(planPath: string, plan: IntegrationPlan): void {
  ensureDirSync(dirname(planPath));
  atomicWriteJsonSync(planPath, plan);
}

/** The configured upstream of the integration branch, or null when it has none (or is local-only). */
export function integrationUpstream(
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
  const trackingRef = resolveUpstreamTrackingRef(repo, branch, remoteName, sourceRef);
  if (trackingRef === null) return null;
  return { remote: remoteName, trackingRef, refspec: `+${sourceRef}:${trackingRef}` };
}

/** Resolve a remote-tracking ref back to its configured remote fetch refspec, including custom destinations. */
export function resolveRemoteRefMapping(repo: string, ref: string): { remote: string; refspec: string } | null {
  const symbolic = runGit(repo, ['rev-parse', '--symbolic-full-name', ref]);
  const target = symbolic.stdout.trim();
  if (symbolic.status !== 0 || target === '' || target.startsWith('refs/heads/')) return null;
  const remotes = runGit(repo, ['remote']);
  if (remotes.status !== 0) return null;
  for (const remote of remotes.stdout.split('\n').map((name) => name.trim()).filter(Boolean).sort()) {
    const fetch = runGit(repo, ['config', '--get-all', `remote.${remote}.fetch`]);
    if (fetch.status !== 0) continue;
    for (const line of fetch.stdout.split('\n')) {
      const spec = line.trim();
      if (spec === '' || spec.startsWith('^')) continue;
      const body = spec.startsWith('+') ? spec.slice(1) : spec;
      const colon = body.indexOf(':');
      if (colon <= 0) continue;
      const source = matchFetchSource(body.slice(0, colon), body.slice(colon + 1), target);
      if (source !== null) return { remote, refspec: `+${source}:${target}` };
    }
  }
  return null;
}

function matchFetchSource(from: string, to: string, target: string): string | null {
  const star = to.indexOf('*');
  if (star < 0) return to === target ? from : null;
  const prefix = to.slice(0, star);
  const suffix = to.slice(star + 1);
  if (!target.startsWith(prefix) || !target.endsWith(suffix) || target.length < prefix.length + suffix.length) return null;
  const fromStar = from.indexOf('*');
  if (fromStar < 0) return null;
  const middle = target.slice(prefix.length, target.length - suffix.length);
  return `${from.slice(0, fromStar)}${middle}${from.slice(fromStar + 1)}`;
}

/** Resolve the upstream ref Git uses for this branch, including custom fetch-destination refspecs. */
function resolveUpstreamTrackingRef(
  repo: string,
  branch: string,
  remoteName: string,
  sourceRef: string,
): string | null {
  const upstream = runGit(repo, ['rev-parse', '--symbolic-full-name', `${branch}@{upstream}`]);
  const resolved = upstream.stdout.trim();
  if (upstream.status === 0 && resolved !== '') return resolved;
  const fetch = runGit(repo, ['config', '--get-all', `remote.${remoteName}.fetch`]);
  if (fetch.status !== 0) return null;
  for (const line of fetch.stdout.split('\n')) {
    const spec = line.trim();
    if (spec === '') continue;
    const body = spec.startsWith('+') ? spec.slice(1) : spec;
    const colon = body.indexOf(':');
    if (colon <= 0) continue;
    const from = body.slice(0, colon);
    const to = body.slice(colon + 1);
    if (from === sourceRef) return to;
    if (from.endsWith('/*')) {
      const prefix = from.slice(0, -1);
      if (!sourceRef.startsWith(prefix)) continue;
      const tail = sourceRef.slice(prefix.length);
      return to.endsWith('/*') ? `${to.slice(0, -1)}${tail}` : to;
    }
  }
  return null;
}

export function resolvedState(repo: string, plan: IntegrationPlan): ResolvedState {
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
 * The plan that replaces an existing one. The receipt keeps the integration head that the last sync produced and whether
 * that head carries supplied commits, so a head the tool built can be rebuilt and a head with other commits stays
 * protected. Its sources are cleared, so the receipt never matches the new plan and the next sync is required.
 */
function replacedPlan(requested: IntegrationPlan, previous: SyncReceipt | null): IntegrationPlan {
  if (previous === null) return requested;
  return { ...requested, last_sync: { ...previous, sources: [] } };
}

/**
 * Write the ordered integration-branch plan under the OMC state root.
 *
 * A plan with other values is refused unless `replace` is set; replacing it keeps
 * the integration head of the sync receipt (see `replacedPlan`). Nothing outside the
 * ignored plan file is written.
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
        'integration branch plan already exists with different values; pass `--replace` to replace it',
      );
    } else {
      plan = replacedPlan(requested, existing.last_sync);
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

