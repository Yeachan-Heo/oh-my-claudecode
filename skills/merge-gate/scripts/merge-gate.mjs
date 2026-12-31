/* global console, process */
// Merge gate: decides whether a pull request may be merged, and merges it only with --execute and OMC_PR_MERGE=1.
// Exports: decide({ run, ledger, config, args }) -> { decision: 'merge_ok' | 'hold', reasons, head_sha, method, base }
//          main(argv, deps) -> exit code. `run(file, args)` returns { code, stdout, stderr }; `ledger` is an array of rows.
// Exit codes: 0 merge_ok (or merged), 1 hold or a failed merge, 2 usage or the gate cannot run, 3 --execute without OMC_PR_MERGE=1.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isProtectedPath } from '../../../scripts/lib/pr-protected-paths.mjs';
import { normalizeChecks } from '../../pr-program/scripts/collect-snapshot.mjs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

// A decision review carries this marker and a `base: <sha>` line; a review without it is a reviewer's own review.
export const GATE_MARKER = 'omc-merge-gate';
const MERGE_METHODS = new Set(['squash', 'merge', 'rebase']);
// The association narrows who is asked for permission; the permission endpoint decides whether they can write.
const WRITE_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const WRITE_PERMISSIONS = new Set(['write', 'maintain', 'admin']);
// Writers' reviews that count as a reviewer's review when they approve or comment.
const REVIEW_STATES_COUNTED = new Set(['APPROVED', 'COMMENTED']);
// The states that replace an earlier one: the newest of them per writer says whether changes are still requested.
const REVIEW_STATES_DECIDING = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);
// The ledger vocabulary minus the blocking verdicts 'verifier-blocked' and 'verifier-failed'; a word outside it does not pass.
const PASSING_VERDICTS = new Set(['live-ui-verified', 'unit-test-verified', 'type-check-only', 'enforcement-verified', 'formally-verified']);
const CONFIG_PATH = '.omc/merge-gate.json';
const PAGE_SIZE = 100;
const FILES_MAX_PAGES = 30; // GitHub lists at most 3000 changed files
const REVIEWS_MAX_PAGES = 30;
const THREADS_QUERY = 'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) '
  + '{ pullRequest(number: $number) { reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { isResolved } } } } }';
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
// Written by the standalone installer beside the copied helpers: { "packageRoot": "<the installed OMC package>" }.
const PACKAGE_ROOT_RECORD = fileURLToPath(new URL('../../../scripts/lib/omc-package-root.json', import.meta.url));

/** The package root the installer recorded, when its built gate modules are there; null otherwise. */
function recordedPackageRoot() {
  try {
    const root = JSON.parse(readFileSync(PACKAGE_ROOT_RECORD, 'utf8')).packageRoot;
    return typeof root === 'string' && existsSync(join(root, 'dist', 'lib', 'worktree-paths.js')) ? root : null;
  } catch {
    return null;
  }
}

// The built package this gate runs from: the plugin itself, or in a standalone install the package the installer recorded.
const PACKAGE_ROOT = existsSync(join(PLUGIN_ROOT, 'dist')) ? PLUGIN_ROOT : (recordedPackageRoot() ?? PLUGIN_ROOT);
// The omc command of this package, run by the node binary that runs the gate: no PATH lookup and no .cmd shim on Windows.
const OMC_CLI = join(PACKAGE_ROOT, 'bin', 'oh-my-claudecode.js');

function parseJson(reply, what) {
  if (reply.code !== 0) throw new Error(`${what} failed (exit ${reply.code}): ${reply.stderr ?? ''}`.trim());
  return JSON.parse(reply.stdout);
}

function parseVerdict(stdout) {
  try {
    const verdict = JSON.parse(stdout).verdict;
    return typeof verdict === 'string' ? verdict : 'unknown';
  } catch {
    return 'unknown';
  }
}

// The status checks of a head: each check named under its verdict, and the state of all of them together. An empty list is
// `none`; a check's verdict is the collector's verdict for a list of that one check.
function checksOf(rollup) {
  const items = Array.isArray(rollup) ? rollup : [];
  const named = { failed: [], pending: [], unknown: [] };
  for (const item of items) {
    const verdict = normalizeChecks([item]);
    if (verdict !== 'passed') named[verdict].push(String(item?.name ?? item?.context ?? ''));
  }
  const state = items.length === 0 ? 'none' : normalizeChecks(items);
  return { state, ...named };
}

// A glob with `*` (one path segment), `**` (any depth, with `**\/` also matching none) and `?`.
function globToRegExp(glob) {
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i];
    if (char === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        source += '(?:.*/)?';
        i += 2;
      } else {
        source += '.*';
        i += 1;
      }
    } else if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

// The paths of the pull request against config.protectedPaths when that list is set (an empty list protects nothing);
// without it, the authority surface that pr-safety-precheck classifies. The config file is always protected: the gate
// reads it from the working tree, which is the pull request head, so the pull request must not change its own rules.
function touchesProtectedSurface(files, protectedPaths) {
  if (files.includes(CONFIG_PATH)) return true;
  if (protectedPaths === undefined) return files.some((path) => isProtectedPath(path));
  const patterns = protectedPaths.map(globToRegExp);
  return files.some((path) => patterns.some((pattern) => pattern.test(path)));
}

// The changed files of the pull request, page by page. A rename lists its previous path too, so a file moved out of a
// protected path is seen. `truncated` is true when the page limit was reached and the list may be cut.
function changedFiles(run, owner, name, pr) {
  const { items, truncated } = listAll(run, `repos/${owner}/${name}/pulls/${pr}/files`, 'gh api pull request files', FILES_MAX_PAGES);
  const files = [];
  for (const file of items) {
    files.push(file.filename);
    if (file.previous_filename) files.push(file.previous_filename);
  }
  return { files, truncated };
}

// Every page of a REST list, PAGE_SIZE items at a time, up to maxPages. `truncated` is true when the page limit was reached.
function listAll(run, path, what, maxPages) {
  const items = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const batch = parseJson(run('gh', ['api', `${path}?per_page=${PAGE_SIZE}&page=${page}`]), what);
    items.push(...batch);
    if (batch.length < PAGE_SIZE) return { items, truncated: false };
  }
  return { items, truncated: true };
}

// Whether a login has write, maintain or admin permission on the repository. A 404 is a certain no: the login is not a
// collaborator of the repository. Any other failed or unreadable answer is unknown: the login goes into `unknown`, the
// gate holds on it, and the review of that login still counts nowhere, so no rule is decided by a guess.
function hasWriteAccess(run, owner, name, unknown) {
  const cache = new Map();
  return (login) => {
    if (!cache.has(login)) {
      const reply = run('gh', ['api', `repos/${owner}/${name}/collaborators/${login}/permission`]);
      let permission;
      if (reply.code === 0) {
        try {
          permission = JSON.parse(reply.stdout).permission;
        } catch {
          permission = undefined;
        }
        if (typeof permission !== 'string') unknown.add(login);
      } else if (/HTTP 404\b/.test(reply.stderr ?? '')) {
        permission = undefined;
      } else {
        unknown.add(login);
      }
      cache.set(login, WRITE_PERMISSIONS.has(permission));
    }
    return cache.get(login);
  };
}

// The repository id that stacked-delivery writes into the verification receipts of this checkout: the git common directory.
// Git before 2.31 has no --path-format and prints a path relative to the directory it ran in, which is this process's directory.
function repositoryIdOf(run) {
  const reply = run('git', ['rev-parse', '--git-common-dir']);
  if (reply.code !== 0) throw new Error(`git rev-parse --git-common-dir failed (exit ${reply.code}): ${reply.stderr ?? ''}`.trim());
  return `git-common-dir:${realpathSync(resolve(process.cwd(), reply.stdout.trim()))}`;
}

export function decide({ run, ledger, config = {}, args }) {
  const pr = String(args.pr);
  // The checks are read and shown with --checks, and always with requireChecks, which also holds the merge on them.
  const showChecks = args.checks === true || config.requireChecks === true;
  const viewFields = 'headRefOid,baseRefOid,baseRefName,headRefName,state,mergeable,reviewDecision,author';
  const view = parseJson(
    run('gh', ['pr', 'view', pr, '--json', showChecks ? `${viewFields},statusCheckRollup` : viewFields]),
    'gh pr view',
  );
  const headSha = view.headRefOid;
  const local = run('git', ['rev-parse', 'HEAD']);
  // The owner override covers only the `mergeable` state (conflicts), never the review, the verification, the threads or the checks.
  // --admin is passed to gh, which bypasses branch protection; the gate reads the checks only with --checks or requireChecks.
  const overrides = args.admin === true && args.ownerRequested === true;
  const reasons = [];

  if (local.code !== 0 || local.stdout.trim() !== headSha) reasons.push('head_mismatch');
  if (view.state !== 'OPEN') reasons.push('not_open');
  if (view.mergeable !== 'MERGEABLE' && !overrides) reasons.push('not_mergeable');
  const checks = showChecks ? checksOf(view.statusCheckRollup) : null;
  if (config.requireChecks === true && checks.state !== 'passed') reasons.push(`ci_${checks.state}`);

  const repo = parseJson(run('gh', ['repo', 'view', '--json', 'owner,name']), 'gh repo view');
  const owner = repo.owner.login;
  const name = repo.name;

  const unknownPermissions = new Set();
  const hasWrite = hasWriteAccess(run, owner, name, unknownPermissions);
  const isWriter = (review) => WRITE_ASSOCIATIONS.has(review.author_association)
    && review.user?.login !== undefined && hasWrite(review.user.login);
  const reviews = listAll(run, `repos/${owner}/${name}/pulls/${pr}/reviews`, 'gh api reviews', REVIEWS_MAX_PAGES);
  if (reviews.truncated) reasons.push('reviews_truncated');
  const onHead = reviews.items.filter((review) => review.commit_id === headSha);
  // A gate decision is a marked review by someone with write access.
  const isGateReview = (review) => isWriter(review) && String(review.body ?? '').includes(GATE_MARKER);
  const gateReviews = onHead.filter(isGateReview);
  // A reviewer's review: not a gate decision, by someone with write access other than the pull request author,
  // approved or commented (a dismissed review does not count).
  const reviewerReviews = onHead.filter((review) => !isGateReview(review)
    && REVIEW_STATES_COUNTED.has(review.state)
    && isWriter(review) && review.user.login !== view.author?.login);
  if (reviewerReviews.length === 0) reasons.push('no_review_on_head');
  // The newest state review of each writer on this head decides: a later approval or dismissal replaces a request for changes.
  const newestState = new Map();
  for (const review of onHead) {
    if (REVIEW_STATES_DECIDING.has(review.state) && isWriter(review)) newestState.set(review.user.login, review);
  }
  const requestsChanges = [...newestState.values()].some((review) => review.state === 'CHANGES_REQUESTED');
  if (view.reviewDecision === 'CHANGES_REQUESTED' || requestsChanges) reasons.push('changes_requested');
  // A writer whose permission could not be read may be the one who decides a rule: the gate holds until the lookup answers.
  if (unknownPermissions.size > 0) reasons.push('permission_unknown');
  const lastGate = gateReviews.at(-1);
  const recordedBase = lastGate ? /base: ([0-9a-f]{40})/.exec(lastGate.body)?.[1] : undefined;
  if (recordedBase !== undefined && recordedBase !== view.baseRefOid) reasons.push('base_moved');

  // The rows of this pull request (its number or its head branch) and the receipts of this repository (its id).
  const repositoryId = repositoryIdOf(run);
  const rows = ledger.filter((row) => row.sha === headSha
    && (String(row.ref) === pr || (view.headRefName !== undefined && row.ref === view.headRefName) || row.ref === repositoryId));
  const latest = rows.at(-1);
  if (latest === undefined || !PASSING_VERDICTS.has(latest.verdict)) reasons.push('no_verification');

  if (config.env?.OMC_DELIVERY_CHECK_COMMAND) {
    const check = run(process.execPath, [OMC_CLI, 'delivery', 'check', '--stage', 'merge', '--json']);
    const verdict = parseVerdict(check.stdout);
    if (check.code !== 0 || verdict !== 'accepted') reasons.push(`delivery_check_${verdict}`);
  }

  const threads = parseJson(
    run('gh', ['api', 'graphql', '-f', `query=${THREADS_QUERY}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${pr}`]),
    'gh api graphql',
  ).data.repository.pullRequest.reviewThreads;
  if (threads.pageInfo.hasNextPage || threads.nodes.some((node) => !node.isResolved)) reasons.push('unresolved_threads');

  if (args.maintainerAuthorized !== true) {
    const { files, truncated } = changedFiles(run, owner, name, pr);
    if (truncated) reasons.push('files_truncated');
    if (touchesProtectedSurface(files, config.protectedPaths)) reasons.push('protected_surface');
  }

  return {
    decision: reasons.length === 0 ? 'merge_ok' : 'hold',
    reasons,
    head_sha: headSha,
    method: config.mergeMethod ?? 'squash',
    base: view.baseRefName,
    ...(checks ? { checks } : {}),
  };
}

function parseArgs(argv) {
  const parsed = { pr: '', execute: false, admin: false, ownerRequested: false, maintainerAuthorized: false, checks: false };
  for (const arg of argv) {
    if (arg === '--execute') parsed.execute = true;
    else if (arg === '--admin') parsed.admin = true;
    else if (arg === '--owner-requested') parsed.ownerRequested = true;
    else if (arg === '--maintainer-authorized') parsed.maintainerAuthorized = true;
    else if (arg === '--checks') parsed.checks = true;
    else if (/^\d+$/.test(arg) && parsed.pr === '') parsed.pr = arg;
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (parsed.pr === '') {
    throw new Error('Usage: merge-gate.mjs <pr> [--execute] [--admin --owner-requested] [--maintainer-authorized] [--checks]');
  }
  return parsed;
}

// The top of the working tree the gate runs in: .omc/merge-gate.json is read from there, whatever directory it was started in.
function repoRoot(run) {
  const reply = run('git', ['rev-parse', '--show-toplevel']);
  if (reply.code !== 0) throw new Error(`git rev-parse --show-toplevel failed (exit ${reply.code}): ${reply.stderr ?? ''}`.trim());
  return reply.stdout.trim();
}

// .omc/merge-gate.json of the repository root: optional protectedPaths (glob list), mergeMethod and requireChecks (boolean).
// The project's own .omc directory (getProjectOmcDir in the built plugin), not the state root.
async function loadConfig(root) {
  const api = await import(pathToFileURL(join(PACKAGE_ROOT, 'dist/lib/worktree-paths.js')).href);
  const path = join(api.getProjectOmcDir(root), 'merge-gate.json');
  if (!existsSync(path)) return {};
  const config = JSON.parse(readFileSync(path, 'utf8'));
  if (config.mergeMethod !== undefined && !MERGE_METHODS.has(config.mergeMethod)) {
    throw new Error(`.omc/merge-gate.json: mergeMethod must be one of ${[...MERGE_METHODS].join(', ')}`);
  }
  if (config.protectedPaths !== undefined
    && !(Array.isArray(config.protectedPaths) && config.protectedPaths.every((item) => typeof item === 'string'))) {
    throw new Error('.omc/merge-gate.json: protectedPaths must be a list of strings');
  }
  if (config.requireChecks !== undefined && typeof config.requireChecks !== 'boolean') {
    throw new Error('.omc/merge-gate.json: requireChecks must be true or false');
  }
  return config;
}

// The verification ledger of this project, read from the built package. Only the rows are needed by decide().
async function loadLedger() {
  const api = await import(pathToFileURL(join(PACKAGE_ROOT, 'dist/features/verification-ledger/index.js')).href);
  return api.readLedger(api.defaultLedgerPath());
}

function runCommand(file, args) {
  const result = spawnSync(file, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error) return { code: 127, stdout: '', stderr: result.error.message };
  return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export async function main(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const run = deps.run ?? runCommand;
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  if (parsed.admin && !parsed.ownerRequested) {
    console.error('--admin needs --owner-requested: the owner asks for the override in the same command.');
    return 2;
  }
  if (parsed.execute && env.OMC_PR_MERGE !== '1') {
    console.error('--execute needs OMC_PR_MERGE=1. Nothing was merged.');
    return 3;
  }

  let config;
  let ledger;
  try {
    config = deps.config ?? await loadConfig(repoRoot(run));
    ledger = deps.ledger ?? await loadLedger();
  } catch (error) {
    console.error(error.message);
    return 2;
  }

  let result;
  try {
    result = decide({
      run,
      ledger,
      config: { env, protectedPaths: config.protectedPaths, mergeMethod: config.mergeMethod, requireChecks: config.requireChecks },
      args: parsed,
    });
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  console.log(JSON.stringify(result, null, 2));
  if (!parsed.execute) return result.decision === 'merge_ok' ? 0 : 1;
  if (result.decision !== 'merge_ok') return 1;

  const mergeArgs = ['pr', 'merge', parsed.pr, '--match-head-commit', result.head_sha, `--${result.method}`];
  if (parsed.admin) mergeArgs.push('--admin');
  const merged = run('gh', mergeArgs);
  if (merged.code !== 0) {
    console.error(`gh pr merge failed (exit ${merged.code}): ${merged.stderr ?? ''}`.trim());
    return 1;
  }
  const base = result.base;
  console.log(`Merged. The base branch is not synchronized; run these yourself:\n`
    + `  git fetch origin ${base}\n  git switch ${base}\n  git merge --ff-only origin/${base}`);
  return 0;
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
