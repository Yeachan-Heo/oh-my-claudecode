#!/usr/bin/env node
/* global process */

/**
 * Herdr status hook for PermissionRequest and Notification. Those events arrive
 * before the work they gate, so they cannot wait for the hooks that run with
 * the work: this process reports the blocked or idle state the event carries.
 * Registered async in hooks/hooks.json; prints nothing. See scripts/lib/herdr-bridge.mjs.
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
  const { reportHerdrLifecycle } = await import('./lib/herdr-bridge.mjs');
  await reportHerdrLifecycle(data.hook_event_name, data, process.env, { timeoutMs: 3000 });
}

main();
