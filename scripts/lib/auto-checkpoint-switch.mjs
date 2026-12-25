// Whether automatic checkpoints are on for a directory. OMC_AUTO_CHECKPOINT=0 turns them off; =1 turns them on everywhere (outside
// git they go to the shadow repository); unset turns them on in a git repository only. Read by the UserPromptSubmit and PreToolUse
// hooks before they load auto-checkpoint.mjs, so this module imports nothing but node built-ins.

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** Whether `cwd` lies in a git repository: a `.git` entry (a directory, or a file in a linked worktree) in it or an ancestor. */
export function insideGitRepo(cwd) {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

export function autoCheckpointsOn(cwd, env = process.env) {
  if (env.OMC_AUTO_CHECKPOINT === '0') return false;
  if (env.OMC_AUTO_CHECKPOINT === '1') return true;
  return insideGitRepo(cwd);
}
