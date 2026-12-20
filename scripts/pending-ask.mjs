#!/usr/bin/env node

/**
 * Interrupt hook (OMC_RECOVER=1): an interrupted turn leaves its AskUserQuestion unanswered and Claude Code does not run
 * the hook when it closes, so an interrupt removes the saved question of the session. The hook writes no context and
 * always answers with continue.
 */

import { readStdin } from './lib/stdin.mjs';

async function main() {
  try {
    const data = JSON.parse(await readStdin());
    const { clearPendingAskForHook } = await import(new URL('./lib/session-recover.mjs', import.meta.url).href);
    await clearPendingAskForHook(data, { interrupt: true });
  } catch {
    // Advisory: a recovery record never blocks an interrupt.
  }
  console.log(JSON.stringify({ continue: true }));
}

main();
