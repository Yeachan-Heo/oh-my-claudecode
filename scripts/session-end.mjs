#!/usr/bin/env node
/* global console, process */
import { readSessionEndFrame } from './lib/stdin.mjs';
import { recordSessionEnded } from './lib/coordinator-events.mjs';
import { offRecordMarkedSync } from './lib/off-record-gate.mjs';
import { startObserverInBackground } from './lib/observer-launch.mjs';
import { closeEvents, markSessionEnded, observationsOn, openEvents } from './lib/observation-store.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { isMainThread } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { ownershipMode, releaseSession, resolveHostPid } from './lib/session-owner.mjs';
import { clearDeckEntry } from './lib/deck-events.mjs';
import { recordTurnEnd } from './lib/session-recover.mjs';

const fallback = { continue: true, suppressOutput: true };

// Reasons of a SessionEnd that the user caused. Esc cancels a turn without a Stop hook, so these ends close the turn here.
const USER_ENDED_REASONS = new Set(['clear', 'logout', 'prompt_input_exit', 'resume']);

// With the observation switch on, the events database of the project records that this session has ended: the observer then
// processes its partial batch. Best effort: a failure leaves the session to the idle rule of the observer.
async function recordSessionEnd(cwd, sessionId) {
  if (!observationsOn(process.env) || !sessionId) return;
  let db = null;
  try {
    db = openEvents(await resolveOmcStateRoot(cwd), { create: false });
    if (db) markSessionEnded(db, sessionId);
  } catch {
    // The observer treats a session that is not recorded as ended as live until it is idle.
  } finally {
    closeEvents(db);
  }
}

export async function runSessionEndHook() {
  const frame = await readSessionEndFrame();
  if (frame.status !== 'ok') {
    console.log(JSON.stringify(fallback));
    return;
  }
  // The team hand-over marker is the first action: the SessionStart of the successor session may run while the rest of this hook is still going.
  // One load of the foreground bootstrap serves both the marker and the publish below. A failed load leaves it undefined.
  let foreground;
  try {
    foreground = await import('../dist/hooks/session-end/foreground-bootstrap.js');
    foreground.recordTeamLeaderTransition(frame.value.cwd, frame.value.session_id, frame.value.reason);
  } catch (error) {
    console.error('[session-end] Team leader transition marker not recorded:', error?.message ?? error);
  }
  if (USER_ENDED_REASONS.has(frame.value.reason)) {
    try { recordTurnEnd(await resolveOmcStateRoot(frame.value.cwd), frame.value.session_id); } catch { /* the turn record is advisory */ }
  }
  // The Stream Deck entry of a session that ends is removed: no prompt of it can be answered any more.
  clearDeckEntry(frame.value.session_id);
  if (process.env.OMC_KEEP_AWAKE === '1') {
    try {
      const { releaseLease } = await import('./lib/keep-awake.mjs');
      releaseLease(frame.value.session_id);
    } catch { /* keep-awake never breaks the hook */ }
  }
  // The observer of the project turns the queued tool calls of this session into observations, in the background.
  await recordSessionEnd(frame.value.cwd, frame.value.session_id);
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
  if (process.env.OMC_WISHLIST === '1') {
    // The questions of this session go to the next session of the project from now on, until it runs again (lib/wishlist.mjs).
    try {
      const wishlist = await import('./lib/wishlist.mjs');
      const { resolveOmcStateRoot } = await import('./lib/state-root.mjs');
      wishlist.markAskSessionEnded(await resolveOmcStateRoot(wishlist.sharedProjectDir(frame.value.cwd)), frame.value.session_id);
    } catch (error) {
      console.error('[session-end] Question marker not written:', error?.message ?? error);
    }
  }
  try {
    // With no loaded module the property read throws, and the catch prints the fallback.
    console.log(JSON.stringify(await foreground.publishSessionEndBootstrap(frame.value)));
  } catch {
    console.log(JSON.stringify(fallback));
  }
  // The Herdr report comes last: it is advisory, and a slow Herdr socket or a contended seq lock must not delay the seal.
  if (process.env.OMC_HERDR_BRIDGE === '1') await import('./lib/herdr-bridge.mjs').then((m) => m.reportHerdrHook('SessionEnd', frame.value), () => {});
}

if (!isMainThread || (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))) void runSessionEndHook();
