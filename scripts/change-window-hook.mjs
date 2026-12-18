#!/usr/bin/env node
// Entry of the change window hook wrappers (scripts/change-window-hooks/wrapper.sh).
// Usage: change-window-hook.mjs hook <hook name> <previous hooks directory> [git hook arguments...]
import process from 'node:process';
import { runClientHook } from './lib/change-window.mjs';

const [command, name, previousDir, ...args] = process.argv.slice(2);
if (command !== 'hook' || !name || !previousDir) {
  process.stderr.write('usage: change-window-hook.mjs hook <hook name> <previous hooks directory> [args...]\n');
  process.exitCode = 2;
} else {
  try {
    process.exitCode = runClientHook({ name, previousDir, args });
  } catch (error) {
    // Fail closed: an error in the window check blocks the git operation rather than letting it through.
    process.stderr.write(`change window: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
