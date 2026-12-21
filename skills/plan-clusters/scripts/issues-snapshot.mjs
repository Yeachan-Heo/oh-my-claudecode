#!/usr/bin/env node
// Snapshot of the open issue (or pull request) backlog for the plan-clusters skill.
// Ported from claude-mem plugin/skills/oh-my-issues/SKILL.md (Apache-2.0): the total comes from the search API, the
// list is paged until it matches that total, and each item's comment thread is fetched with its own call. This script
// only reads; it never creates, comments on, edits or closes anything.

import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';

hardenWindowsExeSearch();

const execFileAsync = promisify(execFile);
const PAGE_SIZE = 100;
// The search API returns at most 1000 results; page 11 is refused, so paging stops at the cap.
const SEARCH_RESULT_CAP = 1000;
const MAX_SEARCH_PAGES = SEARCH_RESULT_CAP / PAGE_SIZE;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const USAGE = 'usage: issues-snapshot.mjs [--repo OWNER/NAME] [--prs | --check-end-state]';

function isValidRepo(name) {
  if (typeof name !== 'string' || !REPO_PATTERN.test(name)) return false;
  const [owner, repo] = name.split('/');
  return owner !== '.' && owner !== '..' && repo !== '.' && repo !== '..';
}

function parseArgs(argv) {
  const options = { repo: null, prs: false, checkEndState: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--prs') {
      options.prs = true;
    } else if (arg === '--check-end-state') {
      options.checkEndState = true;
    } else if (arg === '--repo') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error('--repo requires OWNER/NAME');
      if (options.repo !== null) throw new Error('duplicate option --repo');
      options.repo = value;
      i += 1;
    } else {
      throw new Error(`unknown option ${arg}`);
    }
  }
  if (options.prs && options.checkEndState) throw new Error('--prs and --check-end-state cannot be combined');
  if (options.repo !== null && !isValidRepo(options.repo)) {
    throw new Error(`--repo must be OWNER/NAME, got ${options.repo}`);
  }
  return options;
}

async function gh(args) {
  try {
    const { stdout } = await execFileAsync('gh', args, { maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error('gh is not on PATH; install the GitHub CLI and log in with read access to the repository');
    }
    const detail = String(error.stderr || error.message).trim();
    throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${detail}`);
  }
}

async function ghJson(args) {
  const stdout = await gh(args);
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`gh ${args.slice(0, 2).join(' ')} returned non-JSON output`);
  }
}

async function resolveRepo(repo) {
  const name = repo ?? (await ghJson(['repo', 'view', '--json', 'nameWithOwner'])).nameWithOwner;
  if (!isValidRepo(name)) {
    throw new Error(`repository name is not OWNER/NAME: ${String(name)}`);
  }
  return name;
}

// One page of the open-item search. The query excludes the plan masters (label `plan`) and applies to issues or PRs.
async function searchPage(repo, type, page) {
  const params = new URLSearchParams({
    q: `repo:${repo} is:${type} is:open -label:plan`,
    per_page: String(PAGE_SIZE),
    page: String(page),
  });
  return ghJson(['api', `search/issues?${params}`]);
}

// Pages through the search until every item the search reports is collected. Stops on an empty page and at the result cap,
// so a short search result cannot loop forever; the caller compares the counts and reports `incomplete` past the cap.
async function listOpen(repo, type) {
  const byNumber = new Map();
  let total = 0;
  for (let page = 1; page <= MAX_SEARCH_PAGES; page += 1) {
    const result = await searchPage(repo, type, page);
    // The search sets incomplete_results when it timed out: its total and its items are then not the whole backlog.
    if (result.incomplete_results === true) {
      throw new Error('incomplete: search reported incomplete_results; nothing written, rerun the snapshot');
    }
    if (page === 1) total = result.total_count;
    else if (result.total_count !== total) {
      throw new Error('incomplete: total_count changed during pagination; nothing written, rerun the snapshot');
    }
    let added = 0;
    for (const item of result.items) {
      if (!byNumber.has(item.number)) {
        byNumber.set(item.number, item);
        added += 1;
      }
    }
    if (added === 0 || byNumber.size >= total) break;
  }
  const items = [...byNumber.values()].sort((a, b) => a.number - b.number);
  return { total, items };
}

function assertComplete(count, total) {
  if (count !== total) {
    throw new Error(`incomplete: ${count} of ${total} open items listed; nothing written, rerun the snapshot`);
  }
}

async function fetchComments(repo, type, number) {
  const view = type === 'pr' ? 'pr' : 'issue';
  const result = await ghJson([view, 'view', String(number), '-R', repo, '--json', 'comments']);
  return result.comments.map((comment) => ({
    author: comment.author?.login ?? null,
    createdAt: comment.createdAt,
    body: comment.body,
  }));
}

function toRecord(item, comments) {
  return {
    number: item.number,
    title: item.title,
    url: item.html_url,
    state: item.state,
    createdAt: item.created_at,
    updatedAt: item.updated_at,
    author: item.user?.login ?? null,
    labels: (item.labels ?? []).map((label) => label.name),
    body: item.body ?? '',
    comments,
  };
}

function localDate(now) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

async function checkEndState(repo) {
  const { total, items } = await listOpen(repo, 'issue');
  assertComplete(items.length, total);
  if (items.length === 0) {
    process.stdout.write('no open issues without the plan label\n');
    return 0;
  }
  for (const item of items) {
    process.stdout.write(`#${item.number} ${item.title}\n`);
  }
  return 1;
}

async function snapshot(repo, prs) {
  const type = prs ? 'pr' : 'issue';
  const { total, items } = await listOpen(repo, type);
  assertComplete(items.length, total);
  const records = [];
  for (const item of items) {
    records.push(toRecord(item, await fetchComments(repo, type, item.number)));
  }
  const [owner, name] = repo.split('/');
  const dir = join(await resolveOmcStateRoot(process.cwd()), 'plan-clusters', owner, name, localDate(new Date()));
  const file = join(dir, prs ? 'prs.json' : 'issues.json');
  const payload = { repo, capturedAt: new Date().toISOString(), totalCount: total, items: records };
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
  process.stdout.write(`wrote ${file}: ${records.length} of ${total}\n`);
  return 0;
}

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const options = parseArgs(argv);
  const repo = await resolveRepo(options.repo);
  if (options.checkEndState) return checkEndState(repo);
  return snapshot(repo, options.prs);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`issues-snapshot: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
