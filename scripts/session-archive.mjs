#!/usr/bin/env node
/* global console */

/**
 * SessionStart hook, opt-in with OMC_SESSION_ARCHIVE=1.
 *
 * Copies transcripts that the host is about to clean up (cleanupPeriodDays)
 * into the OMC session archive. Original transcripts are never changed or
 * removed. The switch and the retention rule live in dist/features/session-archive/hook.js.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

/** Off unless OMC_SESSION_ARCHIVE=1; DISABLE_OMC=1 and OMC_SKIP_HOOKS=session-archive switch it off as for the other hooks. */
function switchedOff() {
  const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((s) => s.trim());
  return process.env.DISABLE_OMC === '1' || skipHooks.includes('session-archive') || process.env.OMC_SESSION_ARCHIVE !== '1';
}

async function main() {
  // Checked before the dist module is loaded: with the switch off, the hook does no work and prints nothing.
  if (switchedOff()) return;
  const { runSessionArchiveHook } = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'features', 'session-archive', 'hook.js')).href);
  const result = runSessionArchiveHook();
  for (const message of result.errors) console.error(`[session-archive] ${message}`);
}

main().catch((error) => {
  console.error('[session-archive] skipped:', error?.message ?? error);
});
