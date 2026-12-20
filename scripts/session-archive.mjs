#!/usr/bin/env node
/* global console */

/**
 * SessionStart hook, opt-in with OMC_SESSION_ARCHIVE=1.
 *
 * Copies transcripts that the host is about to clean up (cleanupPeriodDays)
 * into the OMC session archive. Original transcripts are never changed or
 * removed. The switch and the retention rule live in dist/features/session-archive/hook.js.
 */

import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

async function main() {
  const { runSessionArchiveHook } = await import('../dist/features/session-archive/hook.js');
  const result = runSessionArchiveHook();
  for (const message of result.errors) console.error(`[session-archive] ${message}`);
}

main().catch((error) => {
  console.error('[session-archive] skipped:', error?.message ?? error);
});
