// Paths and shell commands in the Git configuration of the leader, translated so that they work from the merger checkout.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { safeRealpath } from '../lib/safe-realpath.js';
import {
  absoluteLeaderPrivatePath, catFileBatchCheck, cleanCheckoutPath, leaderTracksName, leaderTracksPath, mergedHooksPath, treeResolvesPath, treeTracksName,
  treeTracksPath, unresolvedCheckoutPath,
} from './checkout-paths.js';
import { asciiLowerCase, canonicalConfigKey, configSettingsOverrides, type GitConfigSetting, parseGitConfigSettings } from './merge-config.js';
import { isGitSpace } from './merge-coordinator.js';
import { findGitShell, gitConfigValue, gitOutput, gitOutputRaw, HOOKS_PATH_KEY, OBJECT_SHA, OPTIONAL_PATH_PREFIX } from './merge-git.js';
import { gitConfigBoolean, parseMergeOptions, splitGitCommandLine } from './merge-options.js';


/** Whether the `..` parts of a path lead above the directory it starts from, when none of its other parts is a link. */
function leavesStart(parts: string[]): boolean {
  let depth = 0;
  return parts.some((part) => {
    if (part === '..') depth -= 1;
    else if (part && part !== '.') depth += 1;
    return depth < 0;
  });
}

/**
 * An absolute path that enters the leader checkout from outside, through a link or after `..` left the checkout,
 * rewritten to start at the checkout. Undefined when it does not enter. The links after that point stay in the path,
 * because a merge can change where versioned links lead.
 */
function pathFromOutside(cwd: string, path: string): string | undefined {
  const split = (value: string): string[] => value.split(process.platform === 'win32' ? /[\\/]/ : '/');
  const root = safeRealpath(cwd);
  let current = parse(path).root;
  const rest = split(path.slice(current.length));
  let links = 0;
  while (current !== root || leavesStart(rest)) {
    const part = rest.shift();
    if (part === undefined) return undefined;
    if (!part || part === '.') continue;
    if (part === '..') {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    try {
      if (!lstatSync(next).isSymbolicLink()) {
        current = next;
        continue;
      }
      links += 1;
      if (links > 40) return undefined;
      const target = readlinkSync(next);
      const targetRoot = isAbsolute(target) ? parse(target).root : '';
      if (targetRoot) current = targetRoot;
      rest.unshift(...split(target.slice(targetRoot.length)));
    } catch {
      return undefined; // Nothing is there, so the path does not reach the checkout.
    }
  }
  return [root, ...rest].join('/');
}

/** The path of an absolute config path inside the leader checkout, keeping `..` and links for tree resolution. */
function absoluteLeaderRelativePath(cwd: string, path: string): string | undefined {
  if (!isAbsolute(path)) return undefined;
  const unresolved = unresolvedCheckoutPath(cwd, path);
  if (unresolved !== undefined) return unresolved === '..' || unresolved.startsWith('../') ? undefined : unresolved;
  const toSlashes = (value: string): string => process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
  const trimmed = toSlashes(path).replace(/\/+$/, '');
  const roots = [resolve(cwd), safeRealpath(cwd)].map(value => toSlashes(value).replace(/\/+$/, ''));
  return roots.includes(trimmed) ? '.' : undefined;
}

/** Output of the placeholder that stands in for a merge driver, so a file that a driver decides counts as changed. */
const PLACEHOLDER_MERGE_DRIVER = 'echo omc-merge-driver > %A';

/** The settings of a trial merge, with `driver` in place of each configured merge driver. It never runs filters. */
function trialMergeSettings(cwd: string, driver: (command: string) => string): GitConfigSetting[] {
  const settings: GitConfigSetting[] = [{ key: 'merge.renormalize', value: 'false' }]; // Renormalizing runs filter commands.
  let output = '';
  try {
    output = gitOutputRaw(cwd, 'config', '--null', '--get-regexp', '^(core\\.attributesfile|merge\\..+\\.driver)$');
  } catch (err) {
    if ((err as { status?: number }).status !== 1) throw err; // 1 means no matching keys.
  }
  for (const setting of parseGitConfigSettings(output)) {
    if (setting.key.toLowerCase() !== 'core.attributesfile') {
      settings.push({ key: setting.key, value: setting.value ? driver(setting.value) : setting.value });
    } else if (setting.value && !isAbsolute(setting.value) && !gitExpandsConfigPath(setting.value)) {
      settings.push({ key: setting.key, value: cleanCheckoutPath(cwd, setting.value).absolute });
    }
  }
  return settings;
}

/**
 * The tree of the merge result of HEAD and `incomingTree`, or undefined when Git cannot compute it. Git runs merge
 * drivers for this too, and puts their temporary files in its directory, so it runs in an empty one with placeholders.
 */
function mergedResultTree(cwd: string, incomingTree: string): string | undefined {
  const scratch = mkdtempSync(join(tmpdir(), 'omc-trial-merge-'));
  try {
    const gitDir = gitOutput(cwd, 'rev-parse', '--absolute-git-dir');
    return trialMergeTree(scratch, gitDir, 'HEAD', incomingTree, trialMergeSettings(cwd, () => PLACEHOLDER_MERGE_DRIVER));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The tree that `git merge-tree` writes for two commits, also with conflicts, or undefined when it cannot write one. */
function trialMergeTree(
  worktree: string, gitDir: string, head: string, incomingTree: string, settings: GitConfigSetting[], strategyOptions: string[] = [],
): string | undefined {
  // Command-line settings follow inherited GIT_CONFIG_PARAMETERS and GIT_CONFIG_COUNT, so these settings win.
  const config = configSettingsOverrides(settings);
  try {
    const output = execFileSync('git', [...config.args, 'merge-tree', '--write-tree', '--no-messages', ...strategyOptions.flatMap(option => ['-X', option]), head, incomingTree], {
      cwd: worktree, encoding: 'utf-8', stdio: 'pipe', windowsHide: true,
      env: { ...process.env, ...config.env, GIT_DIR: gitDir, GIT_WORK_TREE: worktree },
    });
    return output.split('\n')[0]?.trim() || undefined;
  } catch (err) {
    const failure = err as { status?: unknown; stdout?: unknown };
    if (failure.status !== 1 || !failure.stdout) return undefined;
    const tree = String(failure.stdout).split('\n')[0]?.trim();
    return tree && OBJECT_SHA.test(tree) ? tree : undefined;
  }
}

/** The merge strategies, in the order that Git tries them, and strategy options for the branch checked out at `cwd`. */
function leaderMergeStrategy(cwd: string): { names: string[]; options: string[] } {
  const strategy = { names: [] as string[], options: [] as string[] };
  const branch = gitOutput(cwd, 'branch', '--show-current');
  const words = splitGitCommandLine(branch ? gitConfigValue(cwd, `branch.${branch}.mergeOptions`) : '');
  const parsed = words && parseMergeOptions(words, (name, negated, value) => {
    const list = name === 's' || name === 'strategy' ? 'names' : name === 'X' || name === 'strategy-option' ? 'options' : undefined;
    if (!list) return;
    if (negated) strategy[list] = [];
    else if (value) strategy[list].push(value.text);
  });
  if (!parsed) return { names: [], options: [] };
  if (strategy.names.length === 0) strategy.names = gitConfigValue(cwd, 'pull.twohead').split(/\s+/).filter(Boolean);
  return strategy;
}

/**
 * The settings of a merge that renormalizes files, with the filter commands where the real merge runs them. None when
 * renormalizing is off, by merge.renormalize or a strategy option.
 */
function renormalizeSettings(
  cwd: string, mergerRoot: string, incomingTree: string, commandDirectory: AutoMergeCommandDirectory, strategyOptions: string[],
): GitConfigSetting[] {
  let settings: GitConfigSetting[];
  try {
    settings = parseGitConfigSettings(gitOutputRaw(cwd, 'config', '--null', '--get-regexp',
      '^(merge\\.renormalize|core\\.(autocrlf|eol|safecrlf)|filter\\..+\\.(clean|smudge|process|required))$'));
  } catch (err) {
    if ((err as { status?: number }).status === 1) return []; // No matching keys.
    throw err;
  }
  const renormalize = settings.filter(({ key }) => canonicalConfigKey(key) === 'merge.renormalize').at(-1);
  const option = strategyOptions.filter(name => /^(?:no-)?renormalize$/.test(name)).at(-1);
  if (option ? option !== 'renormalize' : !renormalize || !gitConfigBoolean(renormalize.value ?? undefined)) return [];
  return settings.map((setting) => {
    const kind = setting.value ? leaderPathKind(canonicalConfigKey(setting.key), 'openpgp') : undefined;
    const value = kind && leaderConfigPath(cwd, kind, setting.value!, mergerRoot, incomingTree, commandDirectory);
    return value ? { key: setting.key, value } : setting;
  });
}

/** The last result of drivenResultTree(). The settings are read several times for one merge. */
let lastDrivenResult: { key: string; tree: string } | undefined;

/**
 * The tree of the merge result with the configured merge drivers, the strategy options and, where the merge renormalizes, the
 * filters. They run in the merger checkout as in the real merge. Undefined when none is configured or Git cannot compute it.
 */
function drivenResultTree(
  cwd: string, mergerRoot: string, incomingTree: string, commandDirectory: AutoMergeCommandDirectory, strategyOptions: string[],
): string | undefined {
  let drivers = false;
  const settings = trialMergeSettings(cwd, (command) => {
    drivers = true;
    return leaderConfigPath(cwd, 'merge-driver', command, mergerRoot, incomingTree, commandDirectory) ?? command;
  });
  const renormalize = renormalizeSettings(cwd, mergerRoot, incomingTree, commandDirectory, strategyOptions);
  if ((!drivers && renormalize.length === 0 && strategyOptions.length === 0) || !existsSync(mergerRoot)) return undefined;
  settings.push(...renormalize);
  const head = gitOutput(cwd, 'rev-parse', 'HEAD');
  // A tracked driver program comes from the commit that the merger has checked out.
  const key = JSON.stringify([mergerRoot, gitOutput(mergerRoot, 'rev-parse', 'HEAD'), head, incomingTree, settings, strategyOptions]);
  if (lastDrivenResult?.key === key) return lastDrivenResult.tree;
  const tree = trialMergeTree(mergerRoot, gitOutput(mergerRoot, 'rev-parse', '--absolute-git-dir'), head, incomingTree, settings, strategyOptions);
  if (tree !== undefined) lastDrivenResult = { key, tree };
  return tree;
}

/** What a checkout of `tree` has at `path`, following tracked links when the checkout honors them. */
function treePathContentKey(cwd: string, tree: string, path: string, symlinksEnabled: boolean): string | undefined {
  return catFileBatchCheck(cwd, tree, path === '.' ? '' : path, symlinksEnabled);
}

/** The tracked links below `path` in `tree`. A hook can be a link to a versioned file outside the hooks folder. */
function trackedLinksBelow(cwd: string, tree: string, path: string): string[] {
  // The path can contain `..` and links, which a pathspec would not follow, so the directory is looked up first.
  const key = treePathContentKey(cwd, tree, path, true);
  const directory = key === undefined ? undefined : /^([0-9a-f]+) tree \d+$/.exec(key)?.[1];
  if (directory === undefined) return [];
  return gitOutputRaw(cwd, 'ls-tree', '-r', '-z', '--full-tree', directory).split('\0')
    .filter(entry => entry.startsWith('120000 '))
    .map(entry => `${path === '.' ? '' : `${path}/`}${entry.slice(entry.indexOf('\t') + 1)}`);
}

/** Whether the merge changes, adds or deletes anything versioned at an absolute hooks path in the leader. */
function versionedHooksFolderChanged(
  cwd: string,
  relativePath: string,
  incomingTree: string | undefined,
  symlinksEnabled: boolean,
  mergerRoot: string,
  commandDirectory: AutoMergeCommandDirectory,
): boolean {
  if (!incomingTree) return false;
  const strategy = leaderMergeStrategy(cwd);
  // This strategy keeps all files of the leader and always succeeds, so Git tries no other one after it.
  const ours = strategy.names.indexOf('ours');
  if (ours === 0) return false;
  // A trial merge cannot run another strategy than the default. A later `ours` needs a conflict, which goes to the worker instead.
  const isDefault = strategy.names.slice(0, ours > 0 ? ours : undefined).every(name => name === 'ort' || name === 'recursive');
  const differs = (left: string, right: string): boolean => {
    const paths = symlinksEnabled ? [relativePath, ...trackedLinksBelow(cwd, left, relativePath)] : [relativePath];
    return paths.some((path) => {
      const leftKey = treePathContentKey(cwd, left, path, symlinksEnabled);
      const rightKey = treePathContentKey(cwd, right, path, symlinksEnabled);
      return leftKey === undefined || rightKey === undefined || leftKey !== rightKey;
    });
  };
  const mergedTree = mergedResultTree(cwd, incomingTree);
  if (mergedTree !== undefined) {
    if (!differs('HEAD', mergedTree)) return false;
    // The change can come from the settings of the trial alone: a driver or a filter can keep the leader's hooks.
    const driven = drivenResultTree(cwd, mergerRoot, incomingTree, commandDirectory, isDefault ? strategy.options : []);
    return driven === undefined || differs('HEAD', driven);
  }
  // Git before 2.38 cannot write the merged tree. The merge keeps the leader's hooks when the incoming side did not change them.
  if (!differs('HEAD', incomingTree)) return false;
  let base: string;
  try {
    base = gitOutput(cwd, 'merge-base', 'HEAD', incomingTree);
  } catch (err) {
    if ((err as { status?: number }).status === 1) return true;
    throw err;
  }
  return differs(base, incomingTree);
}

/**
 * A working-tree config path (attributes, excludes or template). An untracked
 * or ignored file exists only in the leader checkout, so it must be resolved
 * there; a versioned path stays relative so the candidate checkout resolves it
 * (a worker can update a tracked attributes or template file).
 */
export function absoluteLeaderTreePath(cwd: string, path: string, incomingTree?: string): string | undefined {
  const privatePath = absoluteLeaderPrivatePath(cwd, path);
  if (privatePath !== undefined) return privatePath;
  const resolved = cleanCheckoutPath(cwd, path).absolute;
  if (existsSync(resolved) && !leaderTracksPath(cwd, path) && !treeTracksPath(cwd, incomingTree, path)) return resolved;
  return undefined;
}

type LeaderPathKind = 'tree-path' | 'leader-path' | 'hooks-path' | 'program-path' | 'signing-key' | 'filter-command' | 'filter-process' | 'merge-driver' | 'default-key-command';

/**
 * Git settings forwarded by readMergeConfig() whose values are paths or
 * program paths. Git resolves a relative config pathname (core.hooksPath,
 * core.attributesFile, gpg.ssh.allowedSignersFile, gpg.ssh.revocationFile)
 * against the process working directory after expanding `~` and
 * `%(prefix)/`; a program pathname (gpg.program, gpg.<format>.program) is
 * executed directly and only looks in PATH when it has no path separator.
 * `user.signingKey` names a key file for SSH signing unless it is a literal key.
 * `gpg.ssh.defaultKeyCommand` is split into words and executed without a shell.
 */
export function leaderPathKind(key: string, gpgFormat: string): LeaderPathKind | undefined {
  if (key === HOOKS_PATH_KEY) return 'hooks-path';
  if (key === 'core.attributesfile' || key === 'core.excludesfile' || key === 'commit.template') return 'tree-path';
  if (key === 'gpg.ssh.allowedsignersfile' || key === 'gpg.ssh.revocationfile') return 'leader-path';
  if (key === 'gpg.program' || /^gpg\.(?:[^.]+\.)?program$/.test(key)) return 'program-path';
  if (key === 'gpg.ssh.defaultkeycommand') return 'default-key-command';
  if (key === 'user.signingkey' && gpgFormat === 'ssh') return 'signing-key';
  if (/^filter\..+\.(?:clean|smudge)$/.test(key)) return 'filter-command';
  if (/^filter\..+\.process$/.test(key)) return 'filter-process';
  if (/^merge\..+\.driver$/.test(key)) return 'merge-driver';
  return undefined;
}

function hasPathSeparator(value: string): boolean {
  return value.includes('/') || (sep === '\\' && value.includes('\\'));
}

export type AutoMergeCommandDirectory = 'auto' | 'leader' | 'merge';

/**
 * The checkout filter commands, merge drivers and default-key commands run in.
 * `auto` runs them from the leader only for a literal leader-only path, `leader`
 * always does, and `merge` never does.
 */
export function autoMergeCommandDirectory(cwd: string): AutoMergeCommandDirectory {
  let output: string;
  try {
    output = gitOutputRaw(cwd, 'config', '--null', '--get', 'omc.autoMergeCommandDirectory');
  } catch (err) {
    if ((err as { status?: number }).status === 1) return 'auto';
    throw err;
  }
  const value = output === '' ? undefined : output.replace(/\0$/, '');
  if (value === undefined) return 'auto';
  const normalized = asciiLowerCase(value);
  if (normalized === 'auto' || normalized === 'leader' || normalized === 'merge') return normalized;
  throw new Error(
    `Unknown omc.autoMergeCommandDirectory value "${value}": allowed values are auto, leader, and merge.`,
  );
}

/**
 * Words split like sh does for whitespace, quotes, backslash and operators. Quoted text can be a script, so it is
 * split again, unless the whole word is a path: `"my file.txt"` does not name `file.txt`.
 */
function shellWords(command: string, isPath: (word: string) => boolean): string[] {
  const words: string[] = [];
  const scan = (text: string, depth: number): void => {
    let word = '';
    let quoted: string[] = [];
    const flush = (): void => {
      if (word) words.push(word);
      if (quoted.length > 0 && depth < 16 && !isPath(word)) for (const content of quoted) scan(content, depth + 1);
      word = '';
      quoted = [];
    };
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index]!;
      if (isGitSpace(char) || ';&|()<>'.includes(char)) {
        flush();
        continue;
      }
      if (char === '\\') {
        if (text[index + 1] === '\n') {
          index += 1;
        } else if (index + 1 < text.length) {
          word += text[index + 1]!;
          index += 1;
        }
        continue;
      }
      if (char === "'" || char === '"') {
        const quote = char;
        let content = '';
        index += 1;
        for (; index < text.length; index += 1) {
          const inner = text[index]!;
          if (inner === '\\' && quote === '"') {
            const next = text[index + 1];
            if (next === '\n') {
              index += 1;
            } else if (next !== undefined && '\\"$`'.includes(next)) {
              content += next;
              index += 1;
            } else {
              content += inner;
            }
            continue;
          }
          if (inner === quote) break;
          content += inner;
        }
        word += content;
        quoted.push(content);
        continue;
      }
      word += char;
    }
    flush();
  };
  scan(command, 0);
  return words;
}

/** Whether a word is a literal relative path to a file only the leader checkout has. */
function isLeaderOnlyCommandPath(cwd: string, word: string, incomingTree?: string): boolean {
  if (!word || isAbsolute(word) || word.startsWith('~') || word.startsWith('-') || word.includes('://') || word.includes('\0')) {
    return false;
  }
  let path = word;
  while (path.startsWith('./')) path = path.slice(2);
  if (!path || path === '.git' || path.endsWith('/.git')) return false;
  if (path.startsWith('.git/')) {
    return !/[*?\[]/.test(path) || existsSync(join(cwd, path));
  }
  const resolved = cleanCheckoutPath(cwd, word);
  if (!existsSync(resolved.absolute)) return false;
  // A path that leaves the checkout, such as ../tools/clean, only resolves from the leader.
  if (resolved.tracked.length === 0) return !/^[./]+$/.test(word);
  if (leaderTracksPath(cwd, word)) return false;
  if (treeTracksPath(cwd, 'HEAD', word)) return false;
  return !treeTracksPath(cwd, incomingTree, word);
}

/** Whether a word names a path in the leader checkout or in a tree the merge uses. */
function isKnownCheckoutPath(cwd: string, word: string, incomingTree?: string): boolean {
  if (!word || word.includes('\0')) return false;
  return existsSync(cleanCheckoutPath(cwd, word).absolute)
    || leaderTracksPath(cwd, word) || treeTracksPath(cwd, 'HEAD', word) || treeTracksPath(cwd, incomingTree, word);
}

export function commandMentionsLeaderLiteralPath(cwd: string, command: string, incomingTree?: string): boolean {
  // An option or assignment can hold the path after `=`, as in --file=.git/extra.
  const candidates = (word: string): string[] => [word, word.slice(word.indexOf('=') + 1)];
  return shellWords(command, word => candidates(word).some(path => isKnownCheckoutPath(cwd, path, incomingTree)))
    .some(word => candidates(word).some(path => isLeaderOnlyCommandPath(cwd, path, incomingTree)));
}

function shellQuotePath(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Git runs filters and merge drivers with sh, so give it a POSIX path on Windows. */
function leaderCommandDirectory(cwd: string): string {
  return process.platform === 'win32' ? cwd.replace(/\\/g, '/') : cwd;
}

/**
 * Run a command chained in the leader checkout instead of rewriting its words.
 * Git exports the worktree's Git environment to filters and merge drivers; the
 * merger's GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE would keep child Git commands
 * on the scratch checkout, so start in the same checkout native Git uses and
 * clear them before running the user's command.
 */
function enterLeaderCommandPrefix(cwd: string): string {
  return `cd ${shellQuotePath(leaderCommandDirectory(cwd))} || exit 1; unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE; `;
}

/**
 * Prefix a command Git splits into words and runs without a shell. The
 * configured words stay unchanged after the wrapper; sh receives them as
 * "$@" and runs them from the leader checkout.
 */
function leaderShellCommandPrefix(cwd: string): string | undefined {
  let execPath: string;
  try {
    execPath = gitOutput(cwd, '--exec-path');
  } catch {
    return undefined;
  }
  const shell = findGitShell(cwd, execPath, process.env.PATH ?? '');
  if (!shell) return undefined;
  const script = `${enterLeaderCommandPrefix(cwd)}exec "$@"`;
  return `${shellQuotePath(shell)} -c "${script.replace(/[\\\"]/g, '\\$&')}" sh`;
}

/** A path that every shell reads as one plain word, however many of them parse the command, and that Git leaves alone. */
const PLAIN_SHELL_PATH = /^(?!-)[\w./:@+,-]+$/;

const temporaryMergerLinks = new Map<string, string>();

/** A directory outside the leader checkout whose name is plain, for a leader that has no plain path to its Git directory. */
function temporaryMergerLink(mergerRoot: string): string {
  const known = temporaryMergerLinks.get(mergerRoot);
  if (known !== undefined && existsSync(dirname(known))) return known;
  const parent = [tmpdir(), '/tmp'].map(leaderCommandDirectory).find((path) => PLAIN_SHELL_PATH.test(path) && existsSync(path));
  if (parent === undefined) {
    throw new Error('A merge driver that runs in the leader checkout needs a temporary directory without spaces or shell characters in its path');
  }
  const dir = mkdtempSync(`${parent}/omc-merger-`);
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  const link = `${dir}/merger`;
  temporaryMergerLinks.set(mergerRoot, link);
  return link;
}

/**
 * The merger directory as a merge driver in the leader checkout names it, always a plain shell word: a driver can hand
 * its placeholders to another shell (`sh -c '...%A'`), so no quoting fits every place. When the direct path is not plain,
 * a link to the merger stands in for it.
 */
function plainMergerPath(leaderRoot: string, mergerRoot: string): string | undefined {
  const leader = safeRealpath(leaderRoot);
  const merger = safeRealpath(mergerRoot);
  const fromLeader = (path: string): string => relative(leader, path).split(sep).join('/');
  const direct = fromLeader(merger);
  if (!direct) return undefined;
  if (PLAIN_SHELL_PATH.test(direct)) return `${direct}/`;
  const name = createHash('sha256').update(merger).digest('hex').slice(0, 16);
  const inGitDir = join(safeRealpath(gitOutput(leaderRoot, 'rev-parse', '--absolute-git-dir')), 'omc-auto-merge', name);
  const viaGitDir = fromLeader(inGitDir);
  const plain = PLAIN_SHELL_PATH.test(viaGitDir);
  const link = plain ? inGitDir : temporaryMergerLink(merger);
  if (safeRealpath(link) !== merger) {
    mkdirSync(dirname(link), { recursive: true });
    rmSync(link, { force: true });
    symlinkSync(merger, link, process.platform === 'win32' ? 'junction' : 'dir');
  }
  return `${plain ? viaGitDir : link}/`;
}

/**
 * Put the merger path in front of %O, %A and %B, which Git replaces with bare file names (ll-merge.c). An escape in
 * `\%A` applies to what Git puts there, so the path goes before it. %% and the other placeholders stay as they are.
 */
function prefixMergeDriverTemporaries(command: string, merger: string): string {
  return command.replace(/%%|\\\\|\\?%[OAB]/g, (match) => (/[OAB]$/.test(match) ? `${merger}${match}` : match));
}

/** Values Git expands itself without consulting the checkout directory. */
export function gitExpandsConfigPath(path: string): boolean {
  return path.startsWith('~') || path.startsWith('%(prefix)/');
}

/**
 * Translate a path value read from the leader's config context into the path
 * that resolves to the same file when the merger worktree runs Git. Leave
 * absolute paths, Git-expanded paths, PATH program names and literal SSH keys
 * alone. `:(optional)` is part of Git's config pathname syntax, not the path.
 *
 * Filter, merge-driver and default-key commands follow
 * omc.autoMergeCommandDirectory: `leader` always runs them in the leader
 * checkout, `merge` never does, and `auto` runs them there only when a word in
 * the command is a literal relative path to a leader-only file (inside `.git/`
 * or untracked in the leader and the incoming tree). Commands that stay in the
 * merger use its candidate checkout.
 */
export function leaderConfigPath(
  cwd: string,
  kind: LeaderPathKind,
  value: string,
  mergerRoot: string,
  incomingTree?: string,
  commandDirectory: AutoMergeCommandDirectory = 'auto',
  symlinksEnabled = true,
): string | undefined {
  if (!value) return undefined;
  if (kind === 'program-path') {
    const optional = value.startsWith(OPTIONAL_PATH_PREFIX) ? OPTIONAL_PATH_PREFIX : '';
    const path = value.slice(optional.length);
    if (!path || isAbsolute(path) || !hasPathSeparator(path) || gitExpandsConfigPath(path)) return undefined;
    return `${optional}${cleanCheckoutPath(cwd, path).absolute}`;
  }
  if (kind === 'default-key-command' || kind === 'filter-command' || kind === 'filter-process' || kind === 'merge-driver') {
    const runsInLeader = commandDirectory === 'leader'
      || (commandDirectory === 'auto' && commandMentionsLeaderLiteralPath(cwd, value, incomingTree));
    if (!runsInLeader) return undefined;
    if (kind === 'default-key-command') {
      const prefix = leaderShellCommandPrefix(cwd);
      return prefix === undefined ? undefined : `${prefix} ${value}`;
    }
    let command = value;
    if (kind === 'merge-driver') {
      const merger = plainMergerPath(cwd, mergerRoot);
      if (merger === undefined) return undefined;
      command = prefixMergeDriverTemporaries(value, merger);
    }
    const prefix = enterLeaderCommandPrefix(cwd);
    // Git replaces placeholders such as %f in these commands, but not in a process filter, before a shell sees the quotes.
    return `${kind === 'filter-process' ? prefix : prefix.replace(/%/g, '%%')}${command}`;
  }
  if (kind === 'signing-key') {
    if (value.startsWith('ssh-') || value.startsWith('key::') || isAbsolute(value) || gitExpandsConfigPath(value)) return undefined;
    return cleanCheckoutPath(cwd, value).absolute;
  }
  const optional = value.startsWith(OPTIONAL_PATH_PREFIX) ? OPTIONAL_PATH_PREFIX : '';
  let path = value.slice(optional.length);
  if (!path || gitExpandsConfigPath(path)) return undefined;
  if (kind === 'hooks-path' && isAbsolute(path)) {
    const inLeader = absoluteLeaderRelativePath(cwd, path);
    if (inLeader === undefined || leavesStart(inLeader.split('/'))) path = pathFromOutside(cwd, path) ?? path;
  }
  if (kind === 'hooks-path' || kind === 'tree-path') {
    if (kind === 'hooks-path') {
      // An absolute hooks path into the leader runs the leader's copy when the merge changes nothing
      // versioned in that folder, so untracked support files beside the hook stay available as in a
      // native checkout. A versioned change, addition or deletion lets the merged checkout decide; when
      // that version needs an untracked helper the merge checkout lacks, the hook fails and the merge
      // stays blocked, which is intended (fail closed).
      const relative = absoluteLeaderRelativePath(cwd, path);
      if (relative !== undefined && !versionedHooksFolderChanged(cwd, relative, incomingTree, symlinksEnabled, mergerRoot, commandDirectory)) {
        return undefined;
      }
    }
    // Where a symlink on the path leads follows the merge result, and this strategy keeps all files of the leader.
    if (kind === 'hooks-path' && incomingTree && leaderMergeStrategy(cwd).names[0] === 'ours') incomingTree = 'HEAD';
    const merged = kind === 'hooks-path' ? mergedHooksPath(cwd, path, incomingTree, symlinksEnabled) : undefined;
    if (merged !== undefined) return `${optional}${merged}`;
    const privatePath = absoluteLeaderPrivatePath(cwd, path);
    if (privatePath !== undefined) return `${optional}${privatePath}`;
    // The merge can retarget a versioned symlink, so a path that needs no untracked directory is left for the candidate.
    const unresolved = unresolvedCheckoutPath(cwd, path);
    if ([incomingTree, 'HEAD'].some(tree => treeResolvesPath(cwd, tree, unresolved, symlinksEnabled))) return `${optional}${unresolved}`;
    const resolved = cleanCheckoutPath(cwd, path);
    const tracked = resolved.tracked.find(name => leaderTracksName(cwd, name) || treeTracksName(cwd, incomingTree, name));
    // A tracked link can lead to a file that only the leader has.
    const inTree = tracked === '.' || [incomingTree, 'HEAD'].some(tree => treeResolvesPath(cwd, tree, tracked, symlinksEnabled));
    if (tracked !== undefined && (inTree || !existsSync(resolved.absolute))) return `${optional}${tracked}`;
    if (existsSync(resolved.absolute)) return `${optional}${resolved.absolute}`;
    return undefined;
  }
  // Verification and program settings must never read the worker's copy.
  if (isAbsolute(path)) return undefined;
  return `${optional}${cleanCheckoutPath(cwd, path).absolute}`;
}
