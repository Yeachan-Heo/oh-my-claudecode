#!/usr/bin/env node
/* global process, console */

// PostCompact: the host has just compacted the conversation, so earlier tool results may be gone. The read placeholder
// (lib/read-dedup.mjs) forgets every file it held for this session. The host ignores this hook's output.

import { join } from 'path';
import { readStdin } from './lib/stdin.mjs';
import { clearReadDedupSession, readDedupEnabled } from './lib/read-dedup.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';

async function main() {
  try {
    const input = await readStdin();
    let data = {};
    try { data = JSON.parse(input); } catch { /* no payload: nothing to forget */ }
    const sessionId = typeof data.session_id === 'string' ? data.session_id : '';
    if (readDedupEnabled() && sessionId) {
      const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
      clearReadDedupSession(join(await resolveOmcStateRoot(cwd), 'state'), sessionId);
    }
  } catch {
    // Fail open: records that were not forgotten are refused once, and the identical repeat goes through.
  }
  console.log(JSON.stringify({ continue: true }));
}

main();
