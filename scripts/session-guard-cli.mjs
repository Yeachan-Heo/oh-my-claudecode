#!/usr/bin/env node
// Session guard CLI: sets the careful mode and the freeze of the current Claude Code session, read by the PreToolUse hook
// when OMC_SESSION_GUARD=1 (see lib/session-guard.mjs). The session is CLAUDE_CODE_SESSION_ID. Exit 0 on success, 2 when the
// command, the session or the directory is missing or wrong; a failed run leaves the state as it was.
//
// Usage: session-guard-cli.mjs guard <dir> | careful | freeze <dir> | unfreeze | off | status

import process from 'node:process';
import { realpathSync, statSync } from 'fs';
import { join, resolve } from 'path';
import { readGuardState, removeGuardState, writeGuardState } from './lib/session-guard.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const USAGE = 'usage: session-guard-cli.mjs guard <dir> | careful | freeze <dir> | unfreeze | off | status';

class UsageError extends Error {}

// The directory that a freeze names: its real path, which must exist and be a directory.
function frozenDirectory(dir) {
  if (typeof dir !== 'string' || dir === '') throw new UsageError(USAGE);
  let real;
  try {
    real = realpathSync(resolve(process.cwd(), dir));
  } catch {
    throw new UsageError(`no such directory: ${dir}`);
  }
  if (!statSync(real).isDirectory()) throw new UsageError(`not a directory: ${dir}`);
  return real;
}

function describe(state) {
  if (!state) return ['careful: off', 'frozen to: none'];
  return [`careful: ${state.careful ? 'on' : 'off'}`, `frozen to: ${state.freeze ?? 'none'}`];
}

// Runs one command against the state of the session and returns the lines to print.
function run(command, args, sessionId, stateDir) {
  const existing = readGuardState(stateDir, sessionId);
  const set = (careful, freeze) => {
    if (!careful && freeze === null) {
      removeGuardState(stateDir, sessionId);
      return describe(null);
    }
    const state = { careful, freeze, since: existing?.since ?? new Date().toISOString() };
    writeGuardState(stateDir, sessionId, state);
    return describe(state);
  };
  switch (command) {
    case 'guard': {
      const freeze = frozenDirectory(args[0]);
      return set(true, freeze);
    }
    case 'careful':
      return set(true, existing?.freeze ?? null);
    case 'freeze': {
      const freeze = frozenDirectory(args[0]);
      return set(existing?.careful ?? false, freeze);
    }
    case 'unfreeze':
      return set(existing?.careful ?? false, null);
    case 'off':
      removeGuardState(stateDir, sessionId);
      return describe(null);
    case 'status':
      return describe(existing);
    default:
      throw new UsageError(USAGE);
  }
}

async function main(argv) {
  const [command, ...args] = argv;
  if (!command) throw new UsageError(USAGE);
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID ?? '';
  if (sessionId === '') throw new UsageError('CLAUDE_CODE_SESSION_ID is not set: run the guard from a Claude Code session');
  const stateDir = join(await resolveOmcStateRoot(process.cwd()), 'state');
  for (const line of run(command, args, sessionId, stateDir)) process.stdout.write(`${line}\n`);
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`session-guard: ${error.message}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
});
