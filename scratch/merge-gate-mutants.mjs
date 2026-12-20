// Mutation check for the merge gate tests. Each mutant breaks one guarded rule in a copy of the script;
// the merge gate test file must fail on every mutant. The script is restored after each mutant.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const target = resolve(process.cwd(), 'skills/merge-gate/scripts/merge-gate.mjs');
const testFile = 'tests/scripts/merge-gate.test.ts';
const original = readFileSync(target, 'utf8');

const mutants = [
  ['no_review_on_head', "reasons.push('no_review_on_head')", 'void 0'],
  ['not_open', "view.state !== 'OPEN'", 'false'],
  ['changes_requested', "view.reviewDecision === 'CHANGES_REQUESTED'", 'false'],
  ['threads_has_next_page', 'threads.pageInfo.hasNextPage || ', 'false || '],
  ['default_protected_list', 'if (protectedPaths === undefined) return files.some((path) => isProtectedPath(path));', 'if (protectedPaths === undefined) return false;'],
  ['glob_star_crosses_segments', "source += '[^/]*';", "source += '.*';"],
  ['glob_question_crosses_segments', "source += '[^/]';", "source += '.';"],
  ['glob_globstar_slash_needs_segment', "source += '(?:.*/)?';", "source += '.*/';"],
  ['glob_globstar_stops_at_segment', "source += '.*';", "source += '[^/]*';"],
  ['glob_dot_not_escaped', /source \+= char\.replace\(.*\);/, 'source += char;'],
  ['config_merge_method_unchecked', 'if (config.mergeMethod !== undefined && !MERGE_METHODS.has(config.mergeMethod)) {', 'if (false) {'],
];

const survived = [];
for (const [name, from, to] of mutants) {
  const mutated = original.replace(from, to);
  if (mutated === original) throw new Error(`mutant ${name}: pattern not found in the script`);
  writeFileSync(target, mutated);
  try {
    const run = spawnSync('npx', ['vitest', 'run', testFile], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
    if (run.status === 0) {
      survived.push(name);
      console.log(`SURVIVED ${name}`);
    } else {
      const failing = output.split('\n').filter((line) => /FAIL|×/.test(line)).slice(0, 4);
      console.log(`killed ${name} (exit ${run.status})`);
      for (const line of failing) console.log(`    ${line.trim()}`);
    }
  } finally {
    writeFileSync(target, original);
  }
}

console.log(`killed ${mutants.length - survived.length} of ${mutants.length} mutants`);
process.exitCode = survived.length === 0 ? 0 : 1;
