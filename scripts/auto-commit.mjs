#!/usr/bin/env node
// Stop hook: commits the files the turn changed when OMC_AUTO_COMMIT=1 (see scripts/lib/auto-checkpoint.mjs).
// Fail-open: any error ends the hook without output that could block the stop.

import { readStdin } from './lib/stdin.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { join } from 'node:path';

hardenWindowsExeSearch();

const CONTINUE = { continue: true, suppressOutput: true };

async function main() {
  const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((s) => s.trim());
  if (process.env.DISABLE_OMC === '1' || skipHooks.includes('auto-commit') || process.env.OMC_AUTO_COMMIT !== '1') {
    console.log(JSON.stringify(CONTINUE));
    return;
  }

  try {
    const input = await readStdin();
    const data = JSON.parse(input || '{}');
    const sessionId = typeof data.session_id === 'string' ? data.session_id : typeof data.sessionId === 'string' ? data.sessionId : '';
    const directory = data.cwd || data.directory || process.cwd();
    const omcRoot = await resolveOmcStateRoot(directory);
    const { onStop, AUTO_COMMIT_FAILED_NOTICE } = await import('./lib/auto-checkpoint.mjs');
    const outcome = await onStop({ sessionId, cwd: directory, stateDir: join(omcRoot, 'state') });
    if (outcome.notice) {
      console.log(JSON.stringify({ continue: true, suppressOutput: true, systemMessage: AUTO_COMMIT_FAILED_NOTICE }));
      return;
    }
  } catch {
    // Fail-open: a broken commit step must not hold the session.
  }
  console.log(JSON.stringify(CONTINUE));
}

main();
