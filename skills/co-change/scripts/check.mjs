// Co-change check: lists the companion files a diff still lacks.
// The rule-table layout and its wording are ported from loom (Apache-2.0):
// .claude/skills/loom-change/SKILL.md. The matcher is shared with
// scripts/lib/read-budget-preflight.mjs through scripts/lib/glob.mjs.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { globToRegExp } from '../../../scripts/lib/glob.mjs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

const DEFAULT_BASE = 'origin/main';
const DEFAULT_TABLE = '.omc/co-change.json';

/**
 * @param {{changed: string[], rules: Array<{id: string, when: string[], also: Array<{glob: string, why: string}>}>}} input
 * @returns {Array<{rule: string, missing: Array<{glob: string, why: string}>}>}
 */
export function check({ changed, rules }) {
  const results = [];
  for (const rule of rules) {
    const whens = rule.when.map((pattern) => globToRegExp(pattern));
    if (!changed.some((file) => whens.some((re) => re.test(file)))) continue;
    const missing = rule.also
      .filter((entry) => {
        const re = globToRegExp(entry.glob);
        return !changed.some((file) => re.test(file));
      })
      .map(({ glob, why }) => ({ glob, why }));
    if (missing.length > 0) results.push({ rule: rule.id, missing });
  }
  return results;
}

/** @param {string} text */
export function parseRules(text) {
  const parsed = JSON.parse(text);
  if (!parsed || !Array.isArray(parsed.rules)) throw new Error('co-change table needs a "rules" array');
  for (const rule of parsed.rules) {
    if (typeof rule?.id !== 'string' || !Array.isArray(rule.when) || !Array.isArray(rule.also)) {
      throw new Error(`co-change rule ${JSON.stringify(rule?.id ?? null)} needs id, when and also`);
    }
    for (const entry of rule.also) {
      if (typeof entry?.glob !== 'string' || typeof entry.why !== 'string') {
        throw new Error(`co-change rule ${rule.id} has an also entry without glob and why`);
      }
    }
  }
  return parsed.rules;
}

function git(args) {
  const result = spawnSync('git', args, { encoding: 'utf-8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
  return result.stdout.split('\n').filter(Boolean);
}

/** Committed changes since the merge base with `base`, plus untracked files. */
function changedFiles(base) {
  const files = [
    ...git(['diff', '--name-only', `${base}...HEAD`]),
    ...git(['ls-files', '--others', '--exclude-standard']),
  ];
  return [...new Set(files)];
}

function parseArgs(argv) {
  const args = { base: DEFAULT_BASE, table: DEFAULT_TABLE };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--base' && argv[i + 1]) {
      args.base = argv[++i];
    } else if (argv[i] === '--table' && argv[i + 1]) {
      args.table = argv[++i];
    } else {
      throw new Error(`unknown argument: ${argv[i]}`);
    }
  }
  return args;
}

function loadRules(table) {
  let text;
  try {
    text = readFileSync(table, 'utf-8');
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`no co-change table at ${table}`);
    throw error;
  }
  return parseRules(text);
}

function main(argv) {
  let args;
  let rules;
  let changed;
  try {
    args = parseArgs(argv);
    rules = loadRules(args.table);
    changed = changedFiles(args.base);
  } catch (error) {
    process.stderr.write(`co-change: ${error.message}\n`);
    return 2;
  }

  const results = check({ changed, rules });
  if (results.length === 0) {
    process.stdout.write('co-change: no companion files missing\n');
    return 0;
  }
  for (const { rule, missing } of results) {
    process.stdout.write(`rule ${rule}: companion files missing from this change\n`);
    for (const { glob, why } of missing) process.stdout.write(`  ${glob}  (${why})\n`);
  }
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
