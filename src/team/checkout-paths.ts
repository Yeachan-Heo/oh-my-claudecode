// Whether a path of the Git configuration exists in a checkout or in a tree, with its links followed.
import { execFileSync } from 'node:child_process';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { safeRealpath } from '../lib/safe-realpath.js';
import { gitOutput, gitOutputRaw } from './merge-git.js';


/**
 * A relative private path such as .git/hooks or .git/merge-attrs means the
 * leader checkout's own Git directory. Forwarded to the scratch merger, where
 * .git is a file, it would find no file; turn it into the absolute path it has
 * in the leader checkout. Compare real paths so a symlinked checkout path still
 * matches the resolved Git directory, but keep a directory that is a symlink
 * outside the Git directory: that path is still inside the Git directory as
 * configured. Versioned paths (.husky, merge.attrs) stay relative so the
 * checkout that runs Git resolves them, and a linked worktree keeps native
 * resolution (no `.git/hooks`).
 */
export function absoluteLeaderPrivatePath(cwd: string, value: string): string | undefined {
  if (!value || isAbsolute(value)) return undefined;
  // The file the leader checkout opens: `link/..` is the parent of the link target, not of the link.
  const resolved = cleanCheckoutPath(cwd, value).absolute;
  let gitDir: string;
  try {
    gitDir = safeRealpath(gitOutput(cwd, 'rev-parse', '--absolute-git-dir'));
  } catch {
    return undefined;
  }
  const insideGitDir = (candidate: string): boolean => {
    const pathInGitDir = relative(gitDir, candidate);
    return pathInGitDir !== '..' && !pathInGitDir.startsWith(`..${sep}`) && !isAbsolute(pathInGitDir);
  };
  if (!insideGitDir(safeRealpath(resolved)) && !insideGitDir(resolve(safeRealpath(cwd), value))) return undefined;
  return resolved;
}

function isInsidePath(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * A config path without `.`, `..` and repeated separators. The filesystem
 * resolves `link/..` to the parent of the link target, so a symlink is followed
 * where a parent segment leaves it and kept otherwise: a program can depend on
 * the name it is started with. `tracked` holds the names Git may know the path
 * by inside the checkout: as written, and with every symlink followed (`.` is
 * the checkout itself). A relative path that leaves the checkout has none, even
 * if it returns later.
 */
export function cleanCheckoutPath(cwd: string, path: string): { absolute: string; tracked: string[] } {
  const roots = [resolve(cwd), safeRealpath(cwd)];
  const insideRoot = (candidate: string): boolean => roots.some(root => isInsidePath(root, candidate));
  const absoluteInput = isAbsolute(path);
  let current = absoluteInput ? parse(path).root : roots[0];
  let stayedInside = true;
  for (const part of path.slice(absoluteInput ? current.length : 0).split(process.platform === 'win32' ? /[\\/]+/ : /\/+/)) {
    if (!part || part === '.') continue;
    current = part === '..' ? dirname(safeRealpath(current)) : join(current, part);
    if (!absoluteInput && !insideRoot(current)) stayedInside = false;
  }
  if (!stayedInside) return { absolute: current, tracked: [] };
  const tracked = [current, safeRealpath(current)].flatMap((candidate) => {
    const root = roots.find(value => isInsidePath(value, candidate));
    return root === undefined ? [] : [relative(root, candidate).split(sep).join('/') || '.'];
  });
  return { absolute: current, tracked: [...new Set(tracked)] };
}

export function leaderTracksName(cwd: string, name: string): boolean {
  if (name === '.') return true;
  try {
    // The name is a path, not a pattern: `checks[1]` must not match a tracked `checks1`.
    gitOutput(cwd, '--literal-pathspecs', 'ls-files', '--error-unmatch', '--', name);
    return true;
  } catch {
    return false;
  }
}

export function leaderTracksPath(cwd: string, path: string): boolean {
  return cleanCheckoutPath(cwd, path).tracked.some(name => leaderTracksName(cwd, name));
}

export function treeTracksName(cwd: string, tree: string | undefined, name: string): boolean {
  if (!tree) return false;
  try {
    gitOutput(cwd, 'cat-file', '-e', `${tree}:${name === '.' ? '' : name}`);
    return true;
  } catch {
    return false;
  }
}

/** A path inside the checkout, relative to its root, with symlinks and `..` left for the checkout that opens it. */
export function unresolvedCheckoutPath(cwd: string, path: string): string | undefined {
  const toSlashes = (value: string): string => process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
  let name = toSlashes(path);
  if (isAbsolute(path)) {
    const root = [resolve(cwd), safeRealpath(cwd)].map(value => `${toSlashes(value)}/`).find(value => name.startsWith(value));
    if (root === undefined) return undefined;
    name = name.slice(root.length);
  }
  return name.split('/').filter(part => part && part !== '.').join('/') || undefined;
}

/**
 * Asks Git for one `tree:path` object record, using NUL-delimited input when Git supports `cat-file -Z`. Git before
 * 2.43 rejects -Z as a usage error; without it a newline-delimited request is used. The whole answer is kept, because
 * a link that leaves the tree has its target on the second line. A query that cannot be delimited that way is
 * undecidable (undefined), so callers fail closed.
 */
export function catFileBatchCheck(cwd: string, tree: string, queryPath: string, symlinksEnabled: boolean): string | undefined {
  const query = `${tree}:${queryPath}`;
  const follow = symlinksEnabled ? ['--follow-symlinks'] : [];
  const normalize = (line: string): string => (line.startsWith(`${tree}:`) ? line.slice(tree.length + 1) : line);
  try {
    const output = execFileSync('git', ['cat-file', '--batch-check', '-Z', ...follow], {
      cwd,
      input: `${query}\0`,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    });
    return output.split('\0').filter((part) => part !== '').map(normalize).join('\0');
  } catch (err) {
    const failure = err as { status?: unknown; stderr?: unknown };
    const stderr = String(failure.stderr ?? '');
    if (failure.status !== 129 && !/unknown (?:switch|option)|usage:/i.test(stderr)) throw err;
  }
  if (/[\r\n]/.test(query)) return undefined;
  const output = execFileSync('git', ['cat-file', '--batch-check', ...follow], {
    cwd,
    input: `${query}\n`,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  });
  return normalize(output.replace(/\n$/, ''));
}

/** True when the path exists in a checkout of `tree`, following the symlinks of that tree and not those on disk. */
export function treeResolvesPath(cwd: string, tree: string | undefined, path: string | undefined, symlinksEnabled = true): boolean {
  if (!tree || !path) return false;
  try {
    const object = catFileBatchCheck(cwd, tree, path, symlinksEnabled);
    // A newline path cannot be delimited without -Z: keep treating it as tracked so it is not moved to the leader.
    if (object === undefined) return true;
    return object.split('\0').some((part) => /^[0-9a-f]+ (?:blob|tree) \d+$/.test(part));
  } catch {
    return false; // Git refuses a path that leaves the repository.
  }
}

/**
 * Where a checkout of `tree` finds the path: 'tree' for a versioned file or directory, or the absolute path that the
 * symlinks of the tree lead to in the leader's Git directory, among its untracked files or outside the checkout.
 * Undefined when the tree has neither the path nor a symlink on it.
 */
function treePathLocation(cwd: string, tree: string | undefined, path: string | undefined, symlinksEnabled = true): string | undefined {
  if (!tree || !path) return undefined;
  if (treeResolvesPath(cwd, tree, path, symlinksEnabled)) return 'tree';
  const rest = path.split('/');
  const followed: string[] = [];
  let links = 0;
  /** Continues at an absolute path if it is inside the checkout, and returns it otherwise. */
  const enter = (target: string): string | undefined => {
    // Follow symlinks on disk before `..`, as the filesystem does: `link/..` is the parent of the link target.
    const resolved = cleanCheckoutPath(cwd, target).absolute;
    const inside = unresolvedCheckoutPath(cwd, resolved);
    if (inside === undefined) return resolved;
    rest.splice(0, rest.length, ...inside.split('/'));
    followed.length = 0;
    return undefined;
  };
  while (rest.length > 0) {
    const part = rest.shift()!;
    if (!part || part === '.') continue;
    if (part === '..') {
      if (followed.pop() !== undefined) continue;
      if (links === 0) return undefined;
      const outside = enter([safeRealpath(cwd), '..', ...rest].join('/'));
      if (outside !== undefined) return outside;
      continue;
    }
    if (followed.length === 0 && part === '.git') return absoluteLeaderPrivatePath(cwd, ['.git', ...rest].join('/'));
    followed.push(part);
    const name = followed.join('/');
    try {
      if (!gitOutput(cwd, '--literal-pathspecs', 'ls-tree', '--full-tree', tree, '--', name).startsWith('120000 ')) continue;
      // With core.symlinks off Git materializes a 120000 entry as a plain file and never follows it.
      if (!symlinksEnabled) return undefined;
      const target = gitOutputRaw(cwd, 'cat-file', 'blob', `${tree}:${name}`);
      links += 1;
      if (links > 40) return undefined;
      if (isAbsolute(target)) {
        const outside = enter([target, ...rest].join('/'));
        if (outside !== undefined) return outside;
        continue;
      }
      followed.pop();
      rest.unshift(...target.split('/'));
    } catch {
      return undefined;
    }
  }
  if (links === 0) return undefined;
  const name = followed.join('/');
  return treeResolvesPath(cwd, tree, name, symlinksEnabled) ? 'tree' : join(safeRealpath(cwd), name);
}

/**
 * The hooks path when the merge decides whether it is versioned or where a symlink on it leads. Hooks run
 * after the merge updated the files, so the worker's version counts if the worker changed it, and the leader's otherwise.
 */
export function mergedHooksPath(cwd: string, path: string, incomingTree: string | undefined, symlinksEnabled = true): string | undefined {
  const unresolved = unresolvedCheckoutPath(cwd, path);
  const incoming = treePathLocation(cwd, incomingTree, unresolved, symlinksEnabled);
  let base: string | undefined;
  if (incomingTree && unresolved) {
    try {
      base = gitOutput(cwd, 'merge-base', '--', 'HEAD', incomingTree);
    } catch {
      // Without a common commit, everything in the incoming tree is new.
    }
  }
  const changed = incoming !== treePathLocation(cwd, base, unresolved, symlinksEnabled);
  if (changed && incoming === 'tree') return unresolved;
  const current = treePathLocation(cwd, 'HEAD', unresolved, symlinksEnabled);
  // The worker deleted the path, so the merged checkout has no hooks there.
  if (changed && incoming === undefined && current !== undefined) return unresolved;
  const location = changed ? incoming : current;
  if (location === undefined || location === 'tree') return undefined;
  // One side can have the symlink and the other the versioned directory it leads to.
  const target = unresolvedCheckoutPath(cwd, location);
  return [incomingTree, 'HEAD'].some(tree => treeResolvesPath(cwd, tree, target, symlinksEnabled)) ? target : location;
}

export function treeTracksPath(cwd: string, tree: string | undefined, path: string, symlinksEnabled = true): boolean {
  if (!tree) return false;
  if (treeResolvesPath(cwd, tree, unresolvedCheckoutPath(cwd, path), symlinksEnabled)) return true;
  return cleanCheckoutPath(cwd, path).tracked.some(name => treeTracksName(cwd, tree, name));
}
