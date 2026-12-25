/**
 * `prepare`: pins a PR round on the host. It reads the PR head through gh, checks the execution approval
 * (host, vm and microvm need one; container does not; waived needs a reason and no approval), clones the PR head into the round, snapshots the comment ids,
 * and writes context.json with the executionApproval object. The digest of context.json is returned so the
 * checker and the publisher can compare the host-held copy with the artifacts.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { assertRepo, ghApiJson, runGh } from './gh.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { ensureWatchState, loadWatchState, registerRound, releaseWatch, type WatchState } from './watch.js';

export const EXECUTION_MODES = ['container', 'vm', 'microvm', 'host', 'waived'] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export interface PrepareOptions {
  pr: number;
  repo: string;
  execution: ExecutionMode;
  /** Host-side maintainer decision that the PR head may run on this machine. */
  trustPrHead?: boolean;
  /** Permalink of an approval comment: `https://github.com/<repo>/pull/<n>#issuecomment-<id>`. */
  approval?: string;
  /** Why no host or vm approval is needed; required for waived, where no PR code runs on the host. */
  reason?: string;
  /** Where context.json is written. */
  contextOut: string;
  /** Git URL of the repository; defaults to its GitHub URL. */
  cloneUrl?: string;
  omcRoot: string;
  /** Root of the shallow repository cache (`~/.cache/omc-verify/repo-cache` in use). */
  cacheRoot: string;
  /** Register the round with the watch gate before preparing it. */
  watch?: boolean;
  now?: Date;
}

export interface Approval {
  mode: ExecutionMode | 'container';
  source: string;
  basis: string;
  by: string;
  permission: string;
  head: string;
  round: number;
  reason: string;
  approval?: string;
}

export interface PrepareResult {
  roundDir: string;
  context: PrepareContext;
  digest: string;
}

export interface PrepareContext {
  schema: 1;
  repo: string;
  pr: number;
  round: number;
  roundDir: string;
  headSha: string;
  baseSha: string;
  registrationNonce: string;
  /** Non-merge commits of base..head, listed before any PR code runs. */
  productionCommits: string[];
  executionApproval: Approval;
}

const WRITE_PERMISSIONS = ['admin', 'maintain', 'write'];
const MARKER = /<!-- omc-verify-approval mode=(\S+) head=(\S+) round=(\d+) nonce=(\S+) -->/;

export function roundsRoot(omcRoot: string): string {
  return join(omcRoot, 'verify-pr');
}

export function watchStateDir(omcRoot: string): string {
  return join(omcRoot, 'state', 'verify-pr-watch');
}

/**
 * Consent records of host, vm and microvm rounds. They live in the user's global OMC state directory, never in a repository, so no file
 * a PR can write (including its own `.omc`) can place one. Lookup does not depend on the working directory.
 */
export function consentDir(): string {
  return getGlobalOmcStatePath('verify-pr-consent');
}

/** The record of one round, named by the hash of the real path of its directory: a symlink or a /proc/self/cwd alias names the same record. */
export function consentPath(roundDir: string): string {
  return join(consentDir(), `${createHash('sha256').update(realpathSync(roundDir)).digest('hex')}.json`);
}

/** What prepare approved for a host, vm or microvm round: the round, its head, its mode and the approval it rests on. */
export interface RoundConsent {
  schema: 1;
  roundDir: string;
  pr: number;
  round: number;
  headSha: string;
  mode: 'host' | 'vm' | 'microvm';
  approval: Approval;
}

export function writeConsent(consent: RoundConsent): void {
  mkdirSync(consentDir(), { recursive: true });
  writeFileSync(consentPath(consent.roundDir), `${JSON.stringify(consent, null, 2)}\n`);
}

/** The consent record of a round, or undefined when prepare wrote none (container rounds have none). */
export function readConsent(roundDir: string): RoundConsent | undefined {
  const path = consentPath(roundDir);
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, 'utf8')) as RoundConsent;
}

function utcStamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');
}

function git(args: readonly string[]): string {
  return execFileSync('git', [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

interface PrFacts { number: number; state: string; headRefOid: string; baseRefOid: string }

function readPr(pr: number, repo: string): PrFacts {
  return JSON.parse(runGh(['pr', 'view', String(pr), '--repo', repo, '--json', 'number,state,headRefOid,baseRefOid'])) as PrFacts;
}

/** The approval comment must carry the marker for this mode, head, round and nonce, and its author must have write access. */
function checkApprovalPermalink(
  permalink: string,
  repo: string,
  pr: number,
  expected: { mode: ExecutionMode; head: string; round: number; nonce: string },
): { by: string; permission: string } {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)#issuecomment-(\d+)$/.exec(permalink);
  if (!match || match[1] !== repo || Number(match[2]) !== pr) {
    throw new Error(`approval must be a permalink to a comment on ${repo} PR ${pr}`);
  }
  const comment = ghApiJson<{ body: string; user: { login: string }; issue_url?: string }>(`repos/${repo}/issues/comments/${match[3]}`);
  // The permalink names the PR, but the comment may sit on any issue; its own issue_url must be this PR.
  if (!comment.issue_url?.endsWith(`/issues/${pr}`)) throw new Error(`approval comment is not on ${repo} PR ${pr}`);
  const marker = MARKER.exec(comment.body ?? '');
  if (!marker) {
    throw new Error(
      `approval comment has no omc-verify-approval marker; expected <!-- omc-verify-approval mode=${expected.mode} head=${expected.head} round=${expected.round} nonce=${expected.nonce} -->`,
    );
  }
  const [, mode, head, round, nonce] = marker;
  if (mode !== expected.mode || head !== expected.head || Number(round) !== expected.round || nonce !== expected.nonce) {
    throw new Error(
      `approval marker does not match: expected mode=${expected.mode} head=${expected.head} round=${expected.round} nonce=${expected.nonce}`,
    );
  }
  const login = comment.user.login;
  const access = ghApiJson<{ permission: string }>(`repos/${repo}/collaborators/${login}/permission`);
  if (!WRITE_PERMISSIONS.includes(access.permission)) {
    throw new Error(`approval author ${login} has no write permission on ${repo}`);
  }
  return { by: login, permission: access.permission };
}

/** A clone URL is https, a git@ address or an existing local path. Anything else could be read by git as an option or a helper. */
function assertCloneUrl(url: string): void {
  if (/^(https:\/\/|git@)/.test(url) || (isAbsolute(url) && existsSync(url))) return;
  throw new Error(`clone URL must be https://, git@ or an existing local path: ${url}`);
}

/** Fetches the PR head and the PR's base commit. The base moves on the repository, so every round fetches it again. */
function ensureCache(cloneUrl: string, cacheDir: string, pr: number, baseSha: string): void {
  if (!existsSync(cacheDir)) git(['clone', '--bare', '-q', '--', cloneUrl, cacheDir]);
  git(['-C', cacheDir, 'fetch', '-q', '--', cloneUrl, `+refs/pull/${pr}/head:refs/omc/pr/${pr}`]);
  try {
    git(['-C', cacheDir, 'fetch', '-q', '--', cloneUrl, `+${baseSha}:refs/omc/base/${pr}`]);
  } catch {
    throw new Error(`base commit ${baseSha} of PR ${pr} could not be fetched from ${cloneUrl}`);
  }
}

function cloneRound(cacheDir: string, clone: string, pr: number, head: string): void {
  // The clone is PR-writable: with hardlinks its object files would be the cache's files, and a write would reach the cache.
  git(['clone', '-q', '--no-checkout', '--no-hardlinks', cacheDir, clone]);
  git(['-C', clone, 'fetch', '-q', cacheDir, `+refs/omc/pr/${pr}:refs/omc/pr/${pr}`, `+refs/omc/base/${pr}:refs/omc/base/${pr}`]);
  git(['-C', clone, 'checkout', '-q', '--detach', head]);
}

/** Lists base..head of the fresh clone now, so the checker never reads the clone once the PR code can write to it. */
function productionCommits(clone: string, baseSha: string, headSha: string): string[] {
  return git(['--no-replace-objects', '-C', clone, 'log', '--no-merges', '--format=%H', `${baseSha}..${headSha}`])
    .split('\n').filter(Boolean).sort();
}

/** Ids of every issue comment on the PR, in API order. */
export function commentIds(repo: string, pr: number): number[] {
  return runGh(['api', `repos/${repo}/issues/${pr}/comments`, '--paginate', '--jq', '.[].id'])
    .split('\n').filter(Boolean).map(Number);
}

/** Resolves the approval for host, vm and microvm; container rounds get the isolation approval from `start`. */
function resolveApproval(options: PrepareOptions, head: string, round: number, state: WatchState | undefined, repo: string): Approval {
  const { execution, pr, trustPrHead, approval } = options;
  if (execution === 'container') {
    return { mode: 'container', source: 'container-recipe', basis: 'isolation-gate', by: 'omc', permission: 'container', head, round, reason: 'container execution' };
  }
  if (execution === 'waived') {
    const reason = options.reason?.trim();
    if (!reason) throw new Error('waived execution needs --reason: say where the PR code runs instead of the host');
    return { mode: 'waived', source: 'operator-waiver', basis: 'no-host-execution', by: 'omc', permission: 'none', head, round, reason };
  }
  if (trustPrHead) {
    const by = runGh(['api', 'user', '--jq', '.login']).trim();
    const access = ghApiJson<{ permission: string }>(`repos/${repo}/collaborators/${by}/permission`);
    if (!WRITE_PERMISSIONS.includes(access.permission)) throw new Error(`operator ${by} has no write permission on ${repo}`);
    return { mode: execution, source: 'local-trusted-head', basis: 'maintainer-local-run', by, permission: access.permission, head, round, reason: 'trusted head (--trust-pr-head)' };
  }
  if (approval) {
    const nonce = state?.registrationNonce ?? 'none';
    const checked = checkApprovalPermalink(approval, repo, pr, { mode: execution, head, round, nonce });
    return { mode: execution, source: 'comment-approval', basis: 'approval-comment', by: checked.by, permission: checked.permission, head, round, reason: 'approval comment', approval };
  }
  throw new Error(`${execution} execution needs an approval: --approval <permalink> or --trust-pr-head`);
}

/** Pins the PR head into a round directory and writes context.json. */
export function prepareRound(options: PrepareOptions): PrepareResult {
  const repo = assertRepo(options.repo);
  const now = options.now ?? new Date();
  const stateDir = watchStateDir(options.omcRoot);
  const cloneUrl = options.cloneUrl ?? `https://github.com/${repo}.git`;
  assertCloneUrl(cloneUrl);
  // The round number is only taken once the approval is accepted, so a refused round consumes none.
  const pending = options.watch ? ensureWatchState(stateDir, options.pr) : loadWatchState(stateDir, options.pr);
  const round = (pending?.seq ?? 0) + 1;
  // Snapshot before the PR is read and the clone is made, so a comment posted during either is not taken as seen.
  const commentsBefore = commentIds(repo, options.pr);
  const pr = readPr(options.pr, repo);
  if (pr.state !== 'OPEN') throw new Error(`PR ${options.pr} is ${pr.state}, not OPEN`);
  // Approval is checked before any clone or write: a refused round leaves nothing behind.
  const approval = resolveApproval(options, pr.headRefOid, round, pending, repo);
  const registered = options.watch ? registerRound(stateDir, options.pr, pr.headRefOid) : undefined;
  try {
    if (registered && registered.seq !== round) {
      throw new Error(`watch round moved from ${round} to ${registered.seq} during prepare; run prepare again`);
    }
    const roundDir = join(roundsRoot(options.omcRoot), `pr${options.pr}-verify-${utcStamp(now)}`);
    const cacheDir = join(options.cacheRoot, `${repo.replace('/', '__')}.git`);
    mkdirSync(roundDir, { recursive: true });
    mkdirSync(options.cacheRoot, { recursive: true });
    ensureCache(cloneUrl, cacheDir, options.pr, pr.baseRefOid);
    const clone = join(roundDir, 'clone');
    cloneRound(cacheDir, clone, options.pr, pr.headRefOid);
    writeFileSync(join(roundDir, 'comments-before.json'), `${JSON.stringify({ ids: commentsBefore })}\n`);
    const context: PrepareContext = {
      schema: 1,
      repo,
      pr: options.pr,
      round,
      roundDir,
      headSha: pr.headRefOid,
      baseSha: pr.baseRefOid,
      registrationNonce: pending?.registrationNonce ?? 'none',
      productionCommits: productionCommits(clone, pr.baseRefOid, pr.headRefOid),
      executionApproval: approval,
    };
    const contextText = `${JSON.stringify(context, null, 2)}\n`;
    writeFileSync(options.contextOut, contextText);
    if (options.execution !== 'container') {
      writeFileSync(join(roundDir, 'boundary.json'), JSON.stringify(approval));
      // A waived round runs no PR code on this host: it gets no consent record, so exec has nothing to run it with.
      if (options.execution !== 'waived') {
        writeConsent({ schema: 1, roundDir: realpathSync(roundDir), pr: options.pr, round, headSha: pr.headRefOid, mode: options.execution, approval });
      }
    }
    return { roundDir, context, digest: createHash('sha256').update(contextText).digest('hex') };
  } catch (error) {
    // The registration put this head in flight. A round that did not prepare gives it back, so the gate resyncs it.
    if (registered) releaseWatch(stateDir, options.pr);
    throw error;
  }
}
