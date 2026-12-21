#!/usr/bin/env node
// Entry of the change window wrappers (scripts/change-window-hooks/).
// Usage: change-window-hook.mjs hook <hook name> <previous hooks directory> [git hook arguments...]
//        change-window-hook.mjs ssh [ssh arguments...]
import process from 'node:process';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { runClientHook, runSshRoute } from './lib/change-window.mjs';

// The hook runs in the repository, so a `git` in its root must not shadow the one on PATH (Windows).
hardenWindowsExeSearch();

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'hook' && rest.length >= 2) {
    const [name, previousDir, ...args] = rest;
    process.exitCode = runClientHook({ name, previousDir, args });
  } else if (command === 'ssh') {
    process.exitCode = runSshRoute({ args: rest });
  } else {
    process.stderr.write('usage: change-window-hook.mjs hook <hook name> <previous hooks directory> [args...] | ssh [args...]\n');
    process.exitCode = 2;
  }
} catch (error) {
  // Fail closed: an error in the window check blocks the git operation rather than letting it through.
  process.stderr.write(`change window: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
