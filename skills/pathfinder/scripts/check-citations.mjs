// Citation checker for pathfinder artifacts. The rules live in scripts/lib/citations.mjs; this file is the CLI.
//
// Usage: node check-citations.mjs <artifact-dir> [--root REPO]
//
// Checks 00-features.md, 01-flowcharts/*.md and 02-duplication-report.md when they exist. 03-unified-proposal.md is not
// checked: a proposal may cite files the change creates. Prints {ok, problems:[{file,line,kind}]} as JSON; exits 1 when
// a problem is found and 2 on a usage error. Kinds: missing-file, line-out-of-range, node-no-citation,
// duplication-needs-two, no-citation, no-flowchart, no-artifacts. `line` is 1-based and points into the checked artifact
// file; 0 names the whole file, or for no-artifacts the artifact directory.

import { resolve } from 'node:path';
import process from 'node:process';
import { checkArtifacts, isDirectory } from '../../../scripts/lib/citations.mjs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

function usage() {
  process.stderr.write('usage: check-citations.mjs <artifact-dir> [--root REPO]\n');
  return 2;
}

function parseArgs(argv) {
  const positional = [];
  let root = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root') {
      if (i + 1 >= argv.length) return null;
      root = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith('--')) {
      return null;
    } else {
      positional.push(argv[i]);
    }
  }
  if (positional.length !== 1) return null;
  return { artifactDir: resolve(positional[0]), root: resolve(root ?? process.cwd()) };
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed === null) return usage();
  const { artifactDir, root } = parsed;
  if (!isDirectory(artifactDir)) {
    process.stderr.write(`artifact directory not found: ${artifactDir}\n`);
    return 2;
  }

  const problems = checkArtifacts(artifactDir, root);
  const ok = problems.length === 0;
  process.stdout.write(`${JSON.stringify({ ok, problems })}\n`);
  return ok ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
