/**
 * The host side of the remote worker operations that prepare a worker and move its bytes: worker_prepare, storeUpload (bytes the
 * leader sends) and openDownload (bytes the leader reads). A worker lives under remote-workers/<worker_id>/ in the config root.
 * Its files live in the state root of its team, under workers/<worker>/files/in (uploads) and workers/<worker>/files/out (downloads).
 * The repository of the spec is touched only through git, and only when it is on the trusted list. Probing the host is in
 * remote-host-probe.ts; starting the worker is in remote-host-run.ts.
 *
 * A worker of another grant is reported as worker_not_found, as if it did not exist. A refused path throws RemoteError with the code
 * bad_request, and nothing is written for it. Bytes that arrive are staged first and checked against their sha256 before they are
 * placed; a failed operation removes the staged bytes.
 */
import { execFileSync } from 'child_process';
import { copyFileSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from 'fs';
import { dirname, isAbsolute, join } from 'path';
import { GRANT_PATTERN, RemoteError, isTrustedWorkspace } from '../../scripts/lib/remote-runs.mjs';
import { getContract, type CliAgentType } from './model-contract.js';
import { readJsonObjectOrNull, resolveInside, sha256Of, sha256OfFile, writeJsonAtomic } from './remote-files.js';
import {
  REMOTE_BUNDLE_MAX_BYTES,
  REMOTE_FILE_MAX_BYTES,
  REMOTE_WORKER_ID_PATTERN,
  type RemoteWorkerRequestSpec,
} from './remote-protocol.js';
import {
  isWorktreeReady,
  markWorktreeReady,
  remoteWorkerDir,
  requireGrantSpec,
  requireWorkerCeiling,
  stagingPath,
  touchContact,
  withWorkerLock,
  workerBranch,
  workerRef,
  workerStateRoot,
  type StoredWorkerSpec,
} from './remote-host-store.js';
import { validateTeamName } from './team-name.js';

const WORKER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const DIR_MODE = 0o700;

/** The answer to worker_prepare. `reused` is set when the copy of the worker was already there. */
export interface PreparedWorker {
  event: 'prepared';
  worker_id: string;
  branch: string;
  reused?: true;
}

/** The answer to storeUpload: the sha256 of the bytes that were placed. */
export interface StoredUpload {
  event: 'stored';
  sha256: string;
}

/**
 * A download that is open. `file` is the staged copy to send, or null when there are no bytes to send. `done` ends the download:
 * it removes the copy, and when the bytes were sent it keeps the head of a bundle, so that git does not drop its commits.
 */
export interface OpenedDownload {
  file: string | null;
  size: number;
  sha256: string | null;
  head?: string;
  done(sent: boolean): Promise<void>;
}

export interface PrepareRequest {
  grant: unknown;
  worker_id: unknown;
  spec: unknown;
}

export interface UploadRequest {
  grant: unknown;
  worker_id: unknown;
  kind: unknown;
  path?: unknown;
  sha256: unknown;
  staged: string;
}

export interface DownloadRequest {
  grant: unknown;
  worker_id: unknown;
  kind: unknown;
  path?: unknown;
  since?: unknown;
}

/**
 * Creates a worker: its worktree on the base commit and its spec. The same spec again is accepted; a different spec for the same
 * worker is worker_conflict. Nothing is written before the ceiling, the repository and the base commit are checked.
 */
export async function workerPrepare(request: PrepareRequest): Promise<PreparedWorker> {
  const grant = grantOf(request.grant);
  const workerId = workerIdOf(request.worker_id);
  const spec = requestSpecOf(request.spec, workerId);
  const digest = specDigest(spec);
  requireWorkerCeiling();
  requireTrustedRepo(spec.repo);
  const repo = realpathSync(spec.repo);
  const top = gitOrNull(repo, ['rev-parse', '--show-toplevel']);
  if (top === null || realpathSync(top.trim()) !== repo) {
    throw new RemoteError('not_a_git_repository', 'the trusted path is not the root of a git repository');
  }
  return withWorkerLock<PreparedWorker>(workerId, () => {
    const stored = storedSpecOf(workerId, grant);
    if (stored !== null && stored.digest !== digest) {
      throw new RemoteError('worker_conflict', 'this worker was prepared with another spec');
    }
    const dir = remoteWorkerDir(workerId);
    const reused = isWorktreeReady(workerId);
    if (!reused) {
      // A worktree without the ready marker was left by an operation that did not finish. A lock it left behind keeps git from pruning
      // its entry, so the lock is released first; the prune in addWorktree then clears the entry whose directory is gone.
      gitOrNull(repo, ['worktree', 'unlock', join(dir, 'worktree')]);
      rmSync(join(dir, 'worktree'), { recursive: true, force: true });
      addWorktree(repo, workerId, grant, spec.base_commit);
      markWorktreeReady(workerId);
    }
    for (const sub of ['outbox', 'replies']) mkdirSync(join(dir, sub), { recursive: true, mode: DIR_MODE });
    for (const area of ['in', 'out'] as const) mkdirSync(filesDirOf(workerId, spec, area), { recursive: true, mode: DIR_MODE });
    if (stored === null) writeJsonAtomic(join(dir, 'spec.json'), { grant, ...spec, digest });
    touchContact(workerId);
    const result: PreparedWorker = { event: 'prepared', worker_id: workerId, branch: workerBranch(workerId) };
    if (reused) result.reused = true;
    return result;
  });
}

/**
 * Places bytes the leader sent: a bundle of the grant, which worker_prepare reads, or a file under workers/<worker>/files/in.
 * The staged bytes are checked against the sha256 before they move, and a failed upload removes them.
 */
export async function storeUpload(request: UploadRequest): Promise<StoredUpload> {
  try {
    return await placeUpload(request);
  } catch (error) {
    rmSync(request.staged, { force: true });
    throw error;
  }
}

async function placeUpload(request: UploadRequest): Promise<StoredUpload> {
  const grant = grantOf(request.grant);
  const workerId = workerIdOf(request.worker_id);
  const expected = sha256Field(request.sha256);
  const kind = request.kind;
  if (kind !== 'bundle' && kind !== 'file') throw bad('kind must be bundle or file');
  const limit = kind === 'bundle' ? REMOTE_BUNDLE_MAX_BYTES : REMOTE_FILE_MAX_BYTES;
  if (statSync(request.staged).size > limit) {
    throw new RemoteError(kind === 'bundle' ? 'bundle_too_large' : 'file_too_large', 'the upload is larger than the host allows');
  }
  if (sha256OfFile(request.staged) !== expected) throw new RemoteError('hash_mismatch', 'the bytes do not match their sha256');
  return withWorkerLock<StoredUpload>(workerId, () => {
    const dir = remoteWorkerDir(workerId);
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    if (kind === 'bundle') {
      storedSpecOf(workerId, grant);
      renameSync(request.staged, join(dir, `in-${grant}.bundle`));
    } else {
      const spec = requireGrantSpec(workerId, grant);
      const filesIn = requireFilesDir(workerId, spec, 'in');
      const real = resolveInside(filesIn, pathInArea(request.path, spec, 'in'));
      if (existsSync(real) && statSync(real).isDirectory()) throw new RemoteError('not_a_file', 'the path is a directory');
      mkdirSync(dirname(real), { recursive: true, mode: DIR_MODE });
      renameSync(request.staged, real);
    }
    touchContact(workerId);
    return { event: 'stored', sha256: expected };
  });
}

/**
 * Opens the bytes the leader reads: a bundle of the commits of the worker after `since`, or after the base commit when the repository
 * does not know `since`, or a file under workers/<worker>/files/out. A bundle without new commits, and a file that does not exist, have
 * no bytes: `file` and `sha256` are null.
 */
export async function openDownload(request: DownloadRequest): Promise<OpenedDownload> {
  const grant = grantOf(request.grant);
  const workerId = workerIdOf(request.worker_id);
  return withWorkerLock<OpenedDownload>(workerId, () => {
    const spec = requireGrantSpec(workerId, grant);
    touchContact(workerId);
    if (request.kind === 'bundle') return openBundle(workerId, spec, request.since);
    if (request.kind === 'file') return openFile(workerId, spec, request.path);
    throw bad('kind must be bundle or file');
  });
}

/** The spec.json of a worker, or null when the worker has none. A worker of another grant is worker_not_found. */
function storedSpecOf(workerId: string, grant: string): Record<string, unknown> | null {
  const stored = readJsonObjectOrNull(join(remoteWorkerDir(workerId), 'spec.json'), 'worker_state_invalid');
  if (stored !== null && stored.grant !== grant) throw new RemoteError('worker_not_found', 'no worker of this grant has that id');
  return stored;
}

/**
 * Creates the worktree of a worker on its base commit. A branch that is already there is checked out again with the commits it has.
 * Otherwise the bundle of the grant, when there is one, brings the commits first. Nothing is written when the base commit is unknown.
 */
function addWorktree(repo: string, workerId: string, grant: string, baseCommit: string): void {
  const dir = remoteWorkerDir(workerId);
  const worktree = join(dir, 'worktree');
  if (gitOrNull(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${workerBranch(workerId)}`]) !== null) {
    gitOrThrow(repo, ['worktree', 'prune'], 'worktree_failed', 'git could not clear the old worktrees of this repository');
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    gitOrThrow(repo, ['worktree', 'add', worktree, workerBranch(workerId)], 'worktree_failed', 'git could not create the worktree of this worker');
    return;
  }
  const bundle = join(dir, `in-${grant}.bundle`);
  const fetched = existsSync(bundle);
  if (fetched) {
    gitOrThrow(repo, ['fetch', '--no-tags', bundle, `+HEAD:${workerRef(workerId)}`], 'bundle_invalid', 'the bundle of this grant could not be read');
  }
  if (gitOrNull(repo, ['cat-file', '-e', `${baseCommit}^{commit}`]) === null) {
    if (fetched) gitOrNull(repo, ['update-ref', '-d', workerRef(workerId)]);
    throw new RemoteError('repo_unrelated', 'the base commit is neither in this repository nor in the bundle');
  }
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  gitOrThrow(repo, ['worktree', 'add', '-b', workerBranch(workerId), worktree, baseCommit], 'worktree_failed', 'git could not create the worktree of this worker');
  if (fetched) rmSync(bundle, { force: true });
}

function openBundle(workerId: string, spec: StoredWorkerSpec, since: unknown): OpenedDownload {
  requireTrustedRepo(spec.repo);
  const repo = realpathSync(spec.repo);
  const branch = workerBranch(workerId);
  const headText = gitOrNull(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (headText === null) throw new RemoteError('worker_not_prepared', 'the worker has no branch in this repository');
  const head = headText.trim();
  let base = spec.base_commit;
  if (since !== undefined) {
    const sinceCommit = commitField(since);
    if (gitOrNull(repo, ['cat-file', '-e', `${sinceCommit}^{commit}`]) !== null) base = sinceCommit;
  }
  const count = gitOrNull(repo, ['rev-list', '--count', head, `^${base}`]);
  if (count === null) throw new RemoteError('bundle_failed', 'git could not count the commits of this worker');
  if (count.trim() === '0') {
    return { file: null, size: 0, sha256: null, head, done: downloadDone(null, { workerId, repo, head }) };
  }
  const staged = stagingPath();
  try {
    gitOrThrow(repo, ['bundle', 'create', staged, `refs/heads/${branch}`, `^${base}`], 'bundle_failed', 'git could not create the bundle');
    // The branch may have moved after head was read, so the head is the one the bundle holds.
    const bundleHead = bundleHeadOf(repo, staged, branch);
    const size = statSync(staged).size;
    if (size > REMOTE_BUNDLE_MAX_BYTES) throw new RemoteError('bundle_too_large', 'the bundle is larger than the host allows');
    return { file: staged, size, sha256: sha256OfFile(staged), head: bundleHead, done: downloadDone(staged, { workerId, repo, head: bundleHead }) };
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}

function openFile(workerId: string, spec: StoredWorkerSpec, path: unknown): OpenedDownload {
  const filesOut = requireFilesDir(workerId, spec, 'out');
  const real = resolveInside(filesOut, pathInArea(path, spec, 'out'));
  if (!existsSync(real)) return { file: null, size: 0, sha256: null, done: downloadDone(null) };
  const stat = statSync(real);
  if (!stat.isFile()) throw new RemoteError('not_a_file', 'the path is a directory');
  if (stat.size > REMOTE_FILE_MAX_BYTES) throw new RemoteError('file_too_large', 'the file is larger than the host allows');
  const staged = stagingPath();
  try {
    copyFileSync(real, staged);
    return { file: staged, size: statSync(staged).size, sha256: sha256OfFile(staged), done: downloadDone(staged) };
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}

/** The head of the branch as the bundle holds it. */
function bundleHeadOf(repo: string, bundle: string, branch: string): string {
  const ref = `refs/heads/${branch}`;
  const listed = gitOrNull(repo, ['bundle', 'list-heads', bundle, ref]);
  const line = listed?.split('\n').find((entry) => entry.trim().endsWith(` ${ref}`));
  const head = line?.trim().split(' ')[0];
  if (head === undefined || !COMMIT_PATTERN.test(head)) throw new RemoteError('bundle_failed', 'git could not read the head of the bundle');
  return head;
}

interface BundleKeep {
  workerId: string;
  repo: string;
  head: string;
}

function downloadDone(file: string | null, keep?: BundleKeep): OpenedDownload['done'] {
  return async (sent) => {
    if (file !== null) rmSync(file, { force: true });
    if (sent && keep !== undefined) {
      await withWorkerLock(keep.workerId, () => {
        gitOrThrow(keep.repo, ['update-ref', workerRef(keep.workerId), keep.head], 'ref_failed', 'git could not keep the head of the bundle');
      });
    }
  };
}

/** The directory of one area of a worker in its team state: files/in for uploads, files/out for downloads. */
function filesDirOf(workerId: string, spec: { team: string; worker: string }, area: 'in' | 'out'): string {
  return join(workerStateRoot(workerId, spec.team), 'workers', spec.worker, 'files', area);
}

/** The part of a file path after its area prefix, workers/<worker>/files/<area>/. A path outside that area is refused. */
function pathInArea(value: unknown, spec: { worker: string }, area: 'in' | 'out'): string {
  if (typeof value !== 'string') throw bad('path must be a string');
  const prefix = `workers/${spec.worker}/files/${area}/`;
  if (!value.startsWith(prefix)) throw bad(`path must lie under ${prefix}`);
  return value.slice(prefix.length);
}

/**
 * The files directory of an area must be the real directory of the worker under the team state root. A link in its place, or on the way
 * to it, is refused: the paths beneath it would then leave the area.
 */
function requireFilesDir(workerId: string, spec: StoredWorkerSpec, area: 'in' | 'out'): string {
  const dir = filesDirOf(workerId, spec, area);
  if (!existsSync(dir)) throw new RemoteError('worker_not_prepared', 'worker_prepare has not run for this worker');
  const expected = join(realpathSync.native(workerStateRoot(workerId, spec.team)), 'workers', spec.worker, 'files', area);
  if (realpathSync.native(dir) !== expected) throw bad('the files directory of this worker is not a plain directory');
  return dir;
}

/** The repository of a spec is touched only when it is on the trusted list of this host. */
function requireTrustedRepo(repo: string): void {
  if (!isTrustedWorkspace(repo)) throw new RemoteError('workspace_not_trusted', 'the repository is not on the trusted list of this host');
}

function bad(message: string): RemoteError {
  return new RemoteError('bad_request', message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function grantOf(value: unknown): string {
  if (typeof value !== 'string' || !GRANT_PATTERN.test(value)) throw bad('grant is not a grant name');
  return value;
}

function workerIdOf(value: unknown): string {
  if (typeof value !== 'string' || !REMOTE_WORKER_ID_PATTERN.test(value)) throw bad('worker_id is not a remote worker id');
  return value;
}

function sha256Field(value: unknown): string {
  if (typeof value !== 'string' || !SHA256_PATTERN.test(value)) throw bad('sha256 must be a lowercase hex sha256');
  return value;
}

function commitField(value: unknown): string {
  if (typeof value !== 'string' || !COMMIT_PATTERN.test(value)) throw bad('since must be a full commit id');
  return value;
}

function teamOf(value: unknown): string {
  if (typeof value !== 'string') throw bad('spec.team is not a team name');
  try {
    return validateTeamName(value);
  } catch (error) {
    throw bad(error instanceof Error ? error.message : 'spec.team is not a team name');
  }
}

/** The spec the leader sent, with its fields in a fixed order so that its digest is stable. The grant is not part of it. */
function requestSpecOf(value: unknown, workerId: string): RemoteWorkerRequestSpec {
  if (!isPlainObject(value)) throw bad('spec must be an object');
  if ('grant' in value) throw bad('spec must not carry a grant; the host adds the grant of the request');
  const { repo, team, worker, agent, model, effort, role, base_commit, initial_prompt } = value;
  if (typeof repo !== 'string' || !isAbsolute(repo)) throw bad('spec.repo must be an absolute path');
  const teamName = teamOf(team);
  if (typeof worker !== 'string' || !WORKER_NAME_PATTERN.test(worker)) throw bad('spec.worker is not a worker name');
  if (!workerId.startsWith(`${teamName}-${worker}-`)) throw bad('worker_id does not belong to the spec team and worker');
  if (typeof agent !== 'string') throw bad('spec.agent is not an agent type');
  try {
    getContract(agent as CliAgentType);
  } catch {
    throw bad('spec.agent is not an agent type');
  }
  if (!isNullableString(model) || !isNullableString(effort) || !isNullableString(role)) {
    throw bad('spec.model, spec.effort and spec.role must be strings or null');
  }
  if (typeof base_commit !== 'string' || !COMMIT_PATTERN.test(base_commit)) throw bad('spec.base_commit must be a full commit id');
  if (initial_prompt !== undefined && typeof initial_prompt !== 'string') throw bad('spec.initial_prompt must be a string');
  return {
    repo,
    team: teamName,
    worker,
    agent: agent as CliAgentType,
    model,
    effort,
    role,
    base_commit,
    ...(initial_prompt !== undefined ? { initial_prompt } : {}),
  };
}

function specDigest(spec: RemoteWorkerRequestSpec): string {
  return sha256Of(JSON.stringify(spec));
}

function gitOrNull(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  } catch {
    return null;
  }
}

function gitOrThrow(cwd: string, args: string[], code: string, message: string): void {
  if (gitOrNull(cwd, args) === null) throw new RemoteError(code, message);
}
