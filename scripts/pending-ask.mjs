#!/usr/bin/env node

/**
 * Interrupt hook. With OMC_RECOVER=1 an interrupted turn leaves its AskUserQuestion unanswered and Claude Code does not run
 * the hook when it closes, so an interrupt removes the saved question of the session. With OMC_NOTIFY_OUTBOX=1 the interrupt
 * also closes the question's note on the phone. The hook writes no context and always answers with continue.
 */

import { readStdin } from './lib/stdin.mjs';

async function main() {
  let data = {};
  try {
    data = JSON.parse(await readStdin());
    const { clearPendingAskForHook } = await import(new URL('./lib/session-recover.mjs', import.meta.url));
    await clearPendingAskForHook(data, { interrupt: true });
  } catch {
    // Advisory: a recovery record never blocks an interrupt.
  }
  // Open questions (OMC_NOTIFY_OUTBOX=1): the interrupt closes the question the session still has on the phone. Not part of the recovery switch.
  if (process.env.OMC_NOTIFY_OUTBOX === '1') {
    try {
      const sessionId = data?.session_id || data?.sessionId;
      if (typeof sessionId === 'string' && sessionId) {
        const { settleAskFromHook } = await import(new URL('./lib/settle-ask.mjs', import.meta.url));
        settleAskFromHook(sessionId, 'closed');
      }
    } catch {
      // Advisory: a phone note never blocks an interrupt.
    }
  }
  console.log(JSON.stringify({ continue: true }));
}

main();
