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
  // The wiki capture intent is sealed first. The core bootstrap below starts the one worker, after both intents are durable.
  // A failure in one part does not skip the other.
  try {
    const { publishWikiSessionEndBootstrap } = await import('../dist/hooks/session-end/wiki-foreground-bootstrap.js');
    await publishWikiSessionEndBootstrap(frame.value);
  } catch (error) {
    console.error('[session-end] Wiki capture intent not sealed:', error.message);
  }
  try {
    const { publishSessionEndBootstrap } = await import('../dist/hooks/session-end/foreground-bootstrap.js');
    console.log(JSON.stringify(await publishSessionEndBootstrap(frame.value)));
  } catch {
    console.log(JSON.stringify(fallback));
  }
}

if (!isMainThread || (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))) void runSessionEndHook();
