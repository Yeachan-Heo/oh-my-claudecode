// Whether automatic checkpoints are on for a directory. OMC_AUTO_CHECKPOINT=0 turns them off; =1 turns them on everywhere (outside
// git they go to the shadow repository); unset turns them on in a git repository only. Read by the UserPromptSubmit and PreToolUse
// hooks before they load auto-checkpoint.mjs, so this module imports nothing but node built-ins.

import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

/** The root of the git repository `cwd` lies in (a `.git` entry, a directory or a file in a linked worktree, in it or an ancestor), or null. */
export function gitRoot(cwd) {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** A path with its symbolic links resolved; a path that does not exist stays as it is. */
function real(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** A repository root no automatic checkpoint takes: the filesystem root, the home directory, or a directory that holds the home directory. Both sides are compared by real path, so a HOME that is a link is no way around it. */
export function unsafeCheckpointRoot(root) {
  const top = real(root);
  const home = real(homedir());
  if (dirname(top) === top) return true;
  return home === top || home.startsWith(top.endsWith(sep) ? top : `${top}${sep}`);
}

export function autoCheckpointsOn(cwd, env = process.env) {
  if (env.OMC_AUTO_CHECKPOINT === '0') return false;
  const root = gitRoot(cwd);
  if (root !== null) return !unsafeCheckpointRoot(root);
  // Outside git only the switch turns checkpoints on, into the shadow repository.
  return env.OMC_AUTO_CHECKPOINT === '1';
}
