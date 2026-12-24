/* global console, process */
// Collects one provider-neutral snapshot of pull requests for a PR program.
// Normalization follows loopx skills/loopx-pr-program (Apache-2.0); the only
// source here is `gh pr list`, one call per repository and requested state.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';
import { SNAPSHOT_SCHEMA } from './diff-snapshot.mjs';

hardenWindowsExeSearch();

export const GH_JSON_FIELDS = 'number,title,state,isDraft,baseRefName,headRefOid,reviewDecision,statusCheckRollup,updatedAt,url';

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const STATES = new Set(['open', 'merged', 'closed']);
const CHECK_PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const CHECK_FAILED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE', 'ERROR']);

export function ghRun(argv) {
  return new Promise((resolve, reject) => {
    execFile('gh', argv, { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const firstLine = String(stderr).split('\n').find((line) => line.trim()) ?? error.message;
        reject(new Error(`gh ${argv.slice(0, 2).join(' ')} failed: ${firstLine.trim()}`));
        return;
      }
      resolve(stdout);
    });
  });
}

export function normalizeState(value) {
  switch (String(value ?? '').toUpperCase()) {
    case 'OPEN': return 'open';
    case 'MERGED': return 'merged';
    case 'CLOSED': return 'closed';
    default: return 'unknown';
  }
}

function checkVerdict(item) {
  if (typeof item?.state === 'string') {
    const state = item.state.toUpperCase();
    if (state === 'SUCCESS') return 'passed';
    if (state === 'FAILURE' || state === 'ERROR') return 'failed';
    return state === 'PENDING' || state === 'EXPECTED' ? 'pending' : 'unknown';
  }
  const status = String(item?.status ?? '').toUpperCase();
  if (status !== 'COMPLETED') return status ? 'pending' : 'unknown';
  const conclusion = String(item?.conclusion ?? '').toUpperCase();
  if (CHECK_PASSED.has(conclusion)) return 'passed';
  if (CHECK_FAILED.has(conclusion)) return 'failed';
  return 'unknown';
}

export function normalizeChecks(rollup) {
  if (!Array.isArray(rollup) || rollup.length === 0) return 'unknown';
  const verdicts = new Set(rollup.map(checkVerdict));
  if (verdicts.has('failed')) return 'failed';
  if (verdicts.has('pending')) return 'pending';
  if (verdicts.has('unknown')) return 'unknown';
  return 'passed';
}

export function normalizeReview(value) {
  switch (String(value ?? '').toUpperCase()) {
    case 'APPROVED': return 'approved';
    case 'CHANGES_REQUESTED': return 'changes_requested';
    case 'REVIEW_REQUIRED': return 'pending';
    default: return 'unknown';
  }
}

export function normalizePriority(value) {
  const priority = String(value ?? '').toUpperCase();
  return priority === 'P0' || priority === 'P1' || priority === 'P2' ? priority : 'unclassified';
}

export function normalizeRow(repo, raw, priorities) {
  const ref = `${repo}#${raw.number}`;
  return {
    ref,
    repo,
    number: raw.number,
    url: raw.url ?? null,
    title: raw.title ?? '',
    state: normalizeState(raw.state),
    draft: raw.isDraft === true,
    target_branch: raw.baseRefName ?? null,
    head_sha: raw.headRefOid ?? null,
    updated_at: raw.updatedAt ?? null,
    checks: normalizeChecks(raw.statusCheckRollup),
    review: normalizeReview(raw.reviewDecision),
    priority: normalizePriority(priorities[ref]),
  };
}

export function scopeFingerprint(scope) {
  const encoded = JSON.stringify([scope.repositories, scope.author, scope.states, scope.since, scope.limit]);
  return createHash('sha256').update(encoded).digest('hex');
}

export async function collect({
  run = ghRun,
  repos,
  author = null,
  states = ['open'],
  since = null,
  limit = 200,
  priorities = {},
  now = new Date(),
}) {
  if (!Array.isArray(repos) || repos.length === 0) throw new Error('repos must be a non-empty array');
  for (const repo of repos) {
    if (!REPO_PATTERN.test(repo)) throw new Error(`invalid repository: ${repo}`);
  }
  for (const state of states) {
    if (!STATES.has(state)) throw new Error(`invalid state: ${state}`);
  }
  if (!Number.isInteger(limit) || limit < 1) throw new Error('limit must be a positive integer');
  const sinceMs = since === null ? null : Date.parse(since);
  if (since !== null && Number.isNaN(sinceMs)) throw new Error('since must be an ISO date');

  const scope = {
    repositories: [...new Set(repos)].sort(),
    author,
    states: [...new Set(states)].sort(),
    since,
    limit,
  };
  const perRepo = [];
  const rows = new Map();
  for (const repo of scope.repositories) {
    // gh filters by --state on its side, so closed history never uses up --limit of an open scope.
    for (const state of scope.states) {
      const argv = ['pr', 'list', '--repo', repo, '--state', state, '--limit', String(limit), '--json', GH_JSON_FIELDS];
      if (author) argv.push('--author', author);
      const raw = JSON.parse(await run(argv));
      if (!Array.isArray(raw)) throw new Error(`gh returned no list for ${repo}`);
      perRepo.push({ repo, state, fetched: raw.length, complete: raw.length < limit });
      for (const item of raw) {
        if (!Number.isInteger(item?.number)) throw new Error(`gh returned a row without a number for ${repo}`);
        const row = normalizeRow(repo, item, priorities);
        if (!scope.states.includes(row.state)) continue;
        if (sinceMs !== null && (row.updated_at === null || Date.parse(row.updated_at) < sinceMs)) continue;
        // A PR that changed state between two listings is kept once, with the later observation.
        rows.set(row.ref, row);
      }
    }
  }
  const sorted = [...rows.values()].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  return {
    schema_version: SNAPSHOT_SCHEMA,
    generated_at: now.toISOString(),
    fingerprint: scopeFingerprint(scope),
    scope,
    result_completeness: { complete: perRepo.every((entry) => entry.complete), per_repo: perRepo },
    rows: sorted,
  };
}

function splitList(value) {
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repos: { type: 'string' },
      author: { type: 'string' },
      states: { type: 'string' },
      since: { type: 'string' },
      limit: { type: 'string' },
      priorities: { type: 'string' },
    },
    strict: true,
  });
  if (!values.repos) throw new Error('--repos owner/name[,owner/name] is required');
  const priorities = values.priorities ? JSON.parse(readFileSync(values.priorities, 'utf8')) : {};
  if (typeof priorities !== 'object' || priorities === null || Array.isArray(priorities)) {
    throw new Error('--priorities must point to a JSON object');
  }
  const snapshot = await collect({
    repos: splitList(values.repos),
    author: values.author ?? null,
    states: values.states ? splitList(values.states) : ['open'],
    since: values.since ?? null,
    limit: values.limit === undefined ? 200 : Number(values.limit),
    priorities,
  });
  process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
