// The path walker of the file guards: where the kernel reaches a path, link by link. Shared by the plan write guard
// (pre-tool-enforcer.mjs) and the session guard (session-guard.mjs), so both read a link the same way.

import process from 'node:process';
import { lstatSync, realpathSync } from 'fs';
import { dirname, isAbsolute, join, parse } from 'path';

// The path the kernel reaches for `filePath`, walked from `cwd` one component at a time on the raw text: a link is followed
// where it stands, so ".." after a link goes to the parent of the link target, not to the parent of the link. A component that
// does not exist has no link below it; the rest is walked as text and a ".." after it only removes it again. With `followLast`
// false the last component is not followed: the result is the real path of its directory joined with its name, which may be a
// link. Returns null when a component cannot be resolved (a link that dangles or loops, a file used as a directory).
export function walkKernelPath(filePath, cwd, followLast = true) {
  try {
    const root = isAbsolute(filePath) ? parse(filePath).root : '';
    let current = realpathSync.native(root || cwd);
    let missing = 0;
    const parts = filePath.slice(root.length).split(process.platform === 'win32' ? /[\\/]+/ : /\/+/).filter((part) => part !== '' && part !== '.');
    for (const [index, part] of parts.entries()) {
      if (part === '..') {
        current = dirname(current);
        if (missing > 0) missing -= 1;
        continue;
      }
      const next = join(current, part);
      if (missing === 0) {
        try {
          lstatSync(next);
        } catch (error) {
          if (error?.code !== 'ENOENT') return null;
          missing = 1;
          current = next;
          continue;
        }
        current = followLast || index < parts.length - 1 ? realpathSync.native(next) : next;
      } else {
        missing += 1;
        current = next;
      }
    }
    return current;
  } catch {
    return null;
  }
}

// The tools that write a file, and the input fields that name the path they write (the first non-blank one of a call is the target).
export const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
export const WRITE_PATH_FIELDS = ['file_path', 'filePath', 'notebook_path', 'path', 'file'];
