// The merger checkout: its creation, its content filters and its tracked attributes.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, sep } from 'node:path';
import { safeRealpath } from '../lib/safe-realpath.js';
import { unresolvedCheckoutPath } from './checkout-paths.js';
import { ensureDirWithMode } from './fs-utils.js';
import { gitExpandsConfigPath } from './leader-command-paths.js';
import { conversionArgs, leaderHookSource, leaderMergeConfig } from './leader-merge-config.js';
import { runHook } from './leader-publication.js';
import { canonicalConfigKey, configSettingsOverrides, type GitConfigSetting, hookConfigOverrides } from './merge-config.js';
import { GIT_OUTPUT_MAX_BUFFER, gitOutput, isDetachedHead, leaderWorktreePath, OPTIONAL_PATH_PREFIX } from './merge-git.js';


const isFilterSetting = (setting: GitConfigSetting): boolean => canonicalConfigKey(setting.key).startsWith('filter.');

/** Write the files again whose filter comes only from the leader's configuration, now that their programs are in place. */
function reconvertLeaderFilteredFiles(worktreePath: string, settings: GitConfigSetting[]): void {
  const filters = new Set(hookConfigOverrides(worktreePath, settings.filter(isFilterSetting))
    .map(({ key }) => key.slice('filter.'.length, key.lastIndexOf('.'))));
  if (filters.size === 0) return;
  const conversions = conversionArgs(worktreePath, settings);
  const run = (input: string, ...args: string[]): string => execFileSync(
    'git', ['-c', 'core.hooksPath=/dev/null', ...conversions.args, ...args], {
      cwd: worktreePath, input, encoding: 'latin1', stdio: 'pipe', windowsHide: true, maxBuffer: GIT_OUTPUT_MAX_BUFFER,
      env: { ...process.env, ...conversions.env },
    },
  );
  // latin1 keeps every byte of a path. Links and submodules are not converted.
  const files = run('', 'ls-files', '--stage', '-z').split('\0')
    .filter(entry => entry.startsWith('100')).map(entry => entry.slice(entry.indexOf('\t') + 1));
  if (files.length === 0) return;
  const attributes = run(`${files.join('\0')}\0`, 'check-attr', '-z', '--stdin', 'filter').split('\0');
  const filtered: string[] = [];
  for (let index = 0; index + 2 < attributes.length; index += 3) {
    if (filters.has(Buffer.from(attributes[index + 2]!, 'latin1').toString('utf-8'))) filtered.push(attributes[index]!);
  }
  if (filtered.length === 0) return;
  // Git does not write a file again that still matches its index entry.
  for (const path of filtered) rmSync(Buffer.from(`${Buffer.from(worktreePath).toString('latin1')}/${path}`, 'latin1'), { force: true });
  run(`${filtered.join('\0')}\0`, 'checkout-index', '--force', '--index', '-z', '--stdin');
}

/**
 * Run a checkout of `tree` whose filters may be programs in that same tree. Git writes files in path order, so a
 * filtered file can come before its program. When the checkout fails, write every file without filters first and
 * run it again: the empty index makes it write every file again, now with the programs in place. When it succeeds, a
 * file may still have been converted by the previous version of its program, so convert those files again, unless
 * the caller has already prepared this tree (`prepared`).
 */
export function withTrackedFilterPrograms(
  worktreePath: string,
  settings: GitConfigSetting[],
  tree: string,
  prepared: boolean,
  checkout: () => void,
): void {
  const hasFilters = settings.some(isFilterSetting);
  const changes = hasFilters && !prepared && gitOutput(worktreePath, 'diff-index', '--cached', '--name-only', tree, '--') !== '';
  let written = false;
  try {
    checkout();
    written = true;
  } catch (err) {
    if (!hasFilters) throw err;
  }
  if (written) {
    if (changes) reconvertLeaderFilteredFiles(worktreePath, settings);
    return;
  }
  const filters = new Set(settings.filter(isFilterSetting).map(({ key }) => key.slice(0, key.lastIndexOf('.'))));
  const unfiltered = conversionArgs(worktreePath, settings.filter(setting => !isFilterSetting(setting)));
  // Git skips a filter whose commands are empty.
  const disabled = configSettingsOverrides(Array.from(filters).flatMap(filter => [
    { key: `${filter}.process`, value: '' },
    { key: `${filter}.smudge`, value: '' },
    { key: `${filter}.clean`, value: '' },
    { key: `${filter}.required`, value: 'false' },
  ]));
  // Only filter names can contain "=", so the two sets never use the same variable.
  const env = { ...process.env, ...unfiltered.env, ...disabled.env };
  const run = (...args: string[]): void => {
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: worktreePath, stdio: 'pipe', windowsHide: true, maxBuffer: GIT_OUTPUT_MAX_BUFFER, env,
    });
  };
  run(...unfiltered.args, ...disabled.args, 'read-tree', '--reset', '-u', '--no-recurse-submodules', tree);
  run('read-tree', '--empty');
  checkout();
}

/** The attributes file can choose its own filter, and its converted text can name rules again. Few passes settle that. */
const MAX_ATTRIBUTES_PASSES = 5;

/**
 * Prepare a merge checkout whose core.attributesFile is one of its own files. Git reads that file while it converts
 * the others, so a single checkout can convert files before their rules, or a filter program the rules need, exist.
 * The first pass writes the tree without that file's rules. Later passes write every file again with them, because an
 * empty index makes Git treat no file as up to date, until a pass starts with the same rules it leaves behind.
 * No pass runs checkout hooks; the caller's checkout follows. Returns whether it prepared the checkout.
 */
export function materializeTrackedAttributes(worktreePath: string, settings: GitConfigSetting[], tree: string): boolean {
  let attributesPath: string | undefined;
  for (const setting of settings) {
    if (canonicalConfigKey(setting.key) !== 'core.attributesfile' || setting.value === null) continue;
    const value = setting.value;
    const path = value.startsWith(OPTIONAL_PATH_PREFIX) ? value.slice(OPTIONAL_PATH_PREFIX.length) : value;
    const own = Boolean(path) && !isAbsolute(path) && !gitExpandsConfigPath(path)
      && unresolvedCheckoutPath(worktreePath, path) !== undefined;
    attributesPath = own ? path : undefined;
  }
  if (attributesPath === undefined) return false;
  // Git opens the config path relative to the checkout and follows symlinks before `..`. Keep the traversal as written:
  // join() would collapse `link/..` before the filesystem can follow the link.
  const source = `${worktreePath}${sep}${attributesPath}`;
  const rules = (): string | undefined => {
    try {
      return readFileSync(source, 'latin1');
    } catch {
      return undefined; // Git ignores a file it cannot read, too.
    }
  };
  const conversions = conversionArgs(worktreePath, settings);
  const env = { ...process.env, ...conversions.env };
  const run = (...args: string[]): void => {
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: worktreePath,
      stdio: 'pipe',
      windowsHide: true,
      maxBuffer: GIT_OUTPUT_MAX_BUFFER,
      env,
    });
  };
  try {
    run(...conversions.args, 'diff-index', '--quiet', tree, '--');
    return true; // The checkout already has this tree.
  } catch {
    // It differs or cannot be compared: write it again.
  }
  const checkout = ['read-tree', '--reset', '-u', '--no-recurse-submodules', tree];
  withTrackedFilterPrograms(worktreePath, settings, tree, true, () => {
    run(...conversions.args, '-c', 'core.attributesFile=', ...checkout);
  });
  for (let pass = 0; pass < MAX_ATTRIBUTES_PASSES; pass += 1) {
    const before = rules();
    run('read-tree', '--empty');
    withTrackedFilterPrograms(worktreePath, settings, tree, true, () => run(...conversions.args, ...checkout));
    if (rules() === before) break;
  }
  return true;
}

function isWorktreeRegistered(repoRoot: string, wtPath: string): boolean {
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    });
    // git lists canonical paths; compare resolved paths so symlinked state dirs match.
    const wanted = safeRealpath(wtPath);
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) {
        if (safeRealpath(line.slice('worktree '.length).trim()) === wanted) return true;
      }
    }
  } catch {
    // best-effort
  }
  return false;
}

// Materialize files without running checkout hooks, then run post-checkout once
// with the arguments native `git worktree add` passes.
function createMergerWorktree(
  repoRoot: string,
  mergerPath: string,
  leaderBranch: string,
  detachedFallback?: string,
): void {
  // --detach: the leader branch may already be checked out in the leader's worktree.
  // Register the worktree without a checkout so the conversions are filtered
  // against the new worktree itself before its files are materialized.
  execFileSync('git', ['worktree', 'add', '--force', '--detach', '--no-checkout', mergerPath, leaderBranch], {
    cwd: repoRoot,
    stdio: 'pipe',
    windowsHide: true,
  });
  const settings = leaderMergeConfig(repoRoot, leaderBranch, mergerPath, detachedFallback ?? mergerPath);
  const conversions = conversionArgs(mergerPath, settings);
  const prepared = materializeTrackedAttributes(mergerPath, settings, 'HEAD');
  withTrackedFilterPrograms(mergerPath, settings, 'HEAD', prepared, () => {
    execFileSync('git', [...conversions.args, 'read-tree', '--reset', '-u', '--no-recurse-submodules', 'HEAD'], {
      cwd: mergerPath,
      stdio: 'pipe',
      windowsHide: true,
      env: { ...process.env, ...conversions.env },
    });
  });
  const headSha = gitOutput(mergerPath, 'rev-parse', 'HEAD');
  runHook(mergerPath, 'post-checkout', ['0'.repeat(headSha.length), headSha, '1'], settings, {
    source: leaderHookSource(repoRoot, leaderBranch, mergerPath, headSha),
  });
}

// The merger never holds the leader branch. A branch checked out in two worktrees
// lets a merge move its ref without refreshing the leader's files and index, so
// the leader's next commit would revert the merged work. The merger stays on a
// detached HEAD; the merge commit reaches the leader through its own worktree.
export function ensureMergerWorktree(repoRoot: string, mergerPath: string, leaderBranch: string): void {
  ensureDirWithMode(dirname(mergerPath));
  const registered = existsSync(mergerPath) && isWorktreeRegistered(repoRoot, mergerPath);
  let leaderContext: string | undefined;
  try {
    leaderContext = leaderWorktreePath(repoRoot, leaderBranch);
  } catch {
    leaderContext = undefined;
  }
  if (!registered && !leaderContext && !isDetachedHead(repoRoot)) {
    // No worktree holds the leader and repoRoot is on another branch. Create the
    // detached merger first so its configuration is not read from repoRoot's branch.
    createMergerWorktree(repoRoot, mergerPath, leaderBranch, mergerPath);
    return;
  }
  if (registered) {
    const settings = leaderMergeConfig(repoRoot, leaderBranch, mergerPath);
    const conversions = conversionArgs(mergerPath, settings);
    // A merger left on the leader branch by an older build would move that ref.
    // Detaching moves no ref.
    let attached = true;
    try {
      gitOutput(mergerPath, 'symbolic-ref', '--quiet', 'HEAD');
    } catch {
      attached = false; // detached HEAD: symbolic-ref --quiet exits 1
    }
    if (attached) {
      const prepared = materializeTrackedAttributes(mergerPath, settings, 'HEAD');
      try {
        withTrackedFilterPrograms(mergerPath, settings, 'HEAD', prepared, () => {
          execFileSync('git', [...conversions.args, 'checkout', '--force', '--detach', '--no-recurse-submodules'], {
            cwd: mergerPath,
            stdio: 'pipe',
            windowsHide: true,
            env: { ...process.env, ...conversions.env },
          });
        });
      } catch (err) {
        const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
        throw new Error(`Could not detach merger worktree ${mergerPath}: ${stderr || String(err)}`);
      }
    }
    return; // reuse
  }
  createMergerWorktree(repoRoot, mergerPath, leaderBranch);
}
