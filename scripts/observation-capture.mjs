#!/usr/bin/env node

/* global console, process */
/**
 * PostToolUse Hook: observation capture. Stores one compact row per tool call in the observation queue (OMC_OBSERVATIONS=1), and
 * a sanitized envelope of the call in the remote spool (OMC_MEMORY_REMOTE_INGEST=1). The model is not called here; the observer
 * (observer.mjs) does that in the background.
 */

import { readStdin } from './lib/stdin.mjs';
import { captureObservation } from './lib/observation-capture.mjs';
import { observationsOn } from './lib/observation-store.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { observationQueueRoot } from './lib/memory-root.mjs';
import { loadRecallBridge } from './lib/recall-bridge.mjs';

async function main() {
  const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((hook) => hook.trim());
  if (
    process.env.DISABLE_OMC === '1' ||
    process.env.DISABLE_OMC === 'true' ||
    skipHooks.includes('observation-capture') ||
    skipHooks.includes('post-tool-use')
  ) {
    return;
  }
  const remoteOn = String(process.env.OMC_MEMORY_REMOTE_INGEST ?? '').trim() === '1';
  if (!observationsOn(process.env) && !remoteOn) return;
  try {
    const payload = JSON.parse(await readStdin());
    const directory = typeof payload?.cwd === 'string' && payload.cwd !== '' ? payload.cwd : process.cwd();
    if (observationsOn(process.env)) {
      // A refused memory location (null) stores nothing.
      const queueRoot = await observationQueueRoot(directory, await resolveOmcStateRoot(directory), process.env);
      if (queueRoot !== null) await captureObservation(payload, { env: process.env, directory, omcRoot: queueRoot });
    }
    if (remoteOn) {
      const bridge = loadRecallBridge();
      if (bridge) await bridge.captureRemoteEvent({ payload, root: directory, cwd: directory, env: process.env });
    }
  } catch (error) {
    // A capture that fails leaves the tool call untouched: the hook exits 0 and writes to stderr only.
    if (remoteOn) console.error(`[omc observation-capture] remote spool: ${error instanceof Error ? error.stack : String(error)}`);
  }
}

main();
