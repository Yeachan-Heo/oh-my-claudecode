#!/usr/bin/env node

/**
 * PostToolUse Hook: observation capture. Stores one compact row per tool call in the observation queue. Off unless
 * OMC_OBSERVATIONS=1. The model is not called here; the observer (observer.mjs) does that in the background.
 */

import { readStdin } from './lib/stdin.mjs';
import { captureObservation } from './lib/observation-capture.mjs';
import { observationsOn } from './lib/observation-store.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { loadSecretLiterals, maskedCallData } from './lib/secret-literals.mjs';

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
  if (!observationsOn(process.env)) return;
  try {
    const payload = JSON.parse(await readStdin());
    const directory = typeof payload?.cwd === 'string' && payload.cwd !== '' ? payload.cwd : process.cwd();
    // The call text is masked with the stored secret literals before it is queued. An unreadable secret store queues nothing: its
    // literals are unknown, so the text cannot be masked.
    const { literals, notice } = loadSecretLiterals();
    if (notice) return;
    await captureObservation(maskedCallData(payload, literals), { env: process.env, directory, omcRoot: await resolveOmcStateRoot(directory) });
  } catch {
    // A capture that fails leaves the tool call untouched: the hook exits 0 without output.
  }
}

main();
