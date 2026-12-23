// Command line of the pull request safety precheck: node scripts/pr-safety-precheck.mjs <pr> [--repo owner/repo] [--json].
// The logic lives in scripts/lib/pr-safety-precheck.mjs. This file runs main when it loads, so nothing may import it;
// the CLI imports the library instead.
import { renderPrecheck, runPrSafetyPrecheck } from './lib/pr-safety-precheck.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

function parseArgs(argv) {
  let pr = '';
  let repo = '';
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--repo' && argv[i + 1]) {
      // gh would read a value that starts with a dash as one of its options
      if (argv[i + 1].startsWith('-')) throw new Error(`Not a repository: ${argv[i + 1].slice(0, 200)}. Use owner/repo.`);
      repo = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--json') {
      json = true;
    } else if (!argv[i].startsWith('--') && !pr) {
      if (argv[i].startsWith('-')) throw new Error(`Not a pull request reference: ${argv[i].slice(0, 200)}. Use a number, a URL or owner/repo#number.`);
      pr = argv[i];
    } else {
      throw new Error(`Unexpected argument: ${argv[i]}`);
    }
  }
  if (!pr) throw new Error('Usage: pr-safety-precheck.mjs <pr> [--repo owner/repo] [--json]');
  return { pr, repo, json };
}

// Exit codes: 0 allow_triage, 3 manual_required, 2 the precheck could not run.
async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  let result;
  try {
    result = await runPrSafetyPrecheck({ pr: args.pr, repo: args.repo });
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  console.log(args.json ? JSON.stringify(result, null, 2) : renderPrecheck(result));
  return result.decision === 'manual_required' ? 3 : 0;
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
