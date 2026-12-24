/**
 * Reads one push run from GitHub with `gh api` and checks it against the policy. `gh` holds the credentials; OMC
 * never reads or passes a token. Any check that does not hold refuses the whole collection.
 */

import { execFileSync } from 'node:child_process';
import type { CiBundleBody, CiBundleJob, CiBundlePin } from './bundle.js';
import { CiEvidenceError, isRecord, sha256Hex } from './canonical.js';
import { CI_POLICY_LIMITS, type CiPolicy } from './policy.js';

const GH_TIMEOUT_MS = 30_000;
const GH_MAX_BUFFER = 8 * 1024 * 1024;
/** Tree modes that are a symbolic link or a submodule pointer, never a file. */
const LINK_MODES = new Set(['120000', '160000']);

function refuse(message: string): never {
  throw new CiEvidenceError(`ci evidence: ${message}`);
}

/** One GET through `gh api`. A failure reports the error code or exit status and gh's stderr, capped. */
export type GhGet = (endpoint: string) => unknown;

function ghApi(ghBinary: string, endpoint: string): unknown {
  let stdout: string;
  try {
    stdout = execFileSync(ghBinary, ['api', endpoint], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GH_TIMEOUT_MS,
      maxBuffer: GH_MAX_BUFFER,
      windowsHide: true,
    });
  } catch (error) {
    const { code, status, stderr } = error as { code?: unknown; status?: unknown; stderr?: unknown };
    const reason = typeof code === 'string' ? code : `exit ${String(status)}`;
    const detail = String(stderr ?? '').trim().split('\n').join(' | ').slice(0, 400);
    throw new CiEvidenceError(`gh api ${endpoint} failed (${reason})${detail ? `: ${detail}` : ''}`);
  }
  try {
    return JSON.parse(stdout);
  } catch {
    throw new CiEvidenceError(`gh api ${endpoint} did not return JSON`);
  }
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) refuse(`${what} is not an object`);
  return value;
}

function asArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) refuse(`${what} is not a list`);
  return value;
}

function asString(value: unknown, what: string): string {
  if (typeof value !== 'string') refuse(`${what} is not a string`);
  return value;
}

/** Checks the attempt against the policy: repository, workflow, branch, commit, push event and success. */
function checkAttempt(run: Record<string, unknown>, policy: CiPolicy, attempt: number): void {
  const repository = asRecord(run.repository, 'the run repository');
  if (repository.id !== policy.repositoryId) refuse('the run repository id differs from the policy');
  if (asString(repository.full_name, 'the run repository name').toLowerCase() !== policy.repository.toLowerCase()) {
    refuse('the run repository differs from the policy');
  }
  if (run.workflow_id !== policy.workflowId) refuse('the run workflow id differs from the policy');
  if (run.path !== policy.workflowPath) refuse('the run workflow path differs from the policy');
  if (run.head_branch !== policy.branch) refuse('the run branch differs from the policy');
  if (run.head_sha !== policy.commit) refuse('the run commit differs from the policy');
  if (run.event !== 'push') refuse(`the run event is ${String(run.event)}, not push`);
  if (run.run_attempt !== attempt) refuse('the run attempt differs from the requested attempt');
  if (run.status !== 'completed' || run.conclusion !== 'success') refuse('the run did not complete successfully');
}

/** The job list of the attempt: complete and within the job limit. */
function listJobs(attemptPath: string, gh: GhGet): unknown[] {
  const listing = asRecord(gh(`${attemptPath}/jobs?per_page=100`), 'the job list');
  const jobs = asArray(listing.jobs, 'the job list');
  if (typeof listing.total_count !== 'number' || listing.total_count > CI_POLICY_LIMITS.jobs) {
    refuse(`the run has more than ${CI_POLICY_LIMITS.jobs} jobs`);
  }
  if (jobs.length !== listing.total_count) refuse('the job list is incomplete');
  return jobs;
}

/**
 * The time the attempt completed: the latest completion time of its jobs. GitHub returns no completion time for the
 * run attempt itself, so the run's own fields are never used for it.
 */
function attemptCompletedAt(jobs: unknown[]): string {
  let latest: string | undefined;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const job of jobs) {
    const completedAt = asString(asRecord(job, 'a job').completed_at, 'a job completion time');
    const ms = Date.parse(completedAt);
    if (!Number.isFinite(ms)) refuse('a job completion time is invalid');
    if (ms > latestMs) {
      latest = completedAt;
      latestMs = ms;
    }
  }
  if (latest === undefined) refuse('the run has no jobs');
  return latest;
}

/** The jobs named by the policy, each with the steps it requires. A missing, duplicated or unsuccessful step refuses. */
function collectJobs(policy: CiPolicy, jobs: unknown[]): CiBundleJob[] {
  return Object.keys(policy.checks)
    .sort()
    .map((jobName) => {
      const matches = jobs.filter((job) => isRecord(job) && job.name === jobName);
      if (matches.length !== 1) refuse(`job ${jobName} must appear once, found ${matches.length}`);
      const steps = asArray(asRecord(matches[0], `job ${jobName}`).steps, `job ${jobName} steps`);
      const required = policy.checks[jobName].map((stepName) => {
        const found = steps.filter((step) => isRecord(step) && step.name === stepName);
        if (found.length !== 1) refuse(`step ${stepName} in job ${jobName} must appear once, found ${found.length}`);
        const step = asRecord(found[0], `step ${stepName}`);
        if (step.status !== 'completed' || step.conclusion !== 'success') {
          refuse(`step ${stepName} in job ${jobName} did not succeed (${String(step.conclusion)})`);
        }
        return { name: stepName, conclusion: 'success' };
      });
      return { name: jobName, steps: required };
    });
}

/** The pinned files: each path must be a regular file in the commit tree whose content has the pinned SHA-256. */
function collectPins(policy: CiPolicy, repo: string, gh: GhGet): CiBundlePin[] {
  // The step names of the bundle are the only link to the finalize command, so the workflow that defines them must be pinned too.
  if (!Object.hasOwn(policy.pins, policy.workflowPath)) refuse(`the policy must pin its workflow file ${policy.workflowPath}`);
  const commit = asRecord(gh(`${repo}/git/commits/${policy.commit}`), 'the commit');
  if (commit.sha !== policy.commit) refuse('the commit object differs from the policy commit');
  const treeSha = asString(asRecord(commit.tree, 'the commit tree').sha, 'the commit tree');
  const listing = asRecord(gh(`${repo}/git/trees/${treeSha}?recursive=1`), 'the tree');
  if (listing.truncated !== false) refuse('the tree listing is truncated');
  const entries = asArray(listing.tree, 'the tree');
  return Object.keys(policy.pins)
    .sort()
    .map((path) => {
      const entry = entries.find((candidate) => isRecord(candidate) && candidate.path === path);
      if (!isRecord(entry)) refuse(`pinned file ${path} is not in the commit`);
      if (LINK_MODES.has(String(entry.mode))) refuse(`pinned file ${path} is a symbolic link or a submodule`);
      if (entry.type !== 'blob') refuse(`pinned file ${path} is not a file`);
      const blob = asString(entry.sha, `the blob of ${path}`);
      const content = asRecord(gh(`${repo}/git/blobs/${blob}`), `the blob of ${path}`);
      if (content.encoding !== 'base64') refuse(`the blob of ${path} is not base64`);
      const digest = sha256Hex(Buffer.from(asString(content.content, `the blob of ${path}`), 'base64'));
      if (digest !== policy.pins[path]) refuse(`pinned file ${path} does not match its SHA-256`);
      return { path, blob, sha256: digest };
    });
}

/**
 * Collects the evidence body for one attempt of one run. `now` is the time the age limit is measured from.
 * `ghBinary` is the gh executable; the default looks it up on PATH.
 */
export function collectCiBundle(
  policy: CiPolicy,
  run: number,
  attempt: number,
  now: number,
  ghBinary: string = 'gh',
): CiBundleBody {
  const gh: GhGet = (endpoint) => ghApi(ghBinary, endpoint);
  const repo = `repos/${policy.repository}`;
  const attemptPath = `${repo}/actions/runs/${run}/attempts/${attempt}`;
  const attemptRun = asRecord(gh(attemptPath), 'the run attempt');
  checkAttempt(attemptRun, policy, attempt);
  const jobList = listJobs(attemptPath, gh);
  const completedAt = attemptCompletedAt(jobList);
  if (now - Date.parse(completedAt) > CI_POLICY_LIMITS.maxResultAgeMs) refuse('the run completed more than 7 days ago');
  const jobs = collectJobs(policy, jobList);
  const pins = collectPins(policy, repo, gh);
  return {
    v: 1,
    repository: policy.repository,
    repository_id: policy.repositoryId,
    workflow_id: policy.workflowId,
    workflow_path: policy.workflowPath,
    branch: policy.branch,
    commit: policy.commit,
    event: 'push',
    conclusion: 'success',
    completed_at: completedAt,
    run_id: run,
    attempt,
    jobs,
    pins,
  };
}
