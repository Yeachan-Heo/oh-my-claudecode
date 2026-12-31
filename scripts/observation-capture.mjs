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
import { loadRecallBridge } from './lib/recall-bridge.mjs';
import { claimAdvisoryMark } from './lib/advisory-marks.mjs';
import { getClaudeConfigDir } from './lib/config-dir.mjs';

// The notice is shown once per session. It is claimed before it is printed, with the mark of the other PostToolUse advisories.
// A call without a session id, or a mark that cannot be written, shows the notice.
function printRemoteNotice(notice, payload) {
  const sessionId = typeof payload?.session_id === 'string' ? payload.session_id : '';
  if (sessionId !== '') {
    try {
      if (!claimAdvisoryMark(getClaudeConfigDir(), sessionId, '', 'remote-key-name')) return;
    } catch {
      // Shown rather than hidden, as the advisories are.
    }
  }
  process.stdout.write(`${JSON.stringify({ continue: true, systemMessage: notice })}\n`);
}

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
      await captureObservation(payload, { env: process.env, directory, omcRoot: await resolveOmcStateRoot(directory) });
    }
    if (remoteOn) {
      const bridge = loadRecallBridge();
      const notice = bridge ? await bridge.captureRemoteEvent({ payload, root: directory, env: process.env }) : null;
      if (typeof notice === 'string') printRemoteNotice(notice, payload);
    }
  } catch (error) {
    // A capture that fails leaves the tool call untouched: the hook exits 0 and writes to stderr only.
    if (remoteOn) console.error(`[omc observation-capture] remote spool: ${error instanceof Error ? error.stack : String(error)}`);
  }
}

main();
