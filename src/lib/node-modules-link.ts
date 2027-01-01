/**
 * Links the packages a leader checkout installed into a worker worktree, and removes those links again.
 *
 * A linked package is a symbolic link into the leader's node_modules. Everything the worker installs or writes
 * stays inside the worktree, and removal never follows a link into the leader: only links are unlinked, and
 * directories are removed only when they are empty.
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export type NodeModulesLinkSkip =
  | 'no_package_json'
  | 'no_node_modules'
  | 'already_present'
  | 'workspaces'
  | 'different_dependencies'
  | 'not_ignored'
  | 'failed';

export type NodeModulesLinkResult =
  | { linked: true; count: number }
  | { linked: false; reason: NodeModulesLinkSkip; detail?: string };

export interface NodeModulesUnlinkResult {
  /** Links into the leader's node_modules that this call removed. */
  removed: number;
  /**
   * What still points into the leader or may hold such a link: a link that could not be removed, a link left alone because
   * node_modules is tracked, or a directory that could not be read.
   */
  remaining: string[];
}

/** Files that must hold the same bytes in the leader and the worktree, or the leader's packages may not fit. */
const DEPENDENCY_FILES = [
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
];

/** An entry the current call created, so a failed call can remove exactly those. */
interface Created {
  path: string;
  kind: 'dir' | 'file' | 'link';
}

/** The leader's node_modules and the worktree's, for deciding whether a link points into the leader. */
interface LeaderContext {
  workerModules: string;
  leaderModules: string;
  /** The leader's node_modules as written and as resolved, since a link may hold either spelling. */
  leaderRoots: string[];
}

/**
 * Gives the worktree the leader's installed packages as links, so tools that read ./node_modules directly
 * resolve them. Never throws: the result says what was linked, or why nothing was.
 */
export function linkNodeModules(repoRoot: string, worktreePath: string): NodeModulesLinkResult {
  const leaderModules = resolve(repoRoot, 'node_modules');
  const workerModules = join(worktreePath, 'node_modules');
  const created: Created[] = [];
  try {
    if (!existsSync(join(repoRoot, 'package.json')) || !existsSync(join(worktreePath, 'package.json'))) {
      return { linked: false, reason: 'no_package_json' };
    }
    if (!followedStat(leaderModules)?.isDirectory()) {
      return { linked: false, reason: 'no_node_modules' };
    }
    if (lstatOrUndefined(workerModules) !== undefined) {
      return { linked: false, reason: 'already_present' };
    }
    if (hasWorkspaces(repoRoot, leaderModules)) {
      return { linked: false, reason: 'workspaces' };
    }
    if (dependencyFilesDiffer(repoRoot, worktreePath)) {
      return { linked: false, reason: 'different_dependencies' };
    }

    // git can only judge the ignore rule for a directory that exists, so the empty directory is made first.
    mkdirSync(workerModules);
    created.push({ path: workerModules, kind: 'dir' });
    if (!isIgnoredByGit(worktreePath)) {
      rollback(created);
      return { linked: false, reason: 'not_ignored' };
    }

    return { linked: true, count: linkPackages(leaderModules, workerModules, created) };
  } catch (err) {
    rollback(created);
    return { linked: false, reason: 'failed', detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Removes the links that point into the leader's node_modules, from the top level, from the scope directories and
 * from .bin. Plain files and directories are left alone, and so is any directory that still holds something.
 * Nothing is removed while git tracks files under node_modules, or when git cannot say: the links are only reported.
 * Errors are ignored: whatever cannot be removed stays where it is and is reported in remaining.
 */
export function unlinkNodeModules(repoRoot: string, worktreePath: string): NodeModulesUnlinkResult {
  const leaderModules = resolve(repoRoot, 'node_modules');
  const ctx: LeaderContext = {
    workerModules: join(worktreePath, 'node_modules'),
    leaderModules,
    leaderRoots: [leaderModules, realpathOrUndefined(leaderModules) ?? leaderModules],
  };
  const result: NodeModulesUnlinkResult = { removed: 0, remaining: [] };
  const mayRemove = !hasTrackedNodeModules(worktreePath);
  const visit = (link: string): void => {
    if (lstatOrUndefined(link)?.isSymbolicLink() !== true || !pointsIntoLeader(link, ctx)) return;
    if (mayRemove && removeLink(link)) result.removed += 1;
    else result.remaining.push(link);
  };

  const stat = lstatOrUndefined(ctx.workerModules);
  if (!stat) return result;
  if (stat.isSymbolicLink()) {
    visit(ctx.workerModules);
    return result;
  }
  if (!stat.isDirectory()) return result;

  for (const name of listEntries(ctx.workerModules, result)) {
    const entry = join(ctx.workerModules, name);
    const entryStat = lstatOrUndefined(entry);
    if (entryStat?.isSymbolicLink()) {
      visit(entry);
    } else if (entryStat?.isDirectory() && (name === '.bin' || name.startsWith('@'))) {
      for (const inner of listEntries(entry, result)) visit(join(entry, inner));
      if (mayRemove) tryIgnore(() => rmdirSync(entry));
    }
  }
  if (mayRemove) tryIgnore(() => rmdirSync(ctx.workerModules));
  return result;
}

/** The entry names of dir. A directory that cannot be read may hold a link into the leader, so it is reported instead. */
function listEntries(dir: string, result: NodeModulesUnlinkResult): string[] {
  try {
    return readdirSync(dir);
  } catch {
    result.remaining.push(dir);
    return [];
  }
}

/** Links every package of the leader's node_modules into workerModules. Returns the number of package links. */
function linkPackages(leaderModules: string, workerModules: string, created: Created[]): number {
  const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  let count = 0;
  for (const name of readdirSync(leaderModules)) {
    const source = join(leaderModules, name);
    const stat = followedStat(source);
    if (!stat) continue; // a broken link

    if (name === '.bin') {
      if (stat.isDirectory()) copyBinDirectory(source, join(workerModules, name), leaderModules, created);
      continue;
    }
    if (name.startsWith('.') || !stat.isDirectory()) continue;

    if (name.startsWith('@')) {
      // A scope is a real directory, so a package the worker adds under it stays out of the leader.
      const scopeDir = join(workerModules, name);
      mkdirSync(scopeDir);
      created.push({ path: scopeDir, kind: 'dir' });
      for (const inner of readdirSync(source)) {
        if (!followedStat(join(source, inner))?.isDirectory()) continue;
        const path = join(scopeDir, inner);
        symlinkSync(join(leaderModules, name, inner), path, directoryLinkType);
        created.push({ path, kind: 'link' });
        count += 1;
      }
      continue;
    }

    const path = join(workerModules, name);
    symlinkSync(source, path, directoryLinkType);
    created.push({ path, kind: 'link' });
    count += 1;
  }
  return count;
}

/**
 * Recreates .bin in the worktree. A relative link into the leader's node_modules keeps its text, so it resolves to the
 * worktree's own link to the same package. Other links are skipped, and regular files are copied with their mode.
 */
function copyBinDirectory(leaderBin: string, workerBin: string, leaderModules: string, created: Created[]): void {
  mkdirSync(workerBin);
  created.push({ path: workerBin, kind: 'dir' });
  for (const name of readdirSync(leaderBin)) {
    const source = join(leaderBin, name);
    const dest = join(workerBin, name);
    const stat = lstatOrUndefined(source);
    if (stat?.isSymbolicLink()) {
      const text = readlinkSync(source);
      if (isAbsolute(text) || !isWithin(leaderModules, resolve(leaderBin, text))) continue;
      const targetStat = followedStat(resolve(leaderBin, text));
      if (!targetStat) continue;
      symlinkSync(text, dest, targetStat.isDirectory() ? 'dir' : 'file');
      created.push({ path: dest, kind: 'link' });
    } else if (stat?.isFile()) {
      copyFileSync(source, dest);
      created.push({ path: dest, kind: 'file' });
      chmodSync(dest, stat.mode & 0o7777);
    }
  }
}

/** A workspace repository keeps its packages in the repository itself, so a copy of them would import the leader's files. */
function hasWorkspaces(repoRoot: string, leaderModules: string): boolean {
  const manifest: unknown = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8'));
  if (isRecord(manifest) && manifest.workspaces !== undefined && manifest.workspaces !== null) return true;

  const pnpmWorkspace = join(repoRoot, 'pnpm-workspace.yaml');
  if (existsSync(pnpmWorkspace) && /^packages\s*:/m.test(readFileSync(pnpmWorkspace, 'utf-8'))) return true;

  return hasWorkspaceMemberLink(repoRoot, leaderModules);
}

/** A package in the leader's node_modules that resolves to a path of the repository outside node_modules. */
function hasWorkspaceMemberLink(repoRoot: string, leaderModules: string): boolean {
  const realRoot = realpathSync(repoRoot);
  const realModules = realpathSync(leaderModules);
  const isMemberOutsideModules = (path: string): boolean => {
    const real = realpathOrUndefined(path);
    return real !== undefined && isWithin(realRoot, real) && !isWithin(realModules, real);
  };
  for (const name of readdirSync(leaderModules)) {
    const entry = join(leaderModules, name);
    if (isMemberOutsideModules(entry)) return true;
    if (name.startsWith('@') && followedStat(entry)?.isDirectory()) {
      for (const inner of readdirSync(entry)) {
        if (isMemberOutsideModules(join(entry, inner))) return true;
      }
    }
  }
  return false;
}

function dependencyFilesDiffer(repoRoot: string, worktreePath: string): boolean {
  return DEPENDENCY_FILES.some((name) => {
    const leader = readOptional(join(repoRoot, name));
    const worker = readOptional(join(worktreePath, name));
    if (leader === undefined || worker === undefined) return leader !== worker;
    return !leader.equals(worker);
  });
}

/** True when git tracks anything under node_modules, or cannot say: such a copy's links are not OMC's to remove. */
function hasTrackedNodeModules(worktreePath: string): boolean {
  try {
    return execFileSync('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', 'ls-files', '--', 'node_modules'], {
      cwd: worktreePath,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    }).trim() !== '';
  } catch {
    return true;
  }
}

function isIgnoredByGit(worktreePath: string): boolean {
  try {
    execFileSync('git', ['-c', 'core.fsmonitor=false', '--no-optional-locks', 'check-ignore', '-q', '--', 'node_modules'], {
      cwd: worktreePath,
      stdio: 'pipe',
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/** True when the link at linkPath leads into the leader's node_modules, whether its target is absolute or relative. */
function pointsIntoLeader(linkPath: string, ctx: LeaderContext): boolean {
  try {
    const target = linkTarget(linkPath, readlinkSync(linkPath), ctx);
    if (ctx.leaderRoots.some((root) => isWithin(root, target))) return true;
    const real = realpathOrUndefined(target);
    return real !== undefined && ctx.leaderRoots.some((root) => isWithin(root, real));
  } catch {
    return false;
  }
}

/**
 * Where the link at linkPath leads. An absolute target is taken as written, and a relative one from the directory of the
 * link. The exception is a .bin entry whose package is itself a link into the leader: copyBinDirectory keeps the text of
 * such a link, so that text is read where the leader keeps the same link.
 */
function linkTarget(linkPath: string, text: string, ctx: LeaderContext): string {
  if (isAbsolute(text)) return text;
  if (dirname(linkPath) === join(ctx.workerModules, '.bin') && packageIsLeaderLink(linkPath, text, ctx)) {
    const counterpart = join(ctx.leaderModules, relative(ctx.workerModules, linkPath));
    return resolve(dirname(counterpart), text);
  }
  return resolve(dirname(linkPath), text);
}

/** True when the package a .bin link reaches in the copy is itself a link into the leader. */
function packageIsLeaderLink(linkPath: string, text: string, ctx: LeaderContext): boolean {
  const pkg = packageDirOf(resolve(dirname(linkPath), text), ctx.workerModules);
  return pkg !== undefined && lstatOrUndefined(pkg)?.isSymbolicLink() === true && pointsIntoLeader(pkg, ctx);
}

/** The package directory (the name, or the scope and the name) that path lies in under workerModules. */
function packageDirOf(path: string, workerModules: string): string | undefined {
  if (path === workerModules || !isWithin(workerModules, path)) return undefined;
  const parts = relative(workerModules, path).split(sep);
  const depth = (parts[0] ?? '').startsWith('@') ? 2 : 1;
  return join(workerModules, ...parts.slice(0, depth));
}

/**
 * Removes a link without touching its target. A Windows junction refuses unlink, but rmdir removes the link alone.
 * Returns whether the link is gone afterwards.
 */
function removeLink(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch {
    tryIgnore(() => {
      if (lstatSync(path).isSymbolicLink()) rmdirSync(path);
    });
    return lstatOrUndefined(path) === undefined;
  }
}

/** Removes what a failed or abandoned call created, innermost first. */
function rollback(created: Created[]): void {
  for (const item of [...created].reverse()) {
    tryIgnore(() => {
      if (item.kind === 'link') removeLink(item.path);
      else if (item.kind === 'dir') rmdirSync(item.path);
      else unlinkSync(item.path);
    });
  }
}

/** True when child is parent itself or lies under it. */
function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel.split(sep)[0] !== '..' && !isAbsolute(rel));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptional(path: string): Buffer | undefined {
  return existsSync(path) ? readFileSync(path) : undefined;
}

function followedStat(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function realpathOrUndefined(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function tryIgnore(action: () => void): void {
  try {
    action();
  } catch {
    /* best effort: what cannot be removed stays */
  }
}
