#!/usr/bin/env node

// Design revisions for the design-lineage skill: `new`, `list`, `chain` and `check`.
// Revisions live in <omcRoot>/designs/. See scripts/lib/project-registers.mjs for the naming and the attribution.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { hardenWindowsExeSearch } from '../../scripts/lib/windows-search.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import {
  branchSlug,
  currentBranch,
  currentUserSlug,
  designsRoot,
  listDesignRevisions,
  localTimestamp,
  quoteValue,
} from '../../scripts/lib/project-registers.mjs';

hardenWindowsExeSearch();

const LIST_LIMIT = 50;
const USAGE = `Usage:
  revisions.mjs new [--title <text>] [--body-file <file>] [--project-root <dir>]
  revisions.mjs list [--branch <name>] [--project-root <dir>]
  revisions.mjs chain <file> [--project-root <dir>]
  revisions.mjs check [--project-root <dir>]`;

const ALLOWED_OPTIONS = {
  new: ['title', 'body-file', 'project-root'],
  list: ['branch', 'project-root'],
  chain: ['project-root'],
  check: ['project-root'],
};

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') return { command: 'help' };
  if (!Object.hasOwn(ALLOWED_OPTIONS, command)) throw new Error(`Unknown command: ${command}`);
  const options = {};
  const positional = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (!ALLOWED_OPTIONS[command].includes(key)) throw new Error(`Unknown option for ${command}: ${arg}`);
    const value = rest[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    options[key] = value;
    index += 1;
  }
  if (command === 'chain' && positional.length !== 1) throw new Error('chain takes exactly one revision file');
  if (command !== 'chain' && positional.length > 0) throw new Error(`Unexpected argument for ${command}: ${positional[0]}`);
  return { command, options, file: positional[0] };
}

async function omcRootFor(options) {
  return resolveOmcStateRoot(resolve(options['project-root'] ?? process.cwd()));
}

async function commandNew(options) {
  const projectRoot = resolve(options['project-root'] ?? process.cwd());
  const omcRoot = await omcRootFor(options);
  const branch = currentBranch(projectRoot);
  const predecessor = listDesignRevisions(omcRoot).filter((revision) => revision.branch === branch).pop();
  const user = currentUserSlug();
  const { stamp, created } = localTimestamp(new Date());
  const frontmatter = [
    '---',
    `branch: ${quoteValue(branch)}`,
    `user: ${quoteValue(user)}`,
    `created: ${quoteValue(created)}`,
    ...(predecessor ? [`supersedes: ${quoteValue(predecessor.name)}`] : []),
    '---',
    '',
  ].join('\n');
  const body = options['body-file']
    ? readFileSync(options['body-file'], 'utf8')
    : `# ${options.title ?? 'Design'}\n`;
  const stem = `${user}-${branchSlug(branch)}-design-${stamp}`;
  mkdirSync(designsRoot(omcRoot), { recursive: true });
  // Exclusive create: a second revision in the same second gets the -2, -3 ... suffix instead of overwriting.
  for (let seq = 1; ; seq += 1) {
    const name = `${stem}${seq === 1 ? '' : `-${seq}`}.md`;
    const path = join(designsRoot(omcRoot), name);
    try {
      writeFileSync(path, `${frontmatter}\n${body}`, { flag: 'wx' });
      process.stdout.write(`${path}\n`);
      return 0;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

async function commandList(options) {
  const omcRoot = await omcRootFor(options);
  const branch = options.branch ?? currentBranch(resolve(options['project-root'] ?? process.cwd()));
  const onBranch = listDesignRevisions(omcRoot).filter((revision) => revision.branch === branch);
  if (onBranch.length === 0) {
    process.stdout.write(`No design revisions on branch ${branch}.\n`);
    return 0;
  }
  const shown = onBranch.slice(-LIST_LIMIT).reverse();
  for (const revision of shown) process.stdout.write(`${revision.created}  ${join(designsRoot(omcRoot), revision.name)}\n`);
  const hidden = onBranch.length - shown.length;
  if (hidden > 0) {
    process.stdout.write(`${hidden} older revision${hidden === 1 ? '' : 's'} not shown (limit ${LIST_LIMIT}).\n`);
  }
  return 0;
}

async function commandChain(options, file) {
  const omcRoot = await omcRootFor(options);
  const byName = new Map(listDesignRevisions(omcRoot).map((revision) => [revision.name, revision]));
  const start = basename(file);
  if (!byName.has(start)) throw new Error(`Unknown revision: ${start}`);
  const oldestFirst = [];
  const visited = new Set();
  let cursor = byName.get(start);
  while (cursor) {
    if (visited.has(cursor.name)) throw new Error(`cycle: ${cursor.name} is reached again on its own chain`);
    visited.add(cursor.name);
    oldestFirst.unshift(cursor.name);
    if (!cursor.supersedes) break;
    if (!byName.has(cursor.supersedes)) throw new Error(`missing: ${cursor.name} supersedes ${cursor.supersedes}, which does not exist`);
    cursor = byName.get(cursor.supersedes);
  }
  for (const name of oldestFirst) process.stdout.write(`${name}\n`);
  return 0;
}

async function commandCheck(options) {
  const revisions = listDesignRevisions(await omcRootFor(options));
  const byName = new Map(revisions.map((revision) => [revision.name, revision]));
  const problems = [];
  for (const revision of revisions) {
    if (!revision.supersedes) continue;
    const target = byName.get(revision.supersedes);
    if (!target) {
      problems.push(`missing: ${revision.name} supersedes ${revision.supersedes}, which does not exist`);
      continue;
    }
    if (target.branch !== revision.branch) {
      problems.push(`different branches: ${revision.name} (${revision.branch}) supersedes ${target.name} (${target.branch})`);
    }
    // A chain longer than the number of revisions has to loop back on itself.
    let cursor = revision;
    let steps = 0;
    while (cursor && cursor.supersedes && steps <= revisions.length) {
      cursor = byName.get(cursor.supersedes);
      steps += 1;
    }
    if (steps > revisions.length) problems.push(`cycle: ${revision.name} is part of a supersedes loop`);
  }
  if (problems.length > 0) {
    for (const problem of problems) process.stdout.write(`${problem}\n`);
    return 1;
  }
  process.stdout.write(`ok: ${revisions.length} design revision${revisions.length === 1 ? '' : 's'}, no problems\n`);
  return 0;
}

async function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.command === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (parsed.command === 'new') return commandNew(parsed.options);
  if (parsed.command === 'list') return commandList(parsed.options);
  if (parsed.command === 'chain') return commandChain(parsed.options, parsed.file);
  return commandCheck(parsed.options);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
