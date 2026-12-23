#!/usr/bin/env node
/* global process */
/**
 * Reviewer recommendation and review request for one pull request (manual skill pr-reviewers).
 *
 * Ported from loopx (Apache-2.0): the authority order, the CODEOWNERS common subset, the reason
 * codes and the weights come from loopx/capabilities/issue_fix/docs/protocols/issue-fix-reviewer-recommendation-v0.md.
 * The domain history, line blame and the current-user rule come from
 * cline/.clinerules/workflows/find-pr-reviewers.md (Apache-2.0).
 * The request rules come from loopx/capabilities/issue_fix/docs/protocols/issue-fix-reviewer-request-v0.md:
 * excluded identities, one reviewer, a comment only after a confirmed HTTP 403 or 404, and a readback
 * before any success is reported. The code is written for this repository.
 *
 * `plan` reads the local checkout and ranks candidates; it assigns nothing.
 * `request` reads the pull request through gh and writes only with --execute.
 * Both are off unless OMC_PR_REVIEWERS=1. OMC_PR_REVIEWERS_DEEP_HISTORY=1 raises the domain-history cap from 10 to 50.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const ENABLE_ENV = 'OMC_PR_REVIEWERS';
const DEEP_HISTORY_ENV = 'OMC_PR_REVIEWERS_DEEP_HISTORY';
const RECOMMENDATION_SCHEMA = 'omc.reviewer_recommendation.v0';
const REQUEST_SCHEMA = 'omc.reviewer_request.v0';
const PATTERN_SUPPORT = 'common_subset';
const CODEOWNERS_FILES = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'];
const HISTORY_LIMIT = 500;
/** Files ranked per run; a longer change keeps the first ones in path order and reports the cut. */
const MAX_RANKED_FILES = 300;
// Domain commits per author count up to this cap (default 10; DEEP_HISTORY_ENV=1 raises it to 50).
const DOMAIN_HISTORY_CAP = 10;
// Domain and line blame evidence of one author together count at most this much, however many commits or blamed
// lines the author has. Path and module history is not capped, so the level from levelOf() comes before the points.
const HISTORY_EVIDENCE_CAP = 600;
const DEEP_DOMAIN_HISTORY_CAP = 50;
// Line blame runs for at most this many changed files; the run reports the cap in its diagnostics.
const LINE_BLAME_FILE_LIMIT = 50;
// One git call stops after this long, so a very large history cannot hang the plan.
const GIT_TIMEOUT_MS = 120000;
const GH_TIMEOUT_MS = 60 * 1000;
const PR_URL_PATTERN = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/;
const LOGIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38})$/;

// Dominant CODEOWNERS weight, then the maintainer map, then domain history (per commit), path history
// (per changed file), line blame (per blamed line), module history; a fallback contact ranks last.
const WEIGHTS = {
  repository_codeowners_match: 1000,
  repository_declared_primary_contact: 800,
  domain_history: 12,
  changed_path_git_history: 10,
  line_blame: 7,
  module_git_history: 5,
  repository_declared_cross_module_fallback: 1,
};

const OPTIONS = {
  'repo-path': { type: 'string' },
  'base-ref': { type: 'string' },
  'exclude-reviewer': { type: 'string', multiple: true },
  'identity-map-json': { type: 'string' },
  'maintainers-json': { type: 'string' },
  'domain-files': { type: 'string' },
  pr: { type: 'string' },
  execute: { type: 'boolean' },
};

class ReviewerPlanError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.exitCode = exitCode;
  }
}

function usage(message) {
  return new ReviewerPlanError(`${message}; usage: reviewer-plan.mjs plan|request --repo-path <dir> --base-ref <ref> [options]`);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeLogin(value) {
  if (typeof value !== 'string') return null;
  const login = value.trim().replace(/^@/, '').toLowerCase();
  return LOGIN_PATTERN.test(login) ? login : null;
}

function readJsonFile(file, option) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new ReviewerPlanError(`${option}: cannot read the file`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ReviewerPlanError(`${option}: not valid JSON`);
  }
}

function git(repoPath, args) {
  const result = spawnSync('git', ['-C', repoPath, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: GIT_TIMEOUT_MS });
  if (result.error || result.status !== 0) {
    throw new ReviewerPlanError(`git ${args[0]} failed on the checkout`);
  }
  return result.stdout;
}

function gh(args) {
  const result = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: GH_TIMEOUT_MS });
  if (result.error?.code === 'ENOENT') throw new ReviewerPlanError('gh is not available on PATH', 1);
  // A call that timed out or could not run has no status, so no caller reads it as a success.
  return { status: result.error ? null : result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function pullRequestParts(prUrl) {
  const [, owner, repo, number] = /\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(prUrl);
  return { owner, repo, number };
}

// The REST endpoint, not `gh pr edit --add-reviewer`: a REST refusal prints its HTTP status (`gh: <message> (HTTP 403)`), while the
// GraphQL error of the edit prints no status, so a permission refusal would never earn the fallback comment.
function requestReviewerApi(prUrl, login) {
  const { owner, repo, number } = pullRequestParts(prUrl);
  return gh(['api', '--hostname', 'github.com', '-X', 'POST', `repos/${owner}/${repo}/pulls/${number}/requested_reviewers`, '-f', `reviewers[]=${login}`]);
}

/**
 * CODEOWNERS common subset, GitHub semantics: `*` and `**` match every path; a pattern with no
 * slash except a trailing one matches that name at any depth; a pattern with a slash is anchored
 * at the repository root. Any other wildcard, negation or empty segment is unsupported (null).
 */
export function compileCodeownersPattern(pattern) {
  if (pattern === '*' || pattern === '**') return () => true;
  if (pattern.startsWith('!') || /[*?[\]\\]/.test(pattern)) return null;
  const inner = pattern.replace(/\/$/, '');
  const body = inner.replace(/^\//, '');
  if (body === '' || body.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  if (inner.includes('/')) return (file) => file === body || file.startsWith(`${body}/`);
  return (file) => file.split('/').includes(body);
}

/**
 * The CODEOWNERS of the base ref, which is the file GitHub applies, not the copy the change may edit. A change that edits a
 * CODEOWNERS file gets a diagnostic, because the ranking does not use its new owners.
 */
function readCodeowners(repoPath, baseRef, changedFiles) {
  const diagnostics = changedFiles
    .filter((file) => CODEOWNERS_FILES.includes(file))
    .map((path) => ({ code: 'codeowners_changed_by_change', path }));
  const inBase = new Set(git(repoPath, ['ls-tree', '--name-only', baseRef, '--', ...CODEOWNERS_FILES]).split('\n').filter(Boolean));
  const name = CODEOWNERS_FILES.find((candidate) => inBase.has(candidate));
  if (name === undefined) return { rules: [], diagnostics };
  const rules = [];
  git(repoPath, ['show', `${baseRef}:${name}`])
    .split(/\r?\n/)
    .forEach((text, index) => {
      const line = text.trim();
      if (line === '' || line.startsWith('#')) return;
      const [pattern, ...fields] = line.split(/\s+/);
      // A `#` token starts a comment that runs to the end of the line, so it is not an owner.
      const comment = fields.findIndex((field) => field.startsWith('#'));
      const owners = comment === -1 ? fields : fields.slice(0, comment);
      const match = compileCodeownersPattern(pattern);
      if (match === null) {
        diagnostics.push({ code: 'codeowners_pattern_unsupported', line: index + 1 });
        return;
      }
      // An owner that is not a GitHub login (a team, an e-mail address) cannot be ranked; the line keeps its other owners.
      const owned = owners.map((owner) => (owner.startsWith('@') ? normalizeLogin(owner) : null));
      if (owned.includes(null)) diagnostics.push({ code: 'codeowners_owner_unsupported', line: index + 1 });
      rules.push({ match, logins: owned.filter((login) => login !== null) });
    });
  return { rules, diagnostics };
}

// The last matching rule wins, as in CODEOWNERS.
function ownerRule(rules, file) {
  for (let index = rules.length - 1; index >= 0; index -= 1) {
    if (rules[index].match(file)) return rules[index];
  }
  return undefined;
}

function normalizePrefix(prefix) {
  return prefix.replace(/^\.?\/+/, '').replace(/\/+$/, '');
}

/** The most specific route whose prefix names the file or one of its directories. */
export function routeFor(routes, file) {
  let best;
  let bestLength = -1;
  for (const route of routes) {
    const base = normalizePrefix(route.prefix);
    const matches = base === '' || file === base || file.startsWith(`${base}/`);
    if (matches && base.length > bestLength) {
      best = route;
      bestLength = base.length;
    }
  }
  return best;
}

function loadIdentityMap(file) {
  const identities = new Map();
  if (file === undefined) return identities;
  const data = readJsonFile(file, '--identity-map-json');
  if (!isPlainObject(data)) throw new ReviewerPlanError('--identity-map-json must map e-mail addresses to GitHub logins');
  for (const [email, login] of Object.entries(data)) {
    // Bot accounts such as dependabot[bot] are never candidates.
    if (typeof login === 'string' && /\[bot\]$/i.test(login.trim())) continue;
    const normalized = normalizeLogin(login);
    if (normalized === null) throw new ReviewerPlanError('--identity-map-json has an invalid GitHub login');
    identities.set(email.trim().toLowerCase(), normalized);
  }
  return identities;
}

function loginList(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ReviewerPlanError('--maintainers-json reviewer lists must be arrays');
  return value.map((item) => {
    const login = normalizeLogin(item);
    if (login === null) throw new ReviewerPlanError('--maintainers-json has an invalid GitHub login');
    return login;
  });
}

function loadMaintainerRoutes(file) {
  if (file === undefined) return [];
  const data = readJsonFile(file, '--maintainers-json');
  if (!isPlainObject(data) || !Array.isArray(data.routes)) {
    throw new ReviewerPlanError('--maintainers-json must be {"routes": [...]}');
  }
  return data.routes.map((route) => {
    if (!isPlainObject(route) || typeof route.path_prefix !== 'string') {
      throw new ReviewerPlanError('--maintainers-json route needs a string path_prefix');
    }
    return { prefix: normalizePrefix(route.path_prefix), primary: loginList(route.primary), fallback: loginList(route.fallback) };
  });
}

function currentUserEmail(repoPath) {
  const result = spawnSync('git', ['-C', repoPath, 'config', '--get', 'user.email'], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim().toLowerCase() : '';
}

function currentBranch(repoPath) {
  const result = spawnSync('git', ['-C', repoPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

// The checkout is on the base branch when the base ref names it: as the local branch, as refs/heads/<branch>,
// or as the same branch on a remote (origin/main, refs/remotes/origin/main).
function isBaseBranch(repoPath, baseRef, branch) {
  const full = git(repoPath, ['rev-parse', '--symbolic-full-name', baseRef]).trim();
  if (full === `refs/heads/${branch}`) return true;
  const remote = /^refs\/remotes\/[^/]+\/(.+)$/.exec(full);
  return remote !== null && remote[1] === branch;
}

// Blame needs a blob at the merge base: a submodule pointer (mode 160000) or a path the base does not have is skipped.
function isBlobAt(repoPath, rev, file) {
  const entry = git(repoPath, ['ls-tree', '-z', rev, '--', file]).split('\0')[0];
  return /^\d+ blob /.test(entry);
}

// The checkout's git identity is skipped as history evidence (domain, path and blame) only; CODEOWNERS and
// maintainer routes are not filtered by it.
function loginForEmail(email, identities, self) {
  const normalized = email.trim().toLowerCase();
  if (normalized === '' || normalized === self) return undefined;
  return identities.get(normalized);
}

// History is read from the base, so the commits of the change itself are not evidence of familiarity.
function historyLogins(repoPath, baseRef, pathspec, identities, self) {
  const logins = new Set();
  const emails = git(repoPath, ['log', `--max-count=${HISTORY_LIMIT}`, '--format=%aE', baseRef, '--', `:(literal)${pathspec}`]);
  for (const email of emails.split('\n')) {
    const login = loginForEmail(email, identities, self);
    if (login !== undefined) logins.add(login);
  }
  return logins;
}

// Commits by each author that touch any of the domain files, counted once per commit. Only history up to the
// merge base counts, so the commits on the pull request branch (its author's included) are not evidence.
function domainCommitCounts(repoPath, mergeBase, domainFiles, identities, self) {
  const counts = new Map();
  const pathspecs = domainFiles.map((file) => `:(literal)${file}`);
  const emails = git(repoPath, ['log', '--use-mailmap', `--max-count=${HISTORY_LIMIT}`, '--format=%aE', mergeBase, '--', ...pathspecs]);
  for (const email of emails.split('\n')) {
    const login = loginForEmail(email, identities, self);
    if (login !== undefined) counts.set(login, (counts.get(login) ?? 0) + 1);
  }
  return counts;
}

// Old-side line ranges that the branch changes in a file, from the hunk headers of the diff against the base.
function changedBaseRanges(repoPath, baseRef, file) {
  const diff = git(repoPath, ['diff', '--unified=0', '--no-color', '--no-ext-diff', `${baseRef}...HEAD`, '--', `:(literal)${file}`]);
  const ranges = [];
  for (const line of diff.split('\n')) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+/.exec(line);
    if (match === null) continue;
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (count > 0) ranges.push([Number(match[1]), Number(match[1]) + count - 1]);
  }
  return ranges;
}

// Lines of the file at the merge base that the branch changes, counted per author. One blame call per file.
function blamedLines(repoPath, blameRev, file, ranges, identities, self) {
  const lines = new Map();
  const rangeArgs = ranges.flatMap(([start, end]) => ['-L', `${start},${end}`]);
  const porcelain = git(repoPath, ['blame', '--line-porcelain', ...rangeArgs, blameRev, '--', file]);
  for (const header of porcelain.split('\n')) {
    if (!header.startsWith('author-mail ')) continue;
    const email = header.slice('author-mail '.length).replace(/^</, '').replace(/>$/, '');
    const login = loginForEmail(email, identities, self);
    if (login !== undefined) lines.set(login, (lines.get(login) ?? 0) + 1);
  }
  return lines;
}

function loadDomainFiles(file) {
  if (file === undefined) return undefined;
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new ReviewerPlanError('--domain-files: cannot read the file');
  }
  const paths = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  if (paths.length === 0) throw new ReviewerPlanError('--domain-files lists no paths');
  return paths;
}

function excludedLogins(values) {
  return new Set(
    values.map((value) => {
      const login = normalizeLogin(value);
      if (login === null) throw new ReviewerPlanError('--exclude-reviewer needs a GitHub login');
      return login;
    }),
  );
}

// Domain and line blame share HISTORY_EVIDENCE_CAP per author; every other reason adds its full weight.
function scoreOf(counts) {
  let history = 0;
  let other = 0;
  for (const [code, amount] of counts) {
    if (code === 'domain_history' || code === 'line_blame') history += WEIGHTS[code] * amount;
    else other += WEIGHTS[code] * amount;
  }
  return other + Math.min(history, HISTORY_EVIDENCE_CAP);
}

// The level comes before the points: a CODEOWNERS match (2) outranks a declared primary contact (1), which outranks
// every other candidate (0), whatever their points.
function levelOf(counts) {
  if (counts.has('repository_codeowners_match')) return 2;
  if (counts.has('repository_declared_primary_contact')) return 1;
  return 0;
}

function recommend({ repoPath, baseRef, excluded, identities, routes, domainFiles, domainHistoryCap }) {
  git(repoPath, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]);
  const branch = currentBranch(repoPath);
  if (branch !== null && isBaseBranch(repoPath, baseRef, branch)) {
    throw new ReviewerPlanError(`the checkout is on the base branch ${baseRef}; check out the pull request branch first`);
  }
  const changed = git(repoPath, ['diff', '--name-only', '-z', `${baseRef}...HEAD`, '--']).split('\0').filter((file) => file !== '');
  const files = changed.slice(0, MAX_RANKED_FILES);
  const truncation = changed.length > files.length ? [{ code: 'changed_files_truncated', ranked: files.length, changed: changed.length }] : [];
  const codeowners = readCodeowners(repoPath, baseRef, changed);
  const self = currentUserEmail(repoPath);
  // login -> reason code -> evidence amount (files, commits or blamed lines, by reason)
  const evidence = new Map();
  const add = (login, code, amount) => {
    if (!evidence.has(login)) evidence.set(login, new Map());
    const counts = evidence.get(login);
    counts.set(code, (counts.get(code) ?? 0) + amount);
  };

  // The domain evidence is opt-in with --domain-files; without it the ranking is the path ranking.
  const mergeBase = domainFiles === undefined ? undefined : git(repoPath, ['merge-base', baseRef, 'HEAD']).trim();
  const blamed = new Set(mergeBase === undefined ? [] : files.slice(0, LINE_BLAME_FILE_LIMIT));
  const diagnostics = [...codeowners.diagnostics, ...truncation];
  if (mergeBase !== undefined) {
    for (const [login, commits] of domainCommitCounts(repoPath, mergeBase, domainFiles, identities, self)) {
      add(login, 'domain_history', Math.min(commits, domainHistoryCap));
    }
    if (files.length > LINE_BLAME_FILE_LIMIT) diagnostics.push({ code: 'line_blame_truncated', limit: LINE_BLAME_FILE_LIMIT });
  }

  for (const file of files) {
    // Per file, each login counts once for each reason.
    const found = new Map();
    const note = (login, code) => {
      if (!found.has(login)) found.set(login, new Set());
      found.get(login).add(code);
    };

    const rule = ownerRule(codeowners.rules, file);
    if (rule !== undefined) rule.logins.forEach((login) => note(login, 'repository_codeowners_match'));

    const route = routeFor(routes, file);
    if (route !== undefined) {
      route.primary.forEach((login) => note(login, 'repository_declared_primary_contact'));
      route.fallback.forEach((login) => note(login, 'repository_declared_cross_module_fallback'));
    }

    let history = historyLogins(repoPath, baseRef, file, identities, self);
    let historyCode = 'changed_path_git_history';
    const directory = posix.dirname(file);
    if (history.size === 0 && directory !== '.') {
      history = historyLogins(repoPath, baseRef, directory, identities, self);
      historyCode = 'module_git_history';
    }
    history.forEach((login) => note(login, historyCode));

    for (const [login, codes] of found) {
      for (const code of codes) add(login, code, 1);
    }

    if (blamed.has(file) && isBlobAt(repoPath, mergeBase, file)) {
      const ranges = changedBaseRanges(repoPath, baseRef, file);
      if (ranges.length > 0) {
        for (const [login, lines] of blamedLines(repoPath, mergeBase, file, ranges, identities, self)) add(login, 'line_blame', lines);
      }
    }
  }

  const candidates = [...evidence]
    .filter(([login]) => !excluded.has(login))
    .map(([login, counts]) => ({
      login,
      score: scoreOf(counts),
      reasons: [...counts.keys()].sort((a, b) => WEIGHTS[b] - WEIGHTS[a] || a.localeCompare(b)),
    }))
    .sort((a, b) => levelOf(evidence.get(b.login)) - levelOf(evidence.get(a.login)) || b.score - a.score || a.login.localeCompare(b.login));

  return {
    schema: RECOMMENDATION_SCHEMA,
    status: candidates.length > 0 ? 'planned' : 'no_candidates',
    codeowners_pattern_support: PATTERN_SUPPORT,
    candidates,
    diagnostics,
  };
}

function parsePullRequestUrl(value) {
  if (!PR_URL_PATTERN.test(value)) throw usage('--pr must be a https://github.com/<owner>/<repo>/pull/<number> URL');
  return value;
}

function pullRequest(url) {
  const result = gh(['pr', 'view', url, '--json', 'author,reviewRequests,comments,headRefOid']);
  if (result.status !== 0) throw new ReviewerPlanError('gh pr view failed; check gh authentication and the PR URL', 1);
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new ReviewerPlanError('gh pr view returned invalid JSON', 1);
  }
}

// `gh api --paginate` prints one JSON array per page, back to back, with no separator (gh 2.46 has no --slurp).
// A page ends at its matching `]` outside strings, so a bracket inside a review body does not split it.
function parsePages(text) {
  const invalid = () => new ReviewerPlanError('gh api returned invalid JSON for the reviews', 1);
  const pages = [];
  let depth = 0;
  let start = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
    } else if (depth === 0) {
      if (char === '[') {
        start = index;
        depth = 1;
      } else if (!/\s/.test(char)) {
        throw invalid();
      }
    } else if (char === '"') {
      inString = true;
    } else if (char === '[') {
      depth += 1;
    } else if (char === ']') {
      depth -= 1;
      if (depth === 0) pages.push(JSON.parse(text.slice(start, index + 1)));
    }
  }
  if (depth !== 0 || inString || pages.length === 0) throw invalid();
  return pages;
}

// The reviews of the pull request, all pages. The REST user carries the account type; a failed read is an error, never an empty list.
function pullRequestReviews(prUrl) {
  const { owner, repo, number } = pullRequestParts(prUrl);
  const result = gh(['api', '--paginate', '--hostname', 'github.com', `repos/${owner}/${repo}/pulls/${number}/reviews`]);
  if (result.status !== 0) throw new ReviewerPlanError('gh api reviews failed; check gh authentication and the PR URL', 1);
  let pages;
  try {
    pages = parsePages(result.stdout);
  } catch {
    throw new ReviewerPlanError('gh api returned invalid JSON for the reviews', 1);
  }
  return pages.flat();
}

function loginOf(actor) {
  return typeof actor?.login === 'string' ? actor.login.toLowerCase() : null;
}

// The reviewer requests of gh 2.46 carry no account type; the [bot] suffix is the only bot marker they can have.
function isBotLogin(actor) {
  return typeof actor?.login === 'string' && actor.login.endsWith('[bot]');
}

// Only the fallback comment this script posts counts as a request made; a human comment that names a reviewer does not.
function mentionsReviewRequest(body, login) {
  return typeof body === 'string' && body.trim() === fallbackCommentBody(login);
}

// The fallback comment of any reviewer: the mention in it is the login this script wrote.
function isFallbackComment(body) {
  const text = typeof body === 'string' ? body.trim() : '';
  const mention = /^@([a-z0-9][a-z0-9-]{0,38})/.exec(text);
  return mention !== null && text === fallbackCommentBody(mention[1]);
}

function fallbackCommentBody(login) {
  return `@${login} please review this pull request. A review request could not be added with the current account, so this comment asks for the review directly.`;
}

function requestReviewer({ prUrl, execute, repoPath, baseRef, excluded, identities, routes, domainFiles, domainHistoryCap }) {
  const before = pullRequest(prUrl);
  const reviews = pullRequestReviews(prUrl);
  const author = loginOf(before.author);
  const isOtherPerson = (actor) => {
    const login = loginOf(actor);
    return login !== null && login !== author && !isBotLogin(actor);
  };
  // A requested team has no login and still counts as coverage.
  const requested = (before.reviewRequests ?? []).some((request) => loginOf(request) === null || isOtherPerson(request));
  // A bot review is not a person's. A deleted account has no user, but its review still came from a person, so it counts.
  const reviewed = reviews.some((review) => {
    const reviewer = loginOf(review.user);
    return review.user?.type !== 'Bot' && (reviewer === null || reviewer !== author);
  });
  // A fallback comment for any reviewer is a request already made, so it is checked before the ranking.
  const commented = (before.comments ?? []).some((comment) => isFallbackComment(comment.body));
  if (requested || reviewed || commented) return { data: { schema: REQUEST_SCHEMA, status: 'already_requested', pr: prUrl }, exitCode: 0 };

  // The ranking reads the local checkout, so it must be the head of this pull request.
  const head = git(repoPath, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  if (before.headRefOid !== head) return { data: { schema: REQUEST_SCHEMA, status: 'head_mismatch', pr: prUrl }, exitCode: 1 };

  const excludedAll = new Set(excluded);
  if (author !== null) excludedAll.add(author);
  const plan = recommend({ repoPath, baseRef, excluded: excludedAll, identities, routes, domainFiles, domainHistoryCap });
  if (plan.candidates.length === 0) return { data: { schema: REQUEST_SCHEMA, status: 'no_candidates', pr: prUrl }, exitCode: 0 };

  const top = plan.candidates[0];
  const reviewer = top.login;
  if (!execute) {
    return { data: { schema: REQUEST_SCHEMA, status: 'preview', pr: prUrl, reviewer, reasons: top.reasons }, exitCode: 0 };
  }

  let channel = 'request';
  const write = requestReviewerApi(prUrl, reviewer);
  if (write.status !== 0) {
    // Only a confirmed permission or visibility refusal earns the comment; network, rate-limit and unknown errors stop here.
    if (!/\bHTTP (?:403|404)\b/.test(write.stderr) || /rate limit|abuse/i.test(write.stderr)) {
      return { data: { schema: REQUEST_SCHEMA, status: 'request_failed', pr: prUrl, reviewer }, exitCode: 1 };
    }
    const comment = gh(['pr', 'comment', prUrl, '--body', fallbackCommentBody(reviewer)]);
    if (comment.status !== 0) {
      return { data: { schema: REQUEST_SCHEMA, status: 'request_failed', pr: prUrl, reviewer }, exitCode: 1 };
    }
    channel = 'comment';
  }

  const after = pullRequest(prUrl);
  const visible = channel === 'request'
    ? (after.reviewRequests ?? []).some((request) => loginOf(request) === reviewer)
    : (after.comments ?? []).some((comment) => mentionsReviewRequest(comment.body, reviewer));
  if (!visible) {
    return { data: { schema: REQUEST_SCHEMA, status: 'request_unverified', pr: prUrl, reviewer }, exitCode: 1 };
  }
  const status = channel === 'request' ? 'requested_verified' : 'commented_verified';
  return { data: { schema: REQUEST_SCHEMA, status, pr: prUrl, reviewer }, exitCode: 0 };
}

function run(argv, env) {
  if (env[ENABLE_ENV] !== '1') {
    throw new ReviewerPlanError(`reviewer-plan is off by default; set ${ENABLE_ENV}=1 to use it`);
  }
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  const [command, ...extra] = positionals;
  if (extra.length > 0 || (command !== 'plan' && command !== 'request')) throw usage('the first argument is plan or request');
  if (values['repo-path'] === undefined || values['base-ref'] === undefined) throw usage('--repo-path and --base-ref are required');

  const repoPath = resolve(values['repo-path']);
  const baseRef = values['base-ref'];
  const identities = loadIdentityMap(values['identity-map-json']);
  const routes = loadMaintainerRoutes(values['maintainers-json']);
  const excluded = excludedLogins(values['exclude-reviewer'] ?? []);
  const domainFiles = loadDomainFiles(values['domain-files']);
  const domainHistoryCap = env[DEEP_HISTORY_ENV] === '1' ? DEEP_DOMAIN_HISTORY_CAP : DOMAIN_HISTORY_CAP;

  if (command === 'plan') {
    if (values.pr !== undefined || values.execute) throw usage('plan takes no --pr and no --execute');
    return { data: recommend({ repoPath, baseRef, excluded, identities, routes, domainFiles, domainHistoryCap }), exitCode: 0 };
  }
  if (values.pr === undefined) throw usage('request needs --pr <URL>');
  return requestReviewer({
    prUrl: parsePullRequestUrl(values.pr),
    execute: values.execute === true,
    repoPath,
    baseRef,
    excluded,
    identities,
    routes,
    domainFiles,
    domainHistoryCap,
  });
}

export function main(argv, env = process.env) {
  try {
    const { data, exitCode } = run(argv, env);
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return exitCode;
  } catch (error) {
    const exitCode = error instanceof ReviewerPlanError ? error.exitCode : 2;
    process.stderr.write(`reviewer-plan: ${error.message}\n`);
    return exitCode;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
