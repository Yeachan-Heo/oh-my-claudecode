#!/usr/bin/env node
/* global process */

/**
 * Herdr status hook for Notification. A Notification arrives before the work it
 * announces and no OMC hook runs on it, so this process reports the blocked or idle
 * state the notification carries. It is not registered in hooks/hooks.json: a user
 * who wants it registers it (see docs/HOOKS.md, Herdr status bridge). Prints nothing.
 * See scripts/lib/herdr-bridge.mjs.
 */

import { readStdin } from './lib/stdin.mjs';

async function main() {
  if (process.env.OMC_HERDR_BRIDGE !== '1') return;
  let data;
  try {
    data = JSON.parse(await readStdin());
  } catch {
    return;
  }
  if (!data || typeof data.hook_event_name !== 'string') return;
  const { reportHerdrLifecycle, STANDALONE_TRANSPORT_TIMEOUT_MS } = await import('./lib/herdr-bridge.mjs');
  await reportHerdrLifecycle(data.hook_event_name, data, process.env, { timeoutMs: STANDALONE_TRANSPORT_TIMEOUT_MS });
}

main();
