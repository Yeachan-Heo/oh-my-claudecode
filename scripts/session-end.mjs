#!/usr/bin/env node
/* global console, process */
import { readSessionEndFrame } from './lib/stdin.mjs';
import { offRecordMarkedSync } from './lib/off-record-gate.mjs';
import { startObserverInBackground } from './lib/observer-launch.mjs';
import { recordSessionEnded } from './lib/coordinator-events.mjs';
import { isMainThread } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { ownershipMode, releaseSession, resolveHostPid } from './lib/session-owner.mjs';
import { clearDeckEntry } from './lib/deck-events.mjs';

const fallback = { continue: true, suppressOutput: true };

export async function runSessionEndHook() {
  const frame = await readSessionEndFrame();
  if (frame.status !== 'ok') {
    console.log(JSON.stringify(fallback));
    return;
  }
  // The Stream Deck entry of a session that ends is removed: no prompt of it can be answered any more.
  clearDeckEntry(frame.value.session_id);
  // The observer of the project turns the queued tool calls of this session into observations, in the background.
  startObserverInBackground({ directory: frame.value.cwd });
  // Session ownership (OMC_SESSION_OWNERSHIP): the owning host removes the owner file. No probe runs here: the SessionEnd
  // budget is short, so only the PID recorded in the file is compared.
  try {
    if (ownershipMode(process.env) !== 'off') releaseSession(frame.value.session_id, resolveHostPid(process.env));
  } catch { /* release is advisory: the session ends either way */ }
  recordSessionEnded(frame.value); // the session coordinator's log; writes only for a coordinated or registered session
  // The wiki capture intent is sealed first. The core bootstrap below starts the one worker, after both intents are durable.
  // An exception in one part does not skip the other. The run.cjs budget ending the process does skip the rest.
  try {
    // Use the seal primitives directly: the shipped wiki bootstrap can spawn
    // its own worker on installs that have not rebuilt dist.
    const [{ sealWikiManifest }, { buildWikiSessionEndCaptureIntent }, { resolveToWorktreeRoot }] = await Promise.all([
      import('../dist/hooks/session-end/cleanup-manifest.js'),
      import('../dist/hooks/wiki/session-hooks.js'),
      import('../dist/lib/worktree-paths.js'),
    ]);
    const cwd = resolveToWorktreeRoot(frame.value.cwd);
    const sessionId = frame.value.session_id;
    // An off-record session (OMC_OFF_RECORD=1) gets no wiki capture intent.
    const intent = offRecordMarkedSync(sessionId) ? null : buildWikiSessionEndCaptureIntent({ cwd, session_id: sessionId });
    sealWikiManifest(cwd, sessionId, intent ?? undefined);
  } catch (error) {
    console.error('[session-end] Wiki capture intent not sealed:', error?.message ?? error);
  }
  try {
    const { publishSessionEndBootstrap } = await import('../dist/hooks/session-end/foreground-bootstrap.js');
    console.log(JSON.stringify(await publishSessionEndBootstrap(frame.value)));
  } catch {
    console.log(JSON.stringify(fallback));
  }
}

if (!isMainThread || (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))) void runSessionEndHook();
