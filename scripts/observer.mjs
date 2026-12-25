#!/usr/bin/env node

/**
 * Observer entry point, started detached by the SessionEnd and SessionStart hooks (see lib/observer-launch.mjs).
 * Usage: observer.mjs [directory] [session id to leave out]. Does nothing without OMC_OBSERVATIONS=1.
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runObserver } from './lib/observer.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

export async function main(argv, env) {
  const directory = resolve(argv[0] || process.cwd());
  const exclude = argv[1] || '';
  const report = await runObserver({ omcRoot: await resolveOmcStateRoot(directory), directory, exclude, env });
  if (report.status === 'unavailable') process.stderr.write(`${report.reason}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).then(
    (code) => { process.exitCode = code; },
    (error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; },
  );
}
