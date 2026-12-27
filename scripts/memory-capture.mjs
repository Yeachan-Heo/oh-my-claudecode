#!/usr/bin/env node

/**
 * Stop Hook: Memory Capture (OMC_MEMORY_CAPTURE=1)
 * Reads the user's words of the turns since the last run and writes the lines that match a trigger to the memory
 * inbox as candidates. Candidates wait there for `omc memory inbox`; nothing reaches a trusted store from this hook.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readStdin } from './lib/stdin.mjs';

const CAPTURE_MODULE = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'hooks', 'memory-capture', 'capture.js');

// Debug logging helper - gated behind OMC_DEBUG env var
const debugLog = (...args) => {
  if (process.env.OMC_DEBUG) console.error('[omc:debug:memory-capture]', ...args);
};

async function main() {
  const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((hook) => hook.trim());
  if (
    process.env.DISABLE_OMC === '1' ||
    process.env.DISABLE_OMC === 'true' ||
    skipHooks.includes('memory-capture')
  ) {
    console.log(JSON.stringify({ continue: true }));
    return;
  }

  try {
    const input = await readStdin();
    if (process.env.OMC_MEMORY_CAPTURE === '1') {
      const data = JSON.parse(input);
      const { captureMemoryCandidates } = await import(pathToFileURL(CAPTURE_MODULE).href);
      await captureMemoryCandidates({
        cwd: data.cwd || data.directory || process.cwd(),
        sessionId: data.session_id || data.sessionId || '',
        transcriptPath: data.transcript_path || data.transcriptPath,
      });
    }
  } catch (error) {
    // Capture is best effort: a failure never blocks the stop.
    debugLog('capture failed:', error?.message ?? error);
  }

  console.log(JSON.stringify({ continue: true }));
}

main();
