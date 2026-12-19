#!/usr/bin/env node
import process from 'node:process';
import { readStdin } from './lib/stdin.mjs';

async function main() {
  // Read stdin (timeout-protected, see issue #240/#459)
  const input = await readStdin();

  try {
    const data = JSON.parse(input);
    const { processPostCompact } = await import('../dist/hooks/post-compact/index.js');
    // Nothing goes to stdout: the notification is sent by a detached child.
    await processPostCompact(data);
  } catch (error) {
    process.stderr.write(`[post-compact] Error: ${error.message}\n`);
  }
}

main();
