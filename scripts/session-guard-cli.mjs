#!/usr/bin/env node
// Session guard CLI: sets the careful mode and the freeze of the current Claude Code session, read by the PreToolUse hook
// when OMC_SESSION_GUARD=1 (see lib/session-guard.mjs). The session is CLAUDE_CODE_SESSION_ID. Exit 0 on success, 2 when the
// command, the session or the directory is missing or wrong; a failed run leaves the state as it was.
//
// Usage: session-guard-cli.mjs guard <dir> | careful | freeze <dir> | unfreeze | off | status. A bare <dir> is `guard <dir>`. The directory is
// one argument: a path with a space must be quoted, and a split path exits 2 instead of freezing its first word.
// The hook reads the state only when OMC_SESSION_GUARD=1 is set in the environment that started Claude Code; the output says so when it is not.

import process from 'node:process';
import { statSync } from 'fs';
import { guardOmcRoot, readGuardState, removeGuardState, writeGuardState } from './lib/session-guard.mjs';
import { walkKernelPath } from './lib/kernel-path.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const USAGE = 'usage: session-guard-cli.mjs guard <dir> | careful | freeze <dir> | unfreeze | off | status';

class UsageError extends Error {}

// The directory that a freeze names: its real path, which must exist and be a directory. The hook's kernel path walker
// resolves the raw path component by component, so a `..` after a symlink goes to the parent of the link target too.
function frozenDirectory(dir) {
  if (typeof dir !== 'string' || dir === '') throw new UsageError(USAGE);
  const real = walkKernelPath(dir, process.cwd(), true);
  let stats = null;
  if (real !== null) {
    try {
      stats = statSync(real);
    } catch {
      stats = null;
    }
  }
  if (stats === null) throw new UsageError(`no such directory: ${dir}`);
  if (!stats.isDirectory()) throw new UsageError(`not a directory: ${dir}`);
  return real;
}

function describe(state) {
  if (!state) return ['careful: off', 'frozen to: none'];
  return [`careful: ${state.careful ? 'on' : 'off'}`, `frozen to: ${state.freeze ?? 'none'}`];
}

// Runs one command against the state of the session and returns the lines to print.
async function run(command, args, sessionId, omcRoot) {
  const existing = await readGuardState(omcRoot, sessionId);
  const set = async (careful, freeze) => {
    if (!careful && freeze === null) {
      await removeGuardState(omcRoot, sessionId);
      return describe(null);
    }
    const state = { careful, freeze, since: existing?.since ?? new Date().toISOString() };
    await writeGuardState(omcRoot, sessionId, state);
    return describe(state);
  };
  switch (command) {
    case 'guard': {
      if (args.length > 1) throw new UsageError(USAGE);
      const freeze = frozenDirectory(args[0]);
      return set(true, freeze);
    }
    case 'careful':
      return set(true, existing?.freeze ?? null);
    case 'freeze': {
      if (args.length > 1) throw new UsageError(USAGE);
      const freeze = frozenDirectory(args[0]);
      return set(existing?.careful ?? false, freeze);
    }
    case 'unfreeze':
      return set(existing?.careful ?? false, null);
    case 'off':
      await removeGuardState(omcRoot, sessionId);
      return describe(null);
    case 'status':
      return describe(existing);
    default:
      // A bare directory is the guard command. A word that is no directory fails in frozenDirectory with exit 2.
      if (args.length > 0) throw new UsageError(USAGE);
      return set(true, frozenDirectory(command));
  }
}

// The line that says the hook will not enforce the state, when the switch is not set in this environment.
function switchWarning() {
  return process.env.OMC_SESSION_GUARD === '1' ? [] : ['WARNING: OMC_SESSION_GUARD is not 1 in this environment, so the hook enforces nothing until it is set in the environment that starts Claude Code.'];
}

async function main(argv) {
  const [command, ...args] = argv;
  if (!command) throw new UsageError(USAGE);
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID ?? '';
  if (sessionId === '') throw new UsageError('CLAUDE_CODE_SESSION_ID is not set: run the guard from a Claude Code session');
  for (const line of [...(await run(command, args, sessionId, guardOmcRoot())), ...switchWarning()]) process.stdout.write(`${line}\n`);
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`session-guard: ${error.message}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
});
