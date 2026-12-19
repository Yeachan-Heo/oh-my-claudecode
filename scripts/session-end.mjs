#!/usr/bin/env node
import { readSessionEndFrame } from './lib/stdin.mjs';
import { isMainThread } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const fallback = { continue: true, suppressOutput: true };

export async function runSessionEndHook() {
  const frame = await readSessionEndFrame();
  if (frame.status !== 'ok') {
    console.log(JSON.stringify(fallback));
    return;
  }
  if (process.env.OMC_KEEP_AWAKE === '1') {
    try {
      const { releaseLease } = await import('./lib/keep-awake.mjs');
      releaseLease(frame.value.session_id);
    } catch { /* keep-awake never breaks the hook */ }
  }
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
    const intent = buildWikiSessionEndCaptureIntent({ cwd, session_id: sessionId });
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
