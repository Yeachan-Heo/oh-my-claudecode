/* global console, process */
// Merge gate: decides whether a pull request may be merged, and merges it only with --execute and OMC_PR_MERGE=1.
// Exports: decide({ run, ledger, config, args }) -> { decision: 'merge_ok' | 'hold', reasons, head_sha, method }
//          main(argv, deps) -> exit code. `run(file, args)` returns { code, stdout, stderr }; `ledger` is an array of rows.
// Exit codes: 0 merge_ok (or merged), 1 hold or a failed merge, 2 usage or the gate cannot run, 3 --execute without OMC_PR_MERGE=1.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isProtectedPath } from '../../../scripts/pr-safety-precheck.mjs';

// A decision review carries this marker and a `base: <sha>` line; a review without it is a reviewer's own review.
export const GATE_MARKER = 'omc-merge-gate';
const MERGE_METHODS = new Set(['squash', 'merge', 'rebase']);
const BLOCKING_VERDICTS = new Set(['verifier-blocked', 'verifier-failed']);
const THREADS_QUERY = 'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) '
  + '{ pullRequest(number: $number) { reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { isResolved } } } } }';
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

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
// without it, the authority surface that pr-safety-precheck classifies.
function touchesProtectedSurface(files, protectedPaths) {
  if (protectedPaths === undefined) return files.some((path) => isProtectedPath(path));
  const patterns = protectedPaths.map(globToRegExp);
  return files.some((path) => patterns.some((pattern) => pattern.test(path)));
}

export function decide({ run, ledger, config = {}, args }) {
  const pr = String(args.pr);
  const view = parseJson(
    run('gh', ['pr', 'view', pr, '--json', 'headRefOid,baseRefOid,headRefName,state,mergeable,reviewDecision,files']),
    'gh pr view',
  );
  const headSha = view.headRefOid;
  const local = run('git', ['rev-parse', 'HEAD']);
  // The owner override covers only GitHub's own readiness (branch protection shows up as not mergeable), never the review,
  // the verification or the review threads.
  const overrides = args.admin === true && args.ownerRequested === true;
  const reasons = [];

  if (local.code !== 0 || local.stdout.trim() !== headSha) reasons.push('head_mismatch');
  if (view.state !== 'OPEN') reasons.push('not_open');
  if (view.mergeable !== 'MERGEABLE' && !overrides) reasons.push('not_mergeable');
  if (view.reviewDecision === 'CHANGES_REQUESTED') reasons.push('changes_requested');

  const repo = parseJson(run('gh', ['repo', 'view', '--json', 'owner,name']), 'gh repo view');
  const owner = repo.owner.login;
  const name = repo.name;

  const reviews = parseJson(run('gh', ['api', `repos/${owner}/${name}/pulls/${pr}/reviews?per_page=100`]), 'gh api reviews');
  const onHead = reviews.filter((review) => review.commit_id === headSha);
  const gateReviews = onHead.filter((review) => String(review.body ?? '').includes(GATE_MARKER));
  if (!onHead.some((review) => !gateReviews.includes(review))) reasons.push('no_review_on_head');
  const lastGate = gateReviews.at(-1);
  const recordedBase = lastGate ? /base: ([0-9a-f]{40})/.exec(lastGate.body)?.[1] : undefined;
  if (recordedBase !== undefined && recordedBase !== view.baseRefOid) reasons.push('base_moved');

  const rows = ledger.filter((row) => row.sha === headSha
    && (String(row.ref) === pr || (view.headRefName !== undefined && row.ref === view.headRefName)));
  const latest = rows.at(-1);
  if (latest === undefined || BLOCKING_VERDICTS.has(latest.verdict)) reasons.push('no_verification');

  if (config.env?.OMC_DELIVERY_CHECK_COMMAND) {
    const check = run('omc', ['delivery', 'check', '--stage', 'merge', '--json']);
    const verdict = parseVerdict(check.stdout);
    if (check.code !== 0 || verdict !== 'accepted') reasons.push(`delivery_check_${verdict}`);
  }

  const threads = parseJson(
    run('gh', ['api', 'graphql', '-f', `query=${THREADS_QUERY}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${pr}`]),
    'gh api graphql',
  ).data.repository.pullRequest.reviewThreads;
  if (threads.pageInfo.hasNextPage || threads.nodes.some((node) => !node.isResolved)) reasons.push('unresolved_threads');

  if (args.maintainerAuthorized !== true) {
    const files = (view.files ?? []).map((file) => (typeof file === 'string' ? file : file.path));
    if (touchesProtectedSurface(files, config.protectedPaths)) reasons.push('protected_surface');
  }

  return {
    decision: reasons.length === 0 ? 'merge_ok' : 'hold',
    reasons,
    head_sha: headSha,
    method: config.mergeMethod ?? 'squash',
  };
}

function parseArgs(argv) {
  const parsed = { pr: '', execute: false, admin: false, ownerRequested: false, maintainerAuthorized: false };
  for (const arg of argv) {
    if (arg === '--execute') parsed.execute = true;
    else if (arg === '--admin') parsed.admin = true;
    else if (arg === '--owner-requested') parsed.ownerRequested = true;
    else if (arg === '--maintainer-authorized') parsed.maintainerAuthorized = true;
    else if (/^\d+$/.test(arg) && parsed.pr === '') parsed.pr = arg;
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (parsed.pr === '') {
    throw new Error('Usage: merge-gate.mjs <pr> [--execute] [--admin --owner-requested] [--maintainer-authorized]');
  }
  return parsed;
}

// .omc/merge-gate.json in the repository: optional protectedPaths (glob list), mergeMethod and defaultBranch.
function loadConfig(cwd) {
  const path = join(cwd, '.omc', 'merge-gate.json');
  if (!existsSync(path)) return {};
  const config = JSON.parse(readFileSync(path, 'utf8'));
  if (config.mergeMethod !== undefined && !MERGE_METHODS.has(config.mergeMethod)) {
    throw new Error(`.omc/merge-gate.json: mergeMethod must be one of ${[...MERGE_METHODS].join(', ')}`);
  }
  if (config.protectedPaths !== undefined
    && !(Array.isArray(config.protectedPaths) && config.protectedPaths.every((item) => typeof item === 'string'))) {
    throw new Error('.omc/merge-gate.json: protectedPaths must be a list of strings');
  }
  return config;
}

// The verification ledger of this project, read from the built plugin. Only the rows are needed by decide().
async function loadLedger() {
  const api = await import(pathToFileURL(join(PLUGIN_ROOT, 'dist/features/verification-ledger/index.js')).href);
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
    config = deps.config ?? loadConfig(process.cwd());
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
      config: { env, protectedPaths: config.protectedPaths, mergeMethod: config.mergeMethod },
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
  const branch = config.defaultBranch ?? 'main';
  console.log(`Merged. The default branch is not synchronized; run these yourself:\n`
    + `  git fetch origin ${branch}\n  git switch ${branch}\n  git merge --ff-only origin/${branch}`);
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
