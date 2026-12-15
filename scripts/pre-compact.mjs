#!/usr/bin/env node
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
import { readStdin } from './lib/stdin.mjs';

async function main() {
  // Read stdin (timeout-protected, see issue #240/#459)
  const input = await readStdin();

  try {
    const data = JSON.parse(input);
    const { processPreCompact } = await import('../dist/hooks/pre-compact/index.js');
    // The checkpoint is written by processPreCompact. Nothing goes to stdout:
    // Claude Code takes PreCompact stdout as a compaction instruction.
    await processPreCompact(data);
  } catch (error) {
    console.error('[pre-compact] Error:', error.message);
  }
}

main();
