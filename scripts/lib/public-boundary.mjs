/**
 * Public boundary: the settings, the line scan and the hook decision shared by `omc public-check` and the
 * PreToolUse guard (OMC_PUBLIC_BOUNDARY=1). The rules come from ./public-safe-text.mjs.
 *
 * A write that leaves the machine is checked when it carries text: a `gh` issue, pull request, release or gist write
 * (the text of its flags and body files, and the standard input given by a here-document of the same command), a
 * `git push` (the added lines of each commit that the remote does not have yet, and their messages, for a remote that
 * publicRemotes names), and a GitHub MCP write (every string of its input). The shell forms read are the plain command,
 * one with leading environment assignments, wrappers (env, sudo, command, time), reserved words, `timeout`, `xargs`, a
 * `cd`, `pushd` or `popd` before the command (in PowerShell also Set-Location, Push-Location and Pop-Location), a path to gh or git, and the PowerShell tool. The text of a shell's `-c` option is read as a
 * command line of its own. Under `xargs` a gh write or a git push is refused, since its input is not known. A push reads
 * the source of each refspec it names (HEAD when it names none; `--all`, `--mirror`, `--branches` and `--tags` read the
 * branches, all refs and the tags; a matching refspec `:` reads the branches the named remote has too; a deletion sends none). A bare push takes its remote from the push configuration. Not
 * read: a command inside a command substitution and the script file of a shell. A text that cannot be read (a shell expansion, a file that does not exist, a
 * file over 256 KiB, a body file that the same Bash command writes) refuses the write.
 * The denial reason names the category and the line, never the matched text. With
 * OMC_PUBLIC_BOUNDARY_LOCK=1 the rules are fixed for the session (publicBoundaryLockDenial).
 */

import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { Buffer } from 'buffer';
import { closeSync, existsSync, fstatSync, readdirSync, readFileSync, readSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { BOUNDED_GIT_TIMEOUT_MS } from './bounded-git-timeout.mjs';
import { openRegularFile } from './regular-file.mjs';
import { resolveOmcStateRoot, resolveSessionStatePathsForHook } from './state-root.mjs';
import { classifyPrivateText, compileExpressions, PUBLIC_BOUNDARY_CATEGORIES } from './public-safe-text.mjs';
import { absoluteClaimTargets, absoluteWriteTargets, REMOVAL_TARGET, tddProjectRoot } from './tdd-guard.mjs';
import { RESERVED_BEFORE_COMMAND, tokenizeBash, tokenizePowerShell, wordValue } from './shell-parse.mjs';

// The largest body or gist file that is read. A longer file is unreadable, so the write it belongs to is refused.
export const PUBLIC_BOUNDARY_READ_BYTES = 256 * 1024;
// The largest output read from git for a push. A larger range is refused, not skipped.
const PUSH_GIT_MAX_BUFFER = 64 * 1024 * 1024;

// The owner of the rules: a write to it is refused under the lock, as a write to the rules files is.
// Built with join, not a new URL(...) literal, which the shipping-surface scanner would read as a file the bundle needs beside it.
export const PUBLIC_SAFE_TEXT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'public-safe-text.mjs');
// The owner of the rules as a project-relative path: a command that names it is refused, whether it reads or writes it.
const PUBLIC_SAFE_TEXT_NAME = 'scripts/lib/public-safe-text.mjs';
export const PUBLIC_BOUNDARY_RULES_STATE = 'public-boundary-rules';
export const PUBLIC_BOUNDARY_RULES_FILE = 'public-boundary-rules.json';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const EXTERNAL_RULE_KEYS = new Set(['orgMarkers', 'privatePaths']);

const GH_GROUPS = new Set(['issue', 'pr', 'release', 'gist']);
const GH_ACTIONS = new Set(['create', 'edit', 'comment', 'review', 'close', 'merge', 'reopen']);
// The value flags of `gh`, by what the value is: text that is sent as it is, or a file whose text is sent. A flag not
// listed for its command is a switch, so the argument after it is not its value. `--comment` and `-c` carry text only in
// close and reopen (in `pr review` they are switches); `-d` carries text only in gist (elsewhere it is --draft or
// --delete-branch).
const GH_TEXT_FLAGS = new Set(['--body', '-b', '--title', '-t', '--notes', '-n']);
const GH_FILE_FLAGS = new Set(['--body-file', '-F', '--notes-file']);
const GH_CLOSE_TEXT_FLAGS = new Set(['--comment', '-c']);
// The flags that name the project of `gh issue create` and `gh pr create`: their value is text, and `-p` is not a switch there.
const GH_PROJECT_FLAGS = new Set(['--project', '-p']);
const GH_GIST_TEXT_FLAGS = new Set(['--desc', '-d']);
// The flags of `gh gist` whose value is a name, not a file to read: the file name, and the file that `gh gist edit` removes.
const GH_GIST_NAME_FLAGS = new Set(['--filename', '-f', '--remove']);
// The flags of `gh gist` whose value is a file to read: the file that `gh gist edit` adds.
const GH_GIST_FILE_FLAGS = new Set(['--add', '-a']);
// Short flags that are switches in the write commands of gh: a short cluster goes past them, and any other letter that is
// no value flag ends it. A letter that is a value flag of the command is read as one first (see ghValueFlags).
const GH_SWITCH_FLAGS = new Set(['-c', '-d', '-e', '-f', '-w']);
// The short switches of one write command that GH_SWITCH_FLAGS does not hold: `pr review -ab` is approve and then the body,
// `pr merge -sdb` is squash, then delete-branch and the body, `gist create -p` is --public, and `release create -p` is a switch.
const GH_COMMAND_SWITCH_FLAGS = new Map([
  ['pr review', new Set(['-a', '-r'])],
  ['pr merge', new Set(['-m', '-r', '-s'])],
  ['gist create', new Set(['-p'])],
  ['release create', new Set(['-p'])],
]);
// Wrappers that run the command after them, and the options of a wrapper that take a value.
const WRAPPERS = new Set(['env', 'command', 'exec', 'nohup', 'nice', 'time', 'sudo']);
// The options that take a value, per wrapper: `sudo -n` is a switch and `nice -n 10` takes its value, so one set cannot serve both.
// A wrapper not listed takes no value option (`command -p`, `nohup`).
const WRAPPER_VALUE_OPTIONS = new Map([
  ['env', new Set(['-u', '--unset', '-C', '--chdir'])],
  ['nice', new Set(['-n', '--adjustment'])],
  [
    'sudo',
    new Set([
      '-C', '-D', '-g', '-p', '-R', '-r', '-t', '-T', '-U', '-u',
      '--chdir', '--chroot', '--close-from', '--command-timeout', '--group',
      '--other-user', '--prompt', '--role', '--type', '--user',
    ]),
  ],
  ['time', new Set(['-f', '-o', '--format', '--output'])],
  ['exec', new Set(['-a'])],
]);
// `timeout [option] duration command`: the options that take a value; the duration follows the options.
const TIMEOUT_VALUE_OPTIONS = new Set(['-s', '-k', '--signal', '--kill-after']);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--namespace']);
// The git option that names the repository git works in: `--git-dir=<dir>` or `--git-dir <dir>`, and the same for --work-tree.
const GIT_REPO_OPTION = /^--(?:git-dir|work-tree)(?:=|$)/;
// A GIT_DIR or GIT_WORK_TREE assignment (its value is read). Bash names are case-sensitive: a word that names one of them is the
// name a builtin sets (`export GIT_DIR`, `read GIT_DIR`), see setsRepositoryVariable.
const REPOSITORY_ASSIGNMENT = /^(GIT_DIR|GIT_WORK_TREE)=([\s\S]*)$/;
const REPOSITORY_NAME = /^GIT_(?:DIR|WORK_TREE)(?:=|$)/;
// The PowerShell variable `$env:GIT_DIR` or `${env:GIT_DIR}`, with or without `=`. PowerShell names are not case-sensitive. The word
// starts with UNKNOWN_WORD where its `$` is (see powerShellCommands), so the marker is removed before the test.
const POWERSHELL_REPOSITORY_VARIABLE = /^\$\{?env:GIT_(?:DIR|WORK_TREE)(?:\}|=|$)/i;
// The builtins that set the variables they name.
const SETTING_BUILTINS = new Set(['declare', 'export', 'local', 'mapfile', 'readarray', 'read', 'readonly', 'typeset']);
// The options of read, mapfile and readarray that take a value. A value is no name the builtin sets (`read -p "$MSG" ans` sets ans).
const BUILTIN_VALUE_OPTIONS = new Map([
  ['read', new Set('adinNptu')],
  ['mapfile', new Set('cCdnOsu')],
  ['readarray', new Set('cCdnOsu')],
]);
// The body of `$(cat <<'DELIM' ... DELIM)` with a quoted delimiter, when it is alone in a word.
const CAT_HEREDOC = /^\$\(\s*cat\s+<<-?(['"])([^'"\s]+)\1[ \t]*\n([\s\S]*?)\n[ \t]*\2[ \t]*\s*\)$/;
// Marks a word that a shell expansion may change (a parameter, a command substitution, an arithmetic expansion, a
// backquote, a PowerShell variable). Its text is not known, so a text or file argument with it refuses the write.
const UNKNOWN_WORD = '\u0000';
// A brace list (`{gh,pr}`, `/usr/bin/{gh,pr}`) that the shell expands into several words: the name it gives is not known.
const BRACE_LIST = /\{[^{}]*,[^{}]*\}/;
const EXPANSION_PARTS = new Set(['param', 'cmdsub', 'procsub', 'arith', 'backtick', 'group']);
// Git subcommands that make or move commits, tags or branches: a push after one of them in the same command sends refs and
// commits that the hook cannot know yet.
const COMMIT_MAKERS = new Set(['commit', 'merge', 'rebase', 'cherry-pick', 'am', 'reset', 'checkout', 'switch', 'pull', 'revert', 'update-ref']);
// `branch` and `tag` make or move a ref only when they name one and do not list or delete refs (see makesRef).
const REF_VERBS = new Set(['branch', 'tag']);
// The options that list or delete refs. --sort, --format and --column do not: with a name they still create one (measured with git 2.47).
const REF_LIST_FLAGS = new Set(['-l', '--list', '-d', '-D', '--delete', '--show-current', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at']);
// The options that take their value in the next word (`--sort refname`): that word is no ref name.
const REF_VALUE_FLAGS = new Set(['--sort', '--format']);
// Git subcommands that change the branch HEAD names: a bare push after one of them has no known upstream. A rebase changes
// the branch only with a branch argument (see rebaseNamesBranch), so it is read in shellSends.
const BRANCH_MAKERS = new Set(['checkout', 'switch']);
// The shells that run the text of their -c option as a command line. A shell text nested deeper than MAX_SHELL_DEPTH is refused.
const SHELLS = new Set(['sh', 'bash', 'dash', 'ash', 'ksh', 'zsh', 'mksh', 'rbash', 'yash', 'fish', 'csh', 'tcsh']);
const SHELL_TEXT_OPTION = /^-[A-Za-z]*c[A-Za-z]*$/;
const MAX_SHELL_DEPTH = 8;
// The short options of xargs that take a value: the rest of the word, or the next word when the rest is empty. The long
// options of XARGS_LONG_VALUE take the next word; --replace takes its string only after `=`.
const XARGS_SHORT_VALUE = new Set(['n', 'I', 'L', 'P', 'd', 'E', 's', 'a']);
const XARGS_LONG_VALUE = new Set(['--max-args', '--max-procs', '--max-lines', '--max-chars', '--delimiter', '--arg-file']);
// The source of a matching refspec (`:`), which names no ref: git cannot name it in a ref, so it stands for the branches the remote has.
const MATCHING_REFSPEC = ':';
// The revisions that the push options --all, --mirror, --branches and --tags send, in the form git log reads them.
const PUSH_FLAG_SOURCES = new Map([
  ['--all', '--branches'],
  ['--branches', '--branches'],
  ['--mirror', '--all'],
  ['--tags', '--tags'],
]);
// The long options of git push that take a value in the next word, or after `=` in the same word. -o takes one as well.
const PUSH_LONG_VALUE = new Set(['--push-option', '--repo', '--receive-pack', '--exec']);
// GitHub MCP tools whose name starts with one of these verbs only read; every other GitHub MCP tool is checked.
const MCP_GITHUB_TOOL = /^mcp__.*github.*__(.+)$/i;
const MCP_GITHUB_READ = /^(?:get|list|search|read|view|fetch|download)(?:_|$)/i;
// The OMC server's github_publish writes to GitHub as the githubIdentity profile, in every action but inspect_pr, which only reads; the name holds no `github` before its last `__`.
const OMC_GITHUB_PUBLISH = /^mcp__(?:plugin_oh-my-claudecode_)?t__github_publish$/;

function listOf(section, key, label = 'publicBoundary') {
  const value = section[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`${label}.${key} must be a list of strings`);
  }
  return value;
}

/**
 * The `publicBoundary` section of the configuration file. A missing file or section gives the defaults; an unreadable
 * or invalid one throws (the message names the file, not its path).
 *
 * @param {string} configPath
 * @returns {{ orgMarkers: string[], allowPrivateDocUrls: string[], publicRemotes: string[], privatePaths: string[] }}
 */
export function readPublicBoundarySettings(configPath) {
  const settings = { orgMarkers: [], allowPrivateDocUrls: [], publicRemotes: [], privatePaths: [] };
  if (!existsSync(configPath)) return settings;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    throw new Error(`cannot parse ${basename(configPath)}`);
  }
  const section = parsed?.publicBoundary;
  if (section === undefined) return settings;
  if (section === null || typeof section !== 'object' || Array.isArray(section)) {
    throw new Error('publicBoundary must be an object');
  }
  const orgMarkers = listOf(section, 'orgMarkers');
  const allowPrivateDocUrls = listOf(section, 'allowPrivateDocUrls');
  // Compiled here with the flags of the scan, so an expression that does not compile fails the read, not the scan.
  compileExpressions('publicBoundary.orgMarkers', orgMarkers, 'gi');
  compileExpressions('publicBoundary.allowPrivateDocUrls', allowPrivateDocUrls, 'i');
  return { orgMarkers, allowPrivateDocUrls, publicRemotes: listOf(section, 'publicRemotes'), privatePaths: [] };
}

/** True when the rules lock is on (OMC_PUBLIC_BOUNDARY_LOCK=1). Only the value 1 counts. */
export function lockOn(env = process.env) {
  return env.OMC_PUBLIC_BOUNDARY_LOCK === '1';
}

/** The external rules file named by OMC_PUBLIC_BOUNDARY_CONFIG while the lock is on, else null. */
export function externalRulesPath(env = process.env) {
  if (!lockOn(env)) return null;
  const value = env.OMC_PUBLIC_BOUNDARY_CONFIG;
  return value === undefined || value.trim() === '' ? null : value;
}

function realOrResolved(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

// True when `child` lies under `parent` (both real paths).
function isUnder(child, parent) {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * The external rules file: a JSON object with the lists `orgMarkers` and `privatePaths` (regular expressions). It must be
 * an absolute path outside the project directory, so the agent cannot edit it from the project. Throws when it cannot be
 * read or is invalid.
 */
function readExternalRules(path, cwd) {
  if (!isAbsolute(path)) throw new Error('OMC_PUBLIC_BOUNDARY_CONFIG must be an absolute path');
  let real;
  try {
    real = realpathSync(path);
  } catch {
    throw new Error('the external rules file cannot be read');
  }
  // The project is the repository of cwd, not cwd itself: a hook run in a subdirectory still sees the whole project.
  if (isUnder(real, realOrResolved(tddProjectRoot(cwd)))) {
    throw new Error('the external rules file is inside the project; move it out of the project directory');
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(real, 'utf8'));
  } catch {
    throw new Error('the external rules file cannot be read or is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('the external rules file must hold a JSON object');
  }
  for (const key of Object.keys(parsed)) {
    if (!EXTERNAL_RULE_KEYS.has(key)) throw new Error(`the external rules file has an unknown key: ${key}`);
  }
  const orgMarkers = listOf(parsed, 'orgMarkers', 'externalRules');
  const privatePaths = listOf(parsed, 'privatePaths', 'externalRules');
  compileExpressions('externalRules.orgMarkers', orgMarkers, 'gi');
  compileExpressions('externalRules.privatePaths', privatePaths, 'gi');
  return { orgMarkers, privatePaths };
}

/**
 * The rules the boundary applies: the `publicBoundary` section of the configuration file, and while the lock is on, the
 * external rules file with its organization markers and private paths. Throws when a file cannot be read or is invalid.
 *
 * @param {{ configPath: string, cwd: string, env?: NodeJS.ProcessEnv }} call
 */
export function loadPublicBoundaryRules({ configPath, cwd, env = process.env }) {
  const settings = readPublicBoundarySettings(configPath);
  const path = externalRulesPath(env);
  if (path === null) return settings;
  const external = readExternalRules(path, cwd);
  return {
    ...settings,
    orgMarkers: [...settings.orgMarkers, ...external.orgMarkers],
    privatePaths: external.privatePaths,
  };
}

/**
 * The added lines of a unified diff with zero context, as a Map from the new path to `{ number, text, hunk }` lines.
 * `hunk` numbers the hunk of each line, so the lines of two hunks are not read as one text.
 */
export function addedLinesByFile(diff) {
  const files = new Map();
  let file = null;
  let newLine = 0;
  let hunk = 0;
  // A `+++` line is a file header only before the first hunk of a file; inside a hunk it is an added line.
  let inHunk = false;
  // The parents of a combined hunk (see below), 0 in a plain hunk.
  let parents = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ') || line.startsWith('diff --combined ')) {
      inHunk = false;
      file = null;
    } else if (!inHunk && line.startsWith('+++ ')) {
      const target = line.slice(4);
      file = target === '/dev/null' ? null : target.replace(/^b\//, '');
      if (file !== null && !files.has(file)) files.set(file, []);
    } else if (line.startsWith('@@ ')) {
      inHunk = true;
      parents = 0;
      hunk += 1;
      const match = /\+(\d+)(?:,\d+)? @@/.exec(line);
      newLine = match ? Number(match[1]) : 0;
    } else if (line.startsWith('@@@')) {
      // A combined hunk of a merge has one column of prefix per parent, then the line: `++text` is in no parent, so it is added by
      // hand, and `+ text` is taken from the second parent. A column that is not `-` belongs to the result.
      inHunk = true;
      parents = /^@+/.exec(line)[0].length - 1;
      hunk += 1;
      const match = /\+(\d+)(?:,\d+)? @/.exec(line);
      newLine = match ? Number(match[1]) : 0;
    } else if (inHunk && parents > 0 && !line.startsWith('\\')) {
      const columns = line.slice(0, parents);
      if (file !== null && columns === '+'.repeat(parents)) files.get(file)?.push({ number: newLine, text: line.slice(parents), hunk });
      if (/[^-]/.test(columns)) newLine += 1;
    } else if (inHunk && line.startsWith('+') && file !== null) {
      files.get(file)?.push({ number: newLine, text: line.slice(1), hunk });
      newLine += 1;
    }
  }
  return files;
}

// One group of lines scanned as one text; the hits map to the line that holds the match.
function scanGroup(lines, settings) {
  const text = lines.map((line) => line.text).join('\n');
  const starts = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.text.length + 1;
  }
  const hits = classifyPrivateText(text, PUBLIC_BOUNDARY_CATEGORIES, {
    orgMarkers: settings.orgMarkers,
    allowedUrls: settings.allowPrivateDocUrls,
    privatePaths: settings.privatePaths,
  });
  return hits.map((hit) => {
    let k = starts.length - 1;
    while (k > 0 && starts[k] > hit.index) k -= 1;
    return { line: lines[k].number, category: hit.category, reason: hit.reason };
  });
}

/**
 * Scans numbered lines and maps each hit to its line. The lines of one hunk are one text (the rules that span lines
 * apply within it); lines of different hunks are not joined. Returns `{ line, category, reason }` per hit; the matched
 * text is not returned.
 *
 * @param {{ number: number, text: string, hunk?: number }[]} lines
 * @param {{ orgMarkers: string[], allowPrivateDocUrls: string[] }} settings
 */
export function scanLines(lines, settings) {
  const groups = new Map();
  for (const line of lines) {
    const key = line.hunk ?? 0;
    const group = groups.get(key);
    // Appended in place: copying the group per line is quadratic in the size of one file.
    if (group === undefined) groups.set(key, [line]);
    else group.push(line);
  }
  return [...groups.values()].flatMap((group) => scanGroup(group, settings));
}

// Text of a string, numbered from 1.
function numbered(text) {
  return text.split('\n').map((line, index) => ({ number: index + 1, text: line }));
}

// Every string in a tool input, at any depth.
function stringValues(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringValues);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(stringValues);
  return [];
}

// A leading `~` names the home directory, as the shell expands it.
function expandHome(path) {
  return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
}

// The text of a regular file of at most 256 KiB, or null when it cannot be read or is longer (the write then gets no verdict from it).
function readBoundedFile(path) {
  let fd;
  try {
    fd = openRegularFile(path);
  } catch {
    return null;
  }
  try {
    if (fstatSync(fd).size > PUBLIC_BOUNDARY_READ_BYTES) return null;
    const buffer = Buffer.alloc(PUBLIC_BOUNDARY_READ_BYTES);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString('utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

// One git call with the bounded timeout, in the repository of gitInvocation; null when git fails or runs past the limit.
function git(repo, args, maxBuffer) {
  try {
    return execFileSync('git', ['-c', 'core.quotePath=off', ...args], {
      cwd: repo.dir,
      env: { ...process.env, ...repo.env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: BOUNDED_GIT_TIMEOUT_MS,
      windowsHide: true,
      ...(maxBuffer === undefined ? {} : { maxBuffer }),
    });
  } catch {
    return null;
  }
}

// Whether a part is one that a shell expansion may change (a double-quoted part, when one of its parts is).
function isExpansionPart(part) {
  return EXPANSION_PARTS.has(part.kind) || (part.kind === 'double' && part.parts.some(isExpansionPart));
}

// The simple commands of a shell line (operators separate them), each with its words and the offsets of its first and last
// word. A word is read by wordTextOf; in an argument (not in command position) a word that is only a quoted here-document
// in a command substitution is the body of that here-document.
function simpleCommands(command) {
  const commands = [];
  let words = [];
  let subs = [];
  let start = 0;
  let end = 0;
  // A redirection takes the word after it as its target: a file, neither an argument nor a command. The redirection does not end the command.
  let target = false;
  for (const token of tokenizeBash(command).tokens) {
    if (token.type === 'redir') {
      if (token.target === undefined) target = true;
    } else if (token.type === 'word') {
      if (target) {
        target = false;
        continue;
      }
      if (words.length === 0 && isArithmeticCommand(token, command)) continue;
      if (words.length === 0) start = token.start;
      // In command position the body stays unknown, as any other expansion there does.
      const body = words.length > 0 ? quotedHeredocBody(token, command) : null;
      words.push(body ?? wordTextOf(token, command));
      subs.push(...substitutionTexts(token.parts, command));
      end = token.end;
    } else {
      target = false;
      if (words.length > 0) {
        commands.push({ words, start, end, subs });
        words = [];
        subs = [];
      }
    }
  }
  if (words.length > 0) commands.push({ words, start, end, subs });
  return commands;
}

// The text of a word. From the first part that a shell expansion may change, the rest of the word is marked UNKNOWN_WORD;
// the literal text before it stays, so a flag written with its value in the same word (`--body="$X"`) keeps its name.
// A double-quoted part keeps the literal text before its own first expansion (`"--body=$X"`).
function wordTextOf(word, command) {
  const first = word.parts.findIndex(isExpansionPart);
  if (first < 0) return wordValue(word, command);
  const part = word.parts[first];
  const inner = part.kind === 'double' ? part.parts.findIndex(isExpansionPart) : -1;
  // Inside a double-quoted part, the literal text before its first expansion is the head, and the part from that expansion on
  // is the rest: the head is not repeated after the marker.
  if (inner > 0) {
    const head = [...word.parts.slice(0, first), { ...part, parts: part.parts.slice(0, inner) }];
    const rest = [{ ...part, parts: part.parts.slice(inner) }, ...word.parts.slice(first + 1)];
    return wordValue({ parts: head }, command) + UNKNOWN_WORD + wordValue({ parts: rest }, command);
  }
  return wordValue({ parts: word.parts.slice(0, first) }, command) + UNKNOWN_WORD + wordValue({ parts: word.parts.slice(first) }, command);
}

// Whether a word is an arithmetic command, `((...))`: one arithmetic part that the command text opens with two parentheses.
// It runs no command.
function isArithmeticCommand(token, command) {
  return token.parts.length === 1 && token.parts[0].kind === 'arith' && command.startsWith('((', token.start);
}

// The text of a word that ends in `$(cat <<'DELIM' ... DELIM)` (possibly in double quotes) with a quoted delimiter, after a
// literal prefix (`--body="$(cat ...)"`): no expansion changes the body, so it is the text of the word. Null for any other
// word, and when a line of the body repeats the delimiter (the commands after that line would run as well).
function quotedHeredocBody(word, command) {
  const last = word.parts.length - 1;
  if (last < 0 || word.parts.slice(0, last).some(isExpansionPart)) return null;
  const tail = word.parts[last];
  const part = tail.kind === 'double' && tail.parts.length === 1 ? tail.parts[0] : tail;
  if (part.kind !== 'cmdsub' || !part.closed) return null;
  const match = CAT_HEREDOC.exec(command.slice(part.start, part.end));
  if (match === null) return null;
  const [, , delimiter, body] = match;
  if (body.split('\n').some((line) => line.trim() === delimiter)) return null;
  return wordValue({ parts: word.parts.slice(0, last) }, command) + body;
}

// The words of each simple command of a PowerShell line: code split on white space and on `;`, `|` and `&`. A quoted
// part joins the word it touches and is read as its text; a part that PowerShell expands (a `$`, a here-string, an
// unclosed quote) marks its word UNKNOWN_WORD where the expansion starts, so the text before it keeps the flag name
// (`--body=$x` reads as `--body=` and then the marker).
function powerShellCommands(command) {
  const commands = [];
  let words = [];
  let word = null;
  let expandAt = -1;
  // The targets of the `>` redirections of the command being read, and whether the next word is one.
  let targets = [];
  let redirectNext = false;
  // Whether the last segment read was a closed quoted literal: a `{` at the start of the next code segment may follow it (`'a'{` in a switch).
  let quotedBefore = false;
  // Open parentheses, each with the command it sits in; open braces (true: a script block; false: a variable, a hash table or text).
  const parens = [];
  const braces = [];
  const blockKeywords = new Set(['try', 'catch', 'finally', 'else', 'elseif', 'do', 'until', 'while', 'for', 'foreach', 'if', 'switch', 'function', 'filter', 'trap', 'process', 'begin', 'end', 'default', '%', '.', 'foreach-object', 'where-object']);
  // A `{` that touches a word opens a script block after a block keyword (`try{`, `default{`, `%{`, `ForEach-Object{`), after `catch [Type]` or
  // `trap [Type]`, after `function f` (with or without a `(...)` list after the name), or after a quoted literal (`'a'{`).
  const opensBlockAfter = (text, literal) => literal || blockKeywords.has(text.toLowerCase()) || (words.length === 1 && /^(catch|trap)$/i.test(words[0]) && text.endsWith(']')) || (words.length === 1 && /^(function|filter)$/i.test(words[0]));
  const add = (text, expandable, at = 0) => {
    if (expandable && expandAt < 0) expandAt = (word ?? '').length + at;
    word = (word ?? '') + text;
  };
  const endWord = () => {
    if (word !== null) {
      const text = expandAt < 0 ? word : word.slice(0, expandAt) + UNKNOWN_WORD + word.slice(expandAt);
      // The word after a `>` is the target of the redirection, not an argument of the command.
      if (redirectNext) targets.push(text);
      else words.push(text);
      redirectNext = false;
    }
    word = null;
    expandAt = -1;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0 || targets.length > 0) {
      words.targets = targets;
      commands.push(words);
    }
    words = [];
    targets = [];
    redirectNext = false;
  };
  // An open parenthesis saves the command it sits in; the commands inside it are read on their own.
  const openParen = (group) => {
    parens.push({ group, words, word, expandAt, targets, redirectNext });
    words = [];
    word = null;
    expandAt = -1;
    targets = [];
    redirectNext = false;
  };
  // A group that starts a command is restored as it was. Any other group is an unknown word of the command it sits in.
  const closeParen = () => {
    endCommand();
    const saved = parens.pop();
    words = saved.words;
    targets = saved.targets;
    redirectNext = saved.redirectNext;
    if (saved.group) {
      word = saved.word;
      expandAt = saved.expandAt;
      return;
    }
    word = saved.word ?? '';
    expandAt = saved.expandAt;
    add('', true);
  };
  for (const segment of tokenizePowerShell(command)) {
    if (segment.kind === 'comment') continue;
    if (segment.kind === 'single') {
      add(segment.closed ? segment.text.slice(1, -1).replace(/''/g, "'") : '', !segment.closed);
      quotedBefore = segment.closed;
    } else if (segment.kind === 'double') {
      const content = segment.closed ? segment.text.slice(1, -1).replace(/`(.)/gs, '$1') : '';
      const dollar = content.indexOf('$');
      add(content, !segment.closed || dollar >= 0, Math.max(dollar, 0));
      quotedBefore = segment.closed;
    } else if (segment.kind === 'here-single' && segment.closed) {
      // A closed @'...'@ is not expanded: its body is the text of the word.
      add(segment.text.slice(2, -3).replace(/^\r?\n/, ''), false);
    } else if (segment.kind !== 'code') {
      add('', true);
    } else {
      const literalBefore = quotedBefore;
      quotedBefore = false;
      for (let k = 0; k < segment.text.length; k += 1) {
        const char = segment.text[k];
        // A backtick before a line break continues the command on the next line; a bare line break ends it.
        if (char === '`' && (segment.text[k + 1] === '\n' || (segment.text[k + 1] === '\r' && segment.text[k + 2] === '\n'))) {
          endWord();
          k = segment.text.indexOf('\n', k);
        } else if (char === '\n') endCommand();
        else if (/\s/.test(char)) endWord();
        else if (char === ';' || char === '|' || char === '&') endCommand();
        // A script block opens with a `{` that starts a command or touches a keyword (`try{`), and its `}` ends the command. A `{`
        // after `$` or `@`, or touching any other word, is a variable, a hash table or text: its `}` is text too.
        else if (char === '{' && (word === '$' || word === '@' || (word !== null && word !== '' && !opensBlockAfter(word, literalBefore && k === 0)))) {
          braces.push(false);
          add(char, false);
        } else if (char === '{') {
          endCommand();
          braces.push(true);
        } else if (char === '}' && braces.length > 0) {
          if (braces.pop()) endCommand();
          else add(char, false);
        } else if (char === '}' && word === null) endCommand();
        // A `(` that starts a command opens a group, whose commands are read on their own. Any other `(` (after `$` or `@`, or in an
        // argument) opens an argument: an unknown word of the command that holds it.
        else if (char === '(') openParen(word === null && words.length === 0);
        // A `)` closes the innermost open parenthesis. Without one, it ends the command that holds it.
        else if (char === ')' && parens.length > 0) closeParen();
        else if (char === ')') endCommand();
        // `+=` is an assignment as `=` is: its target is a command of its own, and the value is the next command.
        else if (char === '+' && segment.text[k + 1] === '=' && (word === null ? words.length === 1 && words[0].replace(UNKNOWN_WORD, '').startsWith('$') : words.length === 0 && word.startsWith('$'))) {
          endCommand();
          k += 1;
        }
        // A `>` takes the next word as the target of a redirection, with or without a space before the target.
        else if (char === '>') {
          endWord();
          redirectNext = true;
        }
        // An assignment, `$name = value` or `$name=value`: the target is a command of its own, and the value is the next command.
        else if (char === '=' && (words.length === 0 ? word?.startsWith('$') === true : word === null && words.length === 1 && words[0].replace(UNKNOWN_WORD, '').startsWith('$'))) endCommand();
        else add(char, char === '$' || char === '(' || (char === '@' && /[({]/.test(segment.text[k + 1] ?? '')));
      }
    }
  }
  while (parens.length > 0) closeParen();
  endCommand();
  return commands;
}

// The words of each simple command of a PowerShell line as the dev branch reads them: code split on white space and on `;`, `|` and `&`,
// a quoted part read as its text, an expansion marked UNKNOWN_WORD. It has no rules for parentheses, assignments, blocks or redirections.
// shellSends reads a PowerShell line with this reader and with powerShellCommands, and refuses when either finds a send.
function powerShellCommandsFlat(command) {
  const commands = [];
  let words = [];
  let word = null;
  let expandAt = -1;
  const add = (text, expandable, at = 0) => {
    if (expandable && expandAt < 0) expandAt = (word ?? '').length + at;
    word = (word ?? '') + text;
  };
  const endWord = () => {
    if (word !== null) words.push(expandAt < 0 ? word : word.slice(0, expandAt) + UNKNOWN_WORD + word.slice(expandAt));
    word = null;
    expandAt = -1;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (const segment of tokenizePowerShell(command)) {
    if (segment.kind === 'comment') continue;
    if (segment.kind === 'single') {
      add(segment.closed ? segment.text.slice(1, -1).replace(/''/g, "'") : '', !segment.closed);
    } else if (segment.kind === 'double') {
      const content = segment.closed ? segment.text.slice(1, -1).replace(/`(.)/gs, '$1') : '';
      const dollar = content.indexOf('$');
      add(content, !segment.closed || dollar >= 0, Math.max(dollar, 0));
    } else if (segment.kind === 'here-single' && segment.closed) {
      // A closed @'...'@ is not expanded: its body is the text of the word.
      add(segment.text.slice(2, -3).replace(/^\r?\n/, ''), false);
    } else if (segment.kind !== 'code') {
      add('', true);
    } else {
      for (let k = 0; k < segment.text.length; k += 1) {
        const char = segment.text[k];
        // A backtick before a line break continues the command on the next line; a bare line break ends it.
        if (char === '`' && (segment.text[k + 1] === '\n' || (segment.text[k + 1] === '\r' && segment.text[k + 2] === '\n'))) {
          endWord();
          k = segment.text.indexOf('\n', k);
        } else if (char === '\n') endCommand();
        else if (/\s/.test(char)) endWord();
        else if (char === ';' || char === '|' || char === '&') endCommand();
        else add(char, char === '$' || (char === '@' && /[({]/.test(segment.text[k + 1] ?? '')));
      }
    }
  }
  endCommand();
  return commands;
}

// The name of a command word: its basename without a directory or an .exe suffix.
function commandName(word) {
  if (BRACE_LIST.test(word)) return UNKNOWN_WORD;
  const name = basename(word.replace(/\\/g, '/')).replace(/\.exe$/i, '');
  // An expansion that holds the last slash (`${GH:-/usr/bin/gh}`, `$(cat /x/tool)`, `$CMD`) leaves its `}`, `)`, backtick or `$`,
  // or the marker itself, in the name: what follows the slash is then no name, so it is unknown. A word with no expansion is
  // read as it is (a literal `}` is a word, not a name).
  return word.includes(UNKNOWN_WORD) && /[\u0000$})`]/.test(name) ? UNKNOWN_WORD : name;
}

// The words an option of a wrapper takes with it: 2 when its value is the next word (`-u bob`, `--user bob`, `-nu bob`), else 1.
// A short option whose value is in the same word (`-ubob`) takes no next word.
function wrapperOptionWidth(word, values) {
  if (word.startsWith('--')) return values.has(word) ? 2 : 1;
  for (let k = 1; k < word.length; k += 1) {
    if (values.has(`-${word[k]}`)) return k === word.length - 1 ? 2 : 1;
  }
  return 1;
}

// The words of a simple command without what stands in front of the command name: environment assignments, reserved
// words, wrappers, the options of `xargs`, and the options and duration of `timeout`.
function unwrapped(words) {
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    // An option is never a command name: `--chdir=/srv/env` names a directory, not the env wrapper.
    const name = word.startsWith('-') ? '' : commandName(word);
    if (ENV_ASSIGNMENT.test(word.replace(UNKNOWN_WORD, ''))) {
      i += 1;
    } else if (WRAPPERS.has(name)) {
      // Before the reserved words: `time` is both, and the options after it belong to the wrapper (`time -p git push`).
      i += 1;
      const values = WRAPPER_VALUE_OPTIONS.get(name) ?? new Set();
      while (i < words.length && words[i].startsWith('-')) i += wrapperOptionWidth(words[i], values);
    } else if (RESERVED_BEFORE_COMMAND.has(word)) {
      i += 1;
    } else if (name === 'xargs') {
      // xargs runs its command after its options (see xargsOptionsScan).
      i = xargsOptionsScan(words, i + 1).at;
    } else if (name === 'timeout') {
      i += 1;
      while (i < words.length && words[i].startsWith('-')) i += TIMEOUT_VALUE_OPTIONS.has(words[i]) ? 2 : 1;
      i += 1;
    } else {
      break;
    }
  }
  return words.slice(i);
}

// The directory `-C` or `cd` names, relative to the directory before it; null when the name or that directory is not known.
function directoryOf(base, target) {
  if (base === null || target.includes(UNKNOWN_WORD)) return null;
  return resolve(base, expandHome(target));
}

// The directory after a `cd`: the home directory for a bare `cd`, else its operand. Null when the operand is not known
// (`cd -`, a shell expansion) or the directory before it is not.
function cdTarget(argv, dir) {
  const operand = argv.slice(1).find((word) => word === '-' || !word.startsWith('-'));
  if (operand === undefined) return homedir();
  if (operand === '-') return null;
  return directoryOf(dir, operand);
}

// The directory option of a wrapper, read as getopt reads it: `-C<dir>` or `-C <dir>` for env, `-D<dir>` or `-D <dir>` for sudo,
// and `--chdir=<dir>` or `--chdir <dir>` for both. Returns the value (null when the word that holds it is missing) and how many
// words the option takes from `at`; null when the word at `at` is not that option.
function chdirOption(wrapper, words, at) {
  const short = wrapper === 'env' ? 'C' : 'D';
  const word = words[at];
  if (word === '--chdir') return { value: words[at + 1] ?? null, count: 2 };
  if (word.startsWith('--chdir=')) return { value: word.slice('--chdir='.length), count: 1 };
  if (word.startsWith('--') || !word.startsWith('-')) return null;
  // The directory option may follow switches in one word (`env -iC <dir>`). A value option before it takes the rest of the word,
  // so the directory option is not in that word (`env -uC` unsets C).
  const values = WRAPPER_VALUE_OPTIONS.get(wrapper) ?? new Set();
  for (let k = 1; k < word.length; k += 1) {
    if (word[k] === short) {
      const rest = word.slice(k + 1);
      return rest === '' ? { value: words[at + 1] ?? null, count: 2 } : { value: rest, count: 1 };
    }
    if (values.has(`-${word[k]}`)) return null;
  }
  return null;
}

// The directory a command runs in after the wrappers before its name, from their directory options (chdirOption). Null when such
// a directory is not known. A `cd` in the shell is not a wrapper (see shellSends).
function wrapperDirectory(words, argv, dir) {
  const prefix = words.slice(0, words.length - argv.length);
  let current = dir;
  let wrapper = null;
  for (let i = 0; i < prefix.length; i += 1) {
    const option = wrapper === null ? null : chdirOption(wrapper, prefix, i);
    if (option !== null) {
      current = option.value === null ? null : directoryOf(current, option.value);
      i += option.count - 1;
    } else if (WRAPPERS.has(commandName(prefix[i]))) {
      wrapper = commandName(prefix[i]);
    }
  }
  return current;
}

// The git subcommand of an argument vector (after `-C <dir>`, `-c <key=value>` and similar), with its index and the
// repository git reads (see repositoryOf). `assigned` holds the GIT_DIR and GIT_WORK_TREE values set before the command.
function gitInvocation(argv, cwd, assigned = {}) {
  let dir = cwd;
  // The values the command sets. An option wins over the variable of the same name, as git reads it.
  const variables = { ...assigned };
  for (let i = 1; i < argv.length; i += 1) {
    const word = argv[i];
    if (GIT_REPO_OPTION.test(word)) {
      const attached = word.includes('=');
      const value = attached ? word.slice(word.indexOf('=') + 1) : (argv[i + 1] ?? '');
      if (!attached) i += 1;
      variables[word.startsWith('--git-dir') ? 'GIT_DIR' : 'GIT_WORK_TREE'] = value;
    } else if (GIT_VALUE_OPTIONS.has(word)) {
      if (word === '-C') dir = directoryOf(dir, argv[i + 1] ?? '.');
      i += 1;
    } else if (!word.startsWith('-')) {
      return { subcommand: word, index: i, repo: repositoryOf(dir, variables) };
    }
  }
  return { subcommand: null, index: -1, repo: null };
}

// The repository a git call reads: the directory it runs in and the GIT_DIR and GIT_WORK_TREE values that name it, made absolute
// from that directory (git reads a relative one from there). Null when the directory is not known, or a value is unknown or empty.
function repositoryOf(dir, variables) {
  if (dir === null) return null;
  const env = {};
  for (const [key, value] of Object.entries(variables)) {
    const path = value === '' ? null : directoryOf(dir, value);
    if (path === null) return null;
    env[key] = path;
  }
  return { dir, env };
}

// The GIT_DIR and GIT_WORK_TREE assignments before the command name (`GIT_DIR=<dir> git push`, `env GIT_DIR=<dir> git push`). When an
// earlier command of the line set one (`exported`, see shellSends), both are unknown unless this command assigns them.
function assignedRepository(words, argv, exported) {
  const variables = exported ? { GIT_DIR: UNKNOWN_WORD, GIT_WORK_TREE: UNKNOWN_WORD } : {};
  for (const word of words.slice(0, words.length - argv.length)) {
    const match = REPOSITORY_ASSIGNMENT.exec(word);
    if (match) variables[match[1]] = match[2];
  }
  return variables;
}

// Whether a simple command sets GIT_DIR or GIT_WORK_TREE for the commands after it on the line. In PowerShell, a word with
// `$env:GIT_DIR` or `${env:GIT_DIR}` does. In Bash, a standalone assignment (`GIT_DIR=<dir>`) does, and so does a builtin that names
// one of them (`export GIT_DIR=<dir>`, `declare -x`, `read GIT_DIR`, `printf -v GIT_DIR`). An assignment before a command
// (`GIT_DIR=<dir> git log`) sets it for that command only; unset, grep, echo and `git_dir=` do not set it.
function setsRepositoryVariable(words, argv, powershell) {
  if (powershell) return words.some((word) => POWERSHELL_REPOSITORY_VARIABLE.test(word.replace(UNKNOWN_WORD, '')));
  if (argv.length === 0) return words.some((word) => REPOSITORY_ASSIGNMENT.test(word));
  // `builtin` and `eval` run the command that follows them, so that command is the one read (`eval export GIT_DIR=<dir>`).
  let at = 0;
  while (argv[at] === 'builtin' || argv[at] === 'eval') at += 1;
  const command = argv.slice(at);
  if (command.length === 0) return false;
  const name = commandName(command[0]);
  if (name === 'printf') {
    const v = command.indexOf('-v');
    return v >= 0 && namesRepositoryVariable(command[v + 1]);
  }
  if (!SETTING_BUILTINS.has(name)) return false;
  const operands = BUILTIN_VALUE_OPTIONS.has(name)
    ? operandsAfterOptions(command.slice(1), BUILTIN_VALUE_OPTIONS.get(name))
    : command.slice(1);
  return operands.some(namesRepositoryVariable);
}

// Whether a word that a builtin sets names GIT_DIR or GIT_WORK_TREE. A name that a shell expansion makes (`export $NAME=<dir>`) is
// taken as one: its value is not known.
function namesRepositoryVariable(word) {
  return word !== undefined && (word.startsWith(UNKNOWN_WORD) || REPOSITORY_NAME.test(word));
}

// The operands of a builtin after its options, read as getopt reads them: an option is a word that starts with -, and an option in
// valueLetters takes the rest of its word or the next word. Options end at the first operand or at --.
function operandsAfterOptions(args, valueLetters) {
  let at = 0;
  while (at < args.length && args[at].startsWith('-') && args[at] !== '-') {
    if (args[at] === '--') {
      at += 1;
      break;
    }
    const letters = [...args[at].slice(1)];
    const value = letters.findIndex((letter) => valueLetters.has(letter));
    at += value === letters.length - 1 ? 2 : 1;
  }
  return args.slice(at);
}

// The directory commands of a shell: `cd`, `pushd`, `popd`, and in PowerShell the location cmdlets and their aliases.
function directoryCommand(name, powershell) {
  if (!powershell) return name === 'cd' || name === 'pushd' || name === 'popd' ? name : null;
  const lower = name.toLowerCase();
  if (['cd', 'chdir', 'sl', 'set-location'].includes(lower)) return 'cd';
  if (lower === 'pushd' || lower === 'push-location') return 'pushd';
  return lower === 'popd' || lower === 'pop-location' ? 'popd' : null;
}

// The directory after a `pushd`. A bare Bash `pushd`, `+N`, `-N` and `-n` work on the directory stack and are not followed.
function pushdTarget(argv, dir, powershell) {
  if (powershell) return argv.length === 1 ? dir : cdTarget(argv, dir);
  const operand = argv[1];
  return operand === undefined || /^[+-]/.test(operand) ? null : directoryOf(dir, operand);
}

// The global flags of gh that take their value from the next word: the repository and the host. Their value is no group or verb.
const GH_GLOBAL_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname']);

// The group, the verb and the arguments after the verb of a gh command, after its global flags.
function ghWords(argv) {
  let at = 1;
  while (at < argv.length && argv[at].startsWith('-')) at += GH_GLOBAL_VALUE_FLAGS.has(argv[at]) ? 2 : 1;
  return { group: argv[at], action: argv[at + 1], rest: argv.slice(at + 2) };
}

function isGhWrite(argv) {
  const { group, action } = ghWords(argv);
  return commandName(argv[0]) === 'gh' && GH_GROUPS.has(group) && GH_ACTIONS.has(action);
}

// A simple command that sends text out: a gh write, or a git push.
function sendsText(argv, cwd) {
  if (argv.length === 0) return false;
  if (isGhWrite(argv)) return true;
  return commandName(argv[0]) === 'git' && gitInvocation(argv, cwd).subcommand === 'push';
}

// The short switches of one `gh` command beyond GH_SWITCH_FLAGS.
function ghCommandSwitchFlags(group, action) {
  return GH_COMMAND_SWITCH_FLAGS.get(`${group} ${action}`) ?? new Set();
}

// The value flags of one `gh` command: a Map from each flag to its kind ('text', 'file' or 'name').
function ghValueFlags(group, action) {
  const kinds = new Map();
  for (const flag of GH_TEXT_FLAGS) kinds.set(flag, 'text');
  for (const flag of GH_FILE_FLAGS) kinds.set(flag, 'file');
  if (action === 'close' || action === 'reopen') for (const flag of GH_CLOSE_TEXT_FLAGS) kinds.set(flag, 'text');
  if (action === 'create' && (group === 'issue' || group === 'pr')) for (const flag of GH_PROJECT_FLAGS) kinds.set(flag, 'text');
  if (group === 'gist') {
    for (const flag of GH_GIST_TEXT_FLAGS) kinds.set(flag, 'text');
    for (const flag of GH_GIST_NAME_FLAGS) kinds.set(flag, 'name');
    for (const flag of GH_GIST_FILE_FLAGS) kinds.set(flag, 'file');
  }
  return kinds;
}

// The value flag that an argument names, with its value and the number of arguments after it that the value uses:
// `--flag=value`, `--flag value`, `-Xvalue`, `-X value`, or a short cluster such as `-dF file`, where the first letter
// that takes a value takes the rest of the cluster or the next argument; a letter that is neither a value flag nor a known
// switch ends the cluster, so the arguments after it are not its value. Null when the argument is no value flag here.
function valueFlag(arg, next, kinds, switches) {
  if (arg.startsWith('--')) {
    const equals = arg.indexOf('=');
    const kind = kinds.get(equals > 0 ? arg.slice(0, equals) : arg);
    if (kind === undefined) return null;
    return equals > 0 ? { kind, value: arg.slice(equals + 1), used: 0 } : { kind, value: next, used: 1 };
  }
  if (!arg.startsWith('-')) return null;
  for (let k = 1; k < arg.length; k += 1) {
    const flag = `-${arg[k]}`;
    const kind = kinds.get(flag);
    if (kind === undefined) {
      // `-Bmain` ends at `B` (a value flag this list does not have), so `m`, `a`, `i`, `n` are not read as flags.
      if (GH_SWITCH_FLAGS.has(flag) || switches.has(flag)) continue;
      return null;
    }
    const rest = arg.slice(k + 1);
    if (rest === '') return { kind, value: next, used: 1 };
    return { kind, value: k === 1 && rest.startsWith('=') ? rest.slice(1) : rest, used: 0 };
  }
  return null;
}

// The entry of a text argument: unreadable when a shell expansion may change it.
function textEntry(where, text) {
  return text.includes(UNKNOWN_WORD) ? { where, unreadable: true } : { where, text };
}

const OUTPUT_REDIRECTIONS = new Set(['>', '>>', '>|', '&>', '&>>', '<>']);

// The output redirections of a shell line: where each starts, and the text of its target (UNKNOWN_WORD when a shell expansion may change it).
function outputRedirections(command) {
  const { tokens } = tokenizeBash(command);
  const found = [];
  tokens.forEach((token, i) => {
    const target = tokens[i + 1];
    if (token.type === 'redir' && OUTPUT_REDIRECTIONS.has(token.value) && target?.type === 'word') {
      found.push({ at: token.start, target: wordTextOf(target, command) });
    }
  });
  return found;
}

// The names a command may write, for the rule that refuses a send when the line already names its body file: the targets of its output
// redirections (`>` in PowerShell), and every word of a command that is not known to only read. A shell text is read word by word.
function namesWrittenBy(command) {
  const argv = unwrapped(command.words);
  // The writes of the substitutions in its words (`x=$(cp a body.md)`) and of the commands that write a file they name (`sort -o`) count
  // before the next command runs.
  const names = [...(command.targets ?? []), ...(command.subs ?? []).flatMap(shellWrites), ...(METADATA_COMMANDS.has(commandName(argv[0] ?? '').toLowerCase()) ? [] : writeTargets(argv))];
  if (argv.length > 0 && !readsOnly(argv) && !METADATA_COMMANDS.has(commandName(argv[0]).toLowerCase())) names.push(...wordsOf(argv));
  return names;
}

// The text of each command substitution in the parts of a word (`$(cp a body.md)`), read from the line. Its writes count before the
// next command runs (see namesWrittenBy).
function substitutionTexts(parts, command) {
  return parts.flatMap((part) => {
    if (part.kind === 'cmdsub') return [command.slice(part.start + 2, part.end - 1)];
    return part.kind === 'double' ? substitutionTexts(part.parts, command) : [];
  });
}

// The commands that only read a file. A redirection of their output still writes (see namesWrittenBy).
const READ_ONLY_COMMANDS = new Set(['cat', 'ls', 'head', 'tail', 'wc', 'diff', 'cmp', 'test', '[', '[[', 'stat', 'file', 'grep', 'rg', 'get-content', 'test-path', 'get-item', 'less', 'jq', 'awk', 'sed', 'sort', 'gc', 'type', 'dir', 'gci', 'select-string', 'echo', 'printf']);
// A mode, owner, ACL or time change writes no text, so its words name no file that is sent (see namesWrittenBy).
const METADATA_COMMANDS = new Set(['chmod', 'chown', 'chgrp', 'chattr', 'setfacl', 'touch']);
const READ_ONLY_GIT = new Set(['add', 'diff', 'status', 'log', 'show', 'blame', 'ls-files', 'commit', 'push']);

// find reads a tree unless one of these actions writes or runs a command.
const FIND_ACTIONS = /^-(delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/;

function readsOnly(argv) {
  const name = commandName(argv[0]).toLowerCase();
  // gh reads except its download and clone, which write the file they name (`gh release download -O body.md`).
  if (name === 'gh') return !['download', 'clone'].includes(ghWords(argv).action);
  if (name === 'find') return !argv.some((word) => FIND_ACTIONS.test(word));
  if (name !== 'git') return READ_ONLY_COMMANDS.has(name);
  const { subcommand } = gitInvocation(argv, null);
  // git diff and git log write the file that --output names.
  return READ_ONLY_GIT.has(subcommand) && !argv.some((word) => word === '--output' || word.startsWith('--output='));
}

// The words of a command and, for a shell that runs a text, the words of that text.
function wordsOf(argv) {
  if (argv.length === 0) return [];
  const text = SHELLS.has(commandName(argv[0])) ? shellText(argv) : null;
  // A command of the shell text that only reads names no file it writes, so its words are left out.
  const inner = text === null ? [] : simpleCommands(text).flatMap(({ words }) => {
    const inside = unwrapped(words);
    return inside.length > 0 && readsOnly(inside) ? [] : wordsOf(inside);
  });
  return [...argv, ...inner];
}

// Whether a git commit reads its message from a file (-F, --file, --file=, -F<file>) that the line already names.
function commitReadsWritten(argv, written) {
  if (commandName(argv[0]) !== 'git') return false;
  const { subcommand, index } = gitInvocation(argv, null);
  if (subcommand !== 'commit') return false;
  const files = [];
  for (let i = index + 1; i < argv.length; i += 1) {
    const word = argv[i];
    if (word === '--file') files.push(argv[i + 1]);
    else if (word.startsWith('--file=')) files.push(word.slice('--file='.length));
    else if (/^-[^-]/.test(word)) files.push(shortFileValue(word, argv[i + 1]));
  }
  return files.some((file) => file !== undefined && written.some((w) => writesFile(w, file, '', false)));
}

// The file that a short option cluster of git commit gives with -F (`-F file`, `-Ffile`, `-aF file`, `-qFfile`), or undefined. A letter
// that takes a value before the F (`-mF` is the message F) ends the cluster without a file.
function shortFileValue(word, next) {
  for (let k = 1; k < word.length; k += 1) {
    if (word[k] === 'F') return word.length > k + 1 ? word.slice(k + 1) : next;
    if ('mCct'.includes(word[k])) return undefined;
  }
  return undefined;
}

// The values of the options `names` (lower case) in `args`: `-name value`, and `-name:value` or `--name=value` read as the value
// after the separator.
function optionValues(args, names) {
  const values = [];
  args.forEach((word, i) => {
    const lower = word.toLowerCase();
    for (const name of names) {
      if (lower === name) {
        if (i + 1 < args.length) values.push(args[i + 1]);
      } else if (lower.startsWith(`${name}:`) || lower.startsWith(`${name}=`)) {
        values.push(word.slice(name.length + 1));
      }
    }
  });
  return values;
}

// The targets that one simple command writes, for the known forms only: a copy, move or install, tee, sed -i, dd of=, curl -o or
// --output, the PowerShell cmdlets that write a file, and the -c text of a shell. The source of a copy is not a target.
function writeTargets(argv) {
  if (argv.length === 0) return [];
  const name = commandName(argv[0]).toLowerCase();
  const args = argv.slice(1);
  const positional = args.filter((word) => !word.startsWith('-'));
  switch (name) {
    case 'cp':
    case 'mv':
    case 'install':
    case 'copy-item':
    case 'move-item': {
      const dest = optionValues(args, ['-t', '--target-directory', '-destination']);
      if (dest.length > 0) return dest;
      return positional.length >= 2 ? [positional[positional.length - 1]] : [];
    }
    case 'tee':
      return positional;
    case 'sed': {
      // The first operand is the script unless -e or -f gives it; the files after it are the ones written in place.
      if (!args.some((word) => /^(-[^-]*i|--in-place)/.test(word))) return [];
      return args.some((word) => /^(-[^-]*[ef]|--expression|--file)/.test(word)) ? positional : positional.slice(1);
    }
    case 'sort':
      return optionValues(args, ['-o', '--output']);
    case 'dd':
      return args.filter((word) => word.startsWith('of=')).map((word) => word.slice('of='.length));
    case 'curl':
      return optionValues(args, ['-o', '--output']);
    case 'set-content':
    case 'add-content':
    case 'out-file': {
      const named = optionValues(args, ['-path', '-filepath', '-literalpath']);
      return named.length > 0 ? named : positional.slice(0, 1);
    }
    default: {
      const inner = SHELLS.has(name) ? shellText(argv) : null;
      return inner === null ? [] : shellWrites(inner);
    }
  }
}

// The targets of a shell line: its output redirections and the writes of its simple commands.
function shellWrites(text) {
  return [
    ...outputRedirections(text).map(({ target }) => target),
    ...simpleCommands(text).flatMap(({ words }) => writeTargets(unwrapped(words))),
  ];
}

// Whether a written name is the file that a read names. A name with an expansion matches by its last known part, and a name that
// is unknown as a whole matches no file. Otherwise both paths are resolved from the directory of the command.
function writesFile(written, name, cwd, powershell) {
  const text = powershell ? written.replace(/\\/g, '/').toLowerCase() : written;
  const at = text.lastIndexOf(UNKNOWN_WORD);
  // A name matches by its base name: the file itself, a path that ends in it, or a flag or an assignment with the file glued to it
  // (`-obody.md`, `--output=body.md`, `-Path:body.md`, `F=body.md`). The part after an unknown expansion is read as the name.
  const tail = at < 0 ? text : text.slice(at + 1);
  const base = fileBase(powershell ? name.toLowerCase() : name);
  if (tail === '') return false;
  if (tail === base || tail.endsWith(`/${base}`) || tail.endsWith(`=${base}`) || tail.endsWith(`:${base}`)) return true;
  return text.startsWith('-') && tail.endsWith(base);
}

// The base name of a file argument, without the marker, with a backslash read as a separator.
function fileBase(text) {
  return basename(text.replace(UNKNOWN_WORD, '').replace(/\\/g, '/'));
}

// The entry of a file argument: `-` is the standard input; a file that cannot be read is unreadable, and so is one that the
// command line writes (`contentWritten`): what it holds now is not the text that is sent.
function fileEntry(where, path, cwd, powershell, written, contentWritten) {
  if (path === '-') return { where, stdin: true };
  // PowerShell takes a backslash as a separator in a path; the POSIX reading of it is a different file.
  const name = powershell ? path.replace(/\\/g, '/') : path;
  if (name.includes(UNKNOWN_WORD)) return { where, unreadable: true };
  // A file that an earlier command of the line writes, or may change, is not read as it is on disk: its text is not known.
  if (written.some((w) => writesFile(w, name, cwd, powershell))) return { where, unreadable: true };
  const file = resolve(cwd, expandHome(name));
  const text = contentWritten.has(realOrResolved(file)) ? null : readBoundedFile(file);
  return text === null ? { where, unreadable: true } : { where, text };
}

// Text a `gh` write sends: the text of its value flags, the body files, and the gist files. The standard input (`-`) is
// an entry of its own: the caller reads it from the here-documents of the command.
function ghWriteTexts(argv, cwd, powershell, written, contentWritten) {
  const { group, action, rest } = ghWords(argv);
  const kinds = ghValueFlags(group, action);
  const switches = ghCommandSwitchFlags(group, action);
  const texts = [];
  // `gh gist edit` takes the id of the gist before its files; the id is not a file.
  let gistIdSeen = !(group === 'gist' && action === 'edit');
  for (let i = 0; i < rest.length; i += 1) {
    const found = valueFlag(rest[i], rest[i + 1], kinds, switches);
    if (found !== null) {
      i += found.used;
      if (found.value === undefined) continue;
      if (found.kind === 'text') texts.push(textEntry('gh argument', found.value));
      else if (found.kind === 'file') texts.push(fileEntry('gh body file', found.value, cwd, powershell, written, contentWritten));
    } else if (flagNameUnknown(rest[i], switches)) {
      // A flag whose name a shell expansion may change: the argument after it may be its value, which is not known.
      texts.push({ where: 'gh argument', unreadable: true });
    } else if (group === 'gist' && (rest[i] === '-' || !rest[i].startsWith('-'))) {
      if (gistIdSeen) texts.push(fileEntry('gist file', rest[i], cwd, powershell, written, contentWritten));
      else gistIdSeen = true;
    }
  }
  return texts;
}

// Whether a flag's name holds a part that a shell expansion may change, before any `=`. A short flag names one letter, so a
// marker after that letter is its value (`-R"$REPO"`); a marker in a name counts when it comes at once after the dash or in a
// long name (`-$F`, `--$NAME`).
function flagNameUnknown(arg, switches) {
  const marker = arg.indexOf(UNKNOWN_WORD);
  const equals = arg.indexOf('=');
  if (!arg.startsWith('-') || marker < 0 || (equals >= 0 && equals < marker)) return false;
  if (marker <= 1 || arg.startsWith('--')) return true;
  // After a switch letter the marker is the next letter of the cluster (`-a"$B"` may be `-ab`), not the value of a flag.
  const letter = `-${arg[marker - 1]}`;
  return GH_SWITCH_FLAGS.has(letter) || switches.has(letter);
}

// The bodies of the here-documents that start at or after `from` and before `to`. Null for a body that does not end, or an
// unquoted one that a shell expansion may change.
function heredocBodiesBetween(heredocs, from, to) {
  return heredocs
    .filter((heredoc) => heredoc.redirStart >= from && heredoc.redirStart < to)
    .map((heredoc) => (!heredoc.terminated || heredoc.unread || (!heredoc.quoted && /[$`]/.test(heredoc.body)) ? null : heredoc.body));
}

// The bodies that feed the standard input of the simple command at `index`: those it redirects, and those of a `cat` that
// the line pipes into it. A here-document of another command on the line is not its input.
function stdinHeredocs(commands, index, heredocs, command) {
  if (heredocs.length === 0) return [];
  const current = commands[index];
  const next = commands[index + 1];
  const own = heredocBodiesBetween(heredocs, current.start, next === undefined ? command.length : next.start);
  const prev = commands[index - 1];
  const piped = prev !== undefined && commandName(prev.words[0]) === 'cat' && /(^|[^|])\|([^|]|$)/.test(command.slice(prev.end, current.start));
  // A `cat` with a file operand reads that file into the standard input too, which is not read: the input is unknown.
  if (piped && prev.words.slice(1).some((word) => word !== '-' && !word.startsWith('-'))) return [null];
  return piped ? [...heredocBodiesBetween(heredocs, prev.start, current.start), ...own] : own;
}

// The entries to scan for a gh write: its texts, and for its standard input each here-document of the command. With no
// here-document, or one that cannot be read, the standard input is unreadable.
function ghEntries(argv, cwd, heredocs, powershell, written, contentWritten) {
  const entries = [];
  for (const entry of ghWriteTexts(argv, cwd, powershell, written, contentWritten)) {
    if (entry.stdin) {
      if (heredocs.length === 0 || heredocs.includes(null)) entries.push({ unreadable: true });
      else for (const body of heredocs) entries.push({ where: 'gh standard input', lines: numbered(body) });
    } else if (entry.unreadable) {
      entries.push({ unreadable: true });
    } else {
      entries.push({ where: entry.where, lines: numbered(entry.text) });
    }
  }
  return entries;
}

// The remote of a push that names none: the remote of the upstream (`@{push}`), else the push remote of the branch
// (branch.<b>.pushRemote), the push default (remote.pushDefault), the remote of the branch (branch.<b>.remote), the only remote the repository has, and origin.
function defaultPushRemote(repo, remotes) {
  const upstream = git(repo, ['rev-parse', '--abbrev-ref', '@{push}']);
  if (upstream !== null && upstream.includes('/')) return upstream.trim().split('/')[0];
  const branch = git(repo, ['symbolic-ref', '--short', '-q', 'HEAD'])?.trim() ?? '';
  const keys = branch === '' ? ['remote.pushDefault'] : [`branch.${branch}.pushRemote`, 'remote.pushDefault', `branch.${branch}.remote`];
  for (const key of keys) {
    const value = git(repo, ['config', '--get', key])?.trim();
    if (value) return value;
  }
  return remotes.length === 1 ? remotes[0].name : 'origin';
}

// The configured remotes of the repository that have an address, each with its fetch URLs and its push URLs, read from one
// `git remote -v`. A configuration section that names no URL (such as `[remote "x"] prune = true`) is no remote here. Null
// when git cannot list them (the directory of the push is unknown or is not a repository), so the push cannot be read.
function configuredRemotes(repo) {
  const listing = git(repo, ['remote', '-v']);
  if (listing === null) return null;
  const remotes = new Map();
  for (const line of listing.split('\n')) {
    // A partial clone adds its filter after the fetch address: `origin\tURL (fetch) [blob:none]`.
    const match = /^(\S+)\t(.+) \((fetch|push)\)(?: \[[^\]]*\])?$/.exec(line);
    if (match === null) continue;
    const [, name, url, kind] = match;
    if (!remotes.has(name)) remotes.set(name, { name, fetch: [], urls: [] });
    if (kind === 'fetch') remotes.get(name).fetch.push(url);
    else remotes.get(name).urls.push(url);
  }
  return [...remotes.values()];
}

// Whether a `branch` or `tag` command makes or moves a ref: it names one (an operand after the subcommand) and does not list,
// delete or show refs. `git branch` and `git tag` alone list them, and `git branch -d old` deletes one; neither sends a commit.
// Measured with git 2.47: `branch --color never` and `branch --abbrev 7` make a ref (the value is a name); `branch -a x`, `branch -r x`
// are refused by git, so they make none; `branch -u origin/main x` needs x to exist; `tag -v v0` verifies a tag that must exist.
function makesRef(subcommand, argv, at) {
  if (!REF_VERBS.has(subcommand)) return false;
  const words = argv.slice(at + 1);
  if (words.some((word) => REF_LIST_FLAGS.has(word.split('=')[0]) || /^-n\d*$/.test(word))) return false;
  if (subcommand === 'branch' && words.some((word) => upstreamOption(word) || remoteListOption(word))) return false;
  if (subcommand === 'tag' && words.some((word) => word === '-v' || word === '--verify')) return false;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (word === '--') return i + 1 < words.length;
    if (REF_VALUE_FLAGS.has(word)) i += 1;
    else if (!word.startsWith('-')) return true;
  }
  return false;
}

// The option of git branch that sets or unsets the upstream of a branch: -u (a short cluster such as -upub/main carries the
// value), --set-upstream-to, --unset-upstream. It makes no ref: git refuses a branch that does not exist.
function upstreamOption(word) {
  if (word.startsWith('--')) return word === '--unset-upstream' || word === '--set-upstream' || word.startsWith('--set-upstream-to');
  return /^-[A-Za-z]*u/.test(word);
}

// The option of git branch that lists all or remote-tracking refs (-a, -r, --all, --remotes). git refuses a branch name with it.
function remoteListOption(word) {
  return word === '--all' || word === '--remotes' || /^-(?!-)[A-Za-z]*[ar]/.test(word);
}

// Whether a git branch command sets or unsets the upstream of a branch: the remote a bare push takes changes with it.
function setsUpstream(argv, at) {
  return argv.slice(at + 1).some(upstreamOption);
}

// The operands of git push after its subcommand (the remote, then the refspecs), its long option names, whether it deletes,
// and the value of --repo (git uses it when no operand names the remote). The value of an option that takes one (-o, or a
// PUSH_LONG_VALUE option in the next word) is no operand.
function pushOperands(words) {
  const operands = [];
  const flags = new Set();
  let deletes = false;
  let repo;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (word === '--') {
      operands.push(...words.slice(i + 1));
      break;
    }
    if (word.startsWith('--')) {
      const equals = word.indexOf('=');
      const name = equals < 0 ? word : word.slice(0, equals);
      flags.add(name);
      if (name === '--delete') deletes = true;
      if (name === '--repo') repo = equals < 0 ? words[i + 1] : word.slice(equals + 1);
      if (equals < 0 && PUSH_LONG_VALUE.has(name)) i += 1;
    } else if (word.startsWith('-') && word !== '-') {
      for (let k = 1; k < word.length; k += 1) {
        if (word[k] === 'd') deletes = true;
        if (word[k] === 'o') {
          // The value of -o is the rest of the cluster, or else the next word.
          if (k === word.length - 1) i += 1;
          break;
        }
      }
    } else {
      operands.push(word);
    }
  }
  return { operands, flags, deletes, repo };
}

// The revisions that a push sends, from the words after the push subcommand: the source of each refspec (`src`, `+src`,
// `src:dst`, or `tag <name>` for refs/tags/<name>; a `:dst` refspec deletes and sends none; `:` and `+:` are the matching
// refspec, a MATCHING_REFSPEC source that pushTexts resolves to the branches the remote has), then the branches, refs or tags of
// --all, --mirror, --branches and --tags. HEAD when the push names no refspec and none of those options. A deletion sends none.
// Null when a source cannot be read (a shell expansion in the source, before any colon).
function pushSources(words) {
  const { operands, flags, deletes } = pushOperands(words);
  if (deletes) return [];
  const refspecs = operands.slice(1);
  const sources = [];
  for (let i = 0; i < refspecs.length; i += 1) {
    const spec = refspecs[i];
    if (spec === 'tag' && i + 1 < refspecs.length) {
      i += 1;
      if (refspecs[i].includes(UNKNOWN_WORD)) return null;
      sources.push(`refs/tags/${refspecs[i]}`);
      continue;
    }
    if (spec === ':' || spec === '+:') {
      sources.push(MATCHING_REFSPEC);
      continue;
    }
    const colon = spec.indexOf(':');
    const source = (colon < 0 ? spec : spec.slice(0, colon)).replace(/^\+/, '');
    if (source.includes(UNKNOWN_WORD)) return null;
    if (source !== '') sources.push(source);
  }
  const flagged = [...PUSH_FLAG_SOURCES].filter(([flag]) => flags.has(flag)).map(([, source]) => source);
  sources.push(...flagged);
  if (refspecs.length === 0 && flagged.length === 0) sources.push('HEAD');
  return sources;
}

// A remote matches a pattern when the whole address matches it (`*` stands for any run of characters).
function remoteMatches(url, patterns) {
  if (patterns.length === 0) return true;
  return patterns.some((pattern) => {
    const source = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp(`^${source}$`).test(url);
  });
}

// Whether a source names no commit: no ref or revision has that name, or the name is an object that is not a commit (a tree
// or a blob). A name whose object is missing is still a commit; git cannot read it, which is a different reason.
function namesNoCommit(repo, source) {
  const sha = git(repo, ['rev-parse', '--verify', '--quiet', source]);
  if (sha === null) return true;
  const id = sha.trim();
  if (git(repo, ['cat-file', '-e', id]) === null) return false;
  return git(repo, ['rev-parse', '--verify', '--quiet', `${id}^{commit}`]) === null;
}

// The local branches that the named remote has too, by its remote-tracking refs: what a matching refspec sends. Null when git cannot
// list them.
function matchingBranches(repo, remote) {
  const prefix = `refs/remotes/${remote}/`;
  const local = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/']);
  const tracked = git(repo, ['for-each-ref', '--format=%(refname)', prefix]);
  if (local === null || tracked === null) return null;
  const onRemote = new Set(tracked.split('\n').filter((ref) => ref.startsWith(prefix)).map((ref) => ref.slice(prefix.length)));
  return local.split('\n').filter((ref) => ref.startsWith('refs/heads/') && onRemote.has(ref.slice('refs/heads/'.length)));
}

// The reason for a push whose commit range git cannot read in time. A remote with no fetched refs leaves nothing out, so it
// is fetched first. An address that no remote names is added as a remote first.
function unreadablePushDenial(repo, remote, sources) {
  // A source that names no commit (a tag or branch that does not exist, a pattern) is the reason, whatever the fetched refs
  // are. A source whose object is missing is not one: its commits cannot be read. A source that starts with -- is a git log
  // option (--all, --branches, --tags), not a ref.
  if (sources.some((source) => !source.startsWith('--') && namesNoCommit(repo, source))) {
    return SOURCE_DENIAL;
  }
  if (remote === null) return UNNAMED_ADDRESS_DENIAL;
  const fetched = git(repo, ['for-each-ref', '--count=1', '--format=%(refname)', `refs/remotes/${remote}/`]);
  return fetched !== null && fetched.trim() === '' ? UNFETCHED_REMOTE_DENIAL : UNREADABLE_DENIAL;
}

// The option of `git log -p` that shows what a merge adds by hand: --diff-merges=remerge (git 2.36 or newer). An older git,
// or one whose version cannot be read, gets -m: the diff of the merge against each of its parents.
function mergeDiffOption(repo) {
  const match = /git version (\d+)\.(\d+)/.exec(git(repo, ['--version']) ?? '');
  if (match === null) return '-m';
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 2 || (major === 2 && minor >= 36) ? '--diff-merges=remerge' : '-m';
}

// The added lines of the revisions of a push, as git log -p shows them. A merge of three or more parents is read by -c, the combined
// diff: a line is added by hand only when no parent has it, so a line that a parent already holds is not sent again. The other
// revisions are read by mergeDiffOption, so a two-parent merge sends only what it adds by hand. When git cannot list the merges of
// the range, the whole range is read by -m. Null when git fails.
function pushedDiff(repo, range) {
  const flags = ['log', '-p', '--unified=0', '--no-color', '--no-ext-diff', '--format='];
  const octopus = git(repo, ['rev-list', '--min-parents=3', ...range], PUSH_GIT_MAX_BUFFER);
  if (octopus === null) return git(repo, [...flags, '-m', ...range], PUSH_GIT_MAX_BUFFER);
  if (octopus.trim() === '') return git(repo, [...flags, mergeDiffOption(repo), ...range], PUSH_GIT_MAX_BUFFER);
  const merges = git(repo, [...flags, '-c', '--min-parents=3', ...range], PUSH_GIT_MAX_BUFFER);
  const others = git(repo, [...flags, mergeDiffOption(repo), '--max-parents=2', ...range], PUSH_GIT_MAX_BUFFER);
  return merges === null || others === null ? null : merges + others;
}

// The texts of a push: the added lines of each commit that the remote does not have, and the commit messages. The commits
// are the revisions of the refspecs (see pushSources), without the remote-tracking refs that are public already (see `left`
// below). The remote is the one named, the remote
// whose push URL is the address named, or the default remote of a bare push (see defaultPushRemote). A push to a remote that
// publicRemotes does not name has no text here. A deletion sends nothing. A bare push after a branch change has no known
// remote. When the range cannot be read, the push is refused with the reason of unreadablePushDenial.
function pushTexts(argv, cwd, settings, afterChange, afterBranch, assigned) {
  const { index, repo } = gitInvocation(argv, cwd, assigned);
  if (repo === null) return [{ unreadable: true }];
  const words = argv.slice(index + 1);
  const sources = pushSources(words);
  if (sources !== null && sources.length === 0) return [];
  const { operands, repo: repoOption } = pushOperands(words);
  // The repository is the first operand; with none, the value of --repo names it, as git reads it.
  const named = operands[0] ?? repoOption;
  // A bare push after a branch change in the same command has no known target: the upstream it would name is the one of the
  // branch before that change, so the remote is not known whatever that upstream is. After a commit or a merge the branch and
  // its upstream stay, so the upstream decides as for any push.
  if (afterBranch && named === undefined) return [{ refused: BRANCH_BEFORE_PUSH_DENIAL }];
  // The remotes name the target and the refs to leave out. When git cannot list them, the push is unreadable.
  const table = configuredRemotes(repo);
  if (table === null) return [{ unreadable: true }];
  const target = named ?? defaultPushRemote(repo, table);
  if (target.includes(UNKNOWN_WORD)) return [{ unreadable: true }];
  // A name that no remote has is an address: it is read as the remote whose push URL it is, when there is one. A push goes to
  // every push URL of the remote; the remote's fetch URL is not the one that receives the push.
  const owner = table.find((entry) => entry.name === target) ?? table.find((entry) => entry.urls.includes(target));
  const addresses = owner?.urls ?? [target];
  if (!addresses.some((address) => remoteMatches(address, settings.publicRemotes))) return [];
  if (afterChange) return [{ refused: COMMIT_BEFORE_PUSH_DENIAL }];
  // A commit or a branch change before this push refuses it above when the remote is public, so a source named HEAD is read
  // here only when the branch has not moved since the hook started.
  if (sources === null) return [{ unreadable: true }];
  // A matching refspec sends the branches that the named remote has too, by its remote-tracking refs. An address that no remote names
  // has none, so every local branch is read.
  let matching = [];
  if (sources.includes(MATCHING_REFSPEC)) {
    matching = owner === undefined ? ['--branches'] : matchingBranches(repo, owner.name);
    if (matching === null) return [{ unreadable: true }];
  }
  const revisions = sources.flatMap((source) => (source === MATCHING_REFSPEC ? matching : [source]));
  if (revisions.length === 0) return [];
  // With an empty publicRemotes, the refs of the remote the push names are left out. With publicRemotes, the refs of a remote are
  // left out only when it is public in full: its fetch URL and all its push URLs match. The named remote is no exception then:
  // its tracking refs follow its fetch URL, so a private fetch URL puts its commits there.
  const left = new Set();
  if (settings.publicRemotes.length === 0) {
    if (owner !== undefined) left.add(owner.name);
  } else {
    for (const entry of table) {
      const urls = [...entry.fetch, ...entry.urls];
      if (entry.fetch.length > 0 && urls.every((url) => remoteMatches(url, settings.publicRemotes))) left.add(entry.name);
    }
  }
  const range = [...revisions, '--not', ...[...left].map((name) => `--remotes=${name}`), '--'];
  const diff = pushedDiff(repo, range);
  const messages = git(repo, ['log', '--format=%B', ...range], PUSH_GIT_MAX_BUFFER);
  // A range that git cannot read is refused: a source that names no commit yet (a ref the command makes, a pattern) is not known.
  if (diff === null || messages === null) return [{ refused: unreadablePushDenial(repo, owner?.name ?? null, revisions) }];
  const texts = [];
  for (const [file, lines] of addedLinesByFile(diff)) texts.push({ where: `pushed diff of ${file}`, lines });
  texts.push({ where: 'pushed commit message', lines: numbered(messages) });
  return texts;
}

// The options of `git rebase` that take a value: the value is not an argument of the rebase.
const REBASE_VALUE_OPTIONS = new Set(['--onto', '-X', '--strategy-option', '-s', '--strategy', '-x', '--exec', '--empty', '--whitespace']);

// Whether a `git rebase` names a branch, which changes the branch HEAD names: `rebase <upstream> <branch>`, or `rebase --root
// <branch>`. `rebase <upstream>` alone only rebases the current branch.
function rebaseNamesBranch(argv, at) {
  let positional = 0;
  let root = false;
  for (let i = at + 1; i < argv.length; i += 1) {
    const word = argv[i];
    if (word === '--root') root = true;
    if (REBASE_VALUE_OPTIONS.has(word)) i += 1;
    else if (!word.startsWith('-')) positional += 1;
  }
  return positional >= (root ? 1 : 2);
}

// The here-documents of a shell text that are not inside a word: a here-document inside a word feeds that substitution.
function heredocsOf(command) {
  const parsed = tokenizeBash(command);
  return parsed.heredocs.filter((heredoc) => !parsed.tokens.some((token) => token.type === 'word' && token.start < heredoc.redirStart && heredoc.redirStart < token.end));
}

// The text that a shell runs with its -c option: the word after that option. Null when the command has no -c.
function shellText(argv) {
  const option = argv.findIndex((word, k) => k > 0 && SHELL_TEXT_OPTION.test(word));
  return option < 0 ? null : (argv[option + 1] ?? null);
}

// The options of xargs from `from` on: the index of the first word after them (the command xargs runs), and the replace
// strings they set (`-I<str>`, `-I <str>`, `-i[<str>]`, `--replace[=<str>]`; `{}` when none is given). A replace string is
// where xargs puts its input into the command text.
function xargsOptionsScan(words, from) {
  const replace = [];
  let i = from;
  while (i < words.length && words[i].startsWith('-') && words[i] !== '-') {
    const word = words[i];
    if (word.startsWith('--')) {
      const equals = word.indexOf('=');
      const name = equals < 0 ? word : word.slice(0, equals);
      if (name === '--replace') replace.push(equals < 0 ? '{}' : word.slice(equals + 1) || '{}');
      else if (equals < 0 && XARGS_LONG_VALUE.has(name)) i += 1;
      i += 1;
      continue;
    }
    let step = 1;
    for (let k = 1; k < word.length; k += 1) {
      const letter = word[k];
      if (letter === 'i') {
        replace.push(word.slice(k + 1) || '{}');
        break;
      }
      if (XARGS_SHORT_VALUE.has(letter)) {
        const rest = word.slice(k + 1);
        if (letter === 'I' && rest !== '') replace.push(rest);
        else if (letter === 'I') {
          replace.push(words[i + 1] ?? '');
          step = 2;
        } else if (rest === '') step = 2;
        break;
      }
    }
    i += step;
  }
  return { at: i, replace: replace.filter((string) => string !== '') };
}

// The replace strings of the xargs that runs argv, when the words before argv hold one (see xargsOptionsScan). Null when no
// xargs runs argv.
function xargsOf(words, argv) {
  const prefix = words.slice(0, words.length - argv.length);
  const at = prefix.findIndex((word) => commandName(word) === 'xargs');
  return at < 0 ? null : xargsOptionsScan(prefix, at + 1).replace;
}

// Whether a command is a shell with a -c option: the word after that option is the text the shell runs.
function hasShellText(argv) {
  return argv.some((word, k) => k > 0 && SHELL_TEXT_OPTION.test(word));
}

// The words of a command that choose what it does: the group and verb of gh, the subcommand of git (after its options), or
// every word of eval. A replace string there is the action that xargs fills in from its input.
function actionWords(argv, dir) {
  switch (commandName(argv[0])) {
    case 'gh': {
      // The group and the verb. The path of gh api is an argument, not an action.
      const { group, action } = ghWords(argv);
      return group === 'api' ? [group] : [group, action].filter((word) => word !== undefined);
    }
    case 'git': {
      // The subcommand only: the directory of `git -C <dir>` is an argument.
      const { subcommand, index } = gitInvocation(argv, dir);
      return subcommand === null ? [] : [argv[index]];
    }
    case 'eval':
      return argv;
    default:
      return [];
  }
}

// Whether a replace string sits in the action of a command that xargs runs (see actionWords).
function replaceInAction(argv, replace, dir) {
  return actionWords(argv, dir).some((word) => replace.some((string) => word.includes(string)));
}

// Whether xargs, with no replace string, appends its input as the action of the command: a git without a subcommand, a gh
// without a group and a verb, or an eval without text.
function inputIsAction(argv, dir) {
  switch (commandName(argv[0])) {
    case 'gh': {
      // Input that xargs appends fills the group, then the verb. It is a gh write when the verb is still missing after a group
      // that takes one (`gh issue` with input `create`), or when the group is unknown or missing.
      const { group, action } = ghWords(argv);
      if (group === undefined || group.includes(UNKNOWN_WORD)) return true;
      if (!GH_GROUPS.has(group)) return false;
      return action === undefined || action.includes(UNKNOWN_WORD);
    }
    case 'git':
      return gitInvocation(argv, dir).subcommand === null;
    case 'eval':
      return argv.length === 1;
    default:
      return false;
  }
}

// Whether a shell text that xargs runs with a replace string is refused: it sends a gh write or a git push, or a text that is
// refused; or a command word or action word of it holds a replace string, which xargs sets to the input; or a shell text it
// runs does one of these.
function replaceUnsafe(text, replace, dir, depth) {
  if (depth >= MAX_SHELL_DEPTH) return true;
  if (shellSends(text, dir, false, heredocsOf(text), { changed: false, branched: false }, depth + 1).length > 0) return true;
  return simpleCommands(text).some(({ words }) => {
    const argv = unwrapped(words);
    if (argv.length === 0) return false;
    if (replace.some((string) => argv[0].includes(string)) || replaceInAction(argv, replace, dir)) return true;
    const inner = SHELLS.has(commandName(argv[0])) ? shellText(argv) : null;
    return inner !== null && replaceUnsafe(inner, replace, dir, depth + 1);
  });
}

// The simple commands of a shell line that send text out, each with the directory it runs in (null when that is not
// known) and whether a commit or a branch change comes before it on the line.
function shellSends(command, cwd, powershell, heredocs, state = { changed: false, branched: false }, depth = 0, commands = simpleCommands(command)) {
  const sends = [];
  let dir = cwd;
  const directories = [];
  // The files the line writes, read from the whole text: a here-document body may stand after the command that reads the file.
  state.contentWritten ??= new Set();
  if (!powershell) {
    for (const target of absoluteClaimTargets({ tool_input: { command } }, cwd)) {
      if (!REMOVAL_TARGET.test(target.what)) state.contentWritten.add(realOrResolved(target.path));
    }
  }
  const redirections = powershell ? [] : outputRedirections(command);
  // The names that the commands before this one may write. They are collected once, as the line is read: the names of a command are
  // added when the next command starts, and a redirection when the command after it starts.
  const written = [...(state.written ?? [])];
  let redirected = 0;
  for (let index = 0; index < commands.length; index += 1) {
    // The flat PowerShell read keeps no names: a file that the line writes is read as it will be only by the read in command order.
    if (!state.flat) {
      while (redirected < redirections.length && redirections[redirected].at < commands[index].start) written.push(redirections[redirected++].target);
      if (index > 0) written.push(...namesWrittenBy(commands[index - 1]));
    }
    const { words } = commands[index];
    const argv = unwrapped(words);
    // A repository variable that an earlier command of the line sets is exported to this one (`export GIT_DIR=<dir>`), so the
    // repository of a push after it is not known. The variables this command sets before its name are read by assignedRepository.
    const exported = state.exported;
    if (setsRepositoryVariable(words, argv, powershell)) state.exported = true;
    if (argv.length === 0) continue;
    const name = commandName(argv[0]);
    const commandDir = wrapperDirectory(words, argv, dir);
    const assigned = assignedRepository(words, argv, exported);
    // A command word that a shell expansion sets is unknown when the expansion is the name (`$CMD`). With an expansion in its
    // directory (`$DIR/gh`), the name is the basename, read as it is.
    const unknown = name.includes(UNKNOWN_WORD);
    // Under xargs the input fills the replace strings, or else is appended to the command: a gh write, a git push, an unknown
    // command word, or an action that the input fills is not read.
    const xargs = xargsOf(words, argv);
    if (xargs !== null && (unknown || sendsText(argv, commandDir) || (xargs.length > 0 ? replaceInAction(argv, xargs, commandDir) : inputIsAction(argv, commandDir)))) {
      sends.push({ unreadable: true, dir: commandDir });
      continue;
    }
    // A shell that xargs runs with -c: with no text, the input becomes the command. With a replace string, the input goes into
    // the text, which is refused when it sends or holds the string in a command word. Any other shell text is read below.
    const text = SHELLS.has(name) ? shellText(argv) : null;
    if (xargs !== null && SHELLS.has(name) && hasShellText(argv) && (text === null || (xargs.length > 0 && replaceUnsafe(text, xargs, commandDir, depth)))) {
      sends.push({ unreadable: true, dir: commandDir });
      continue;
    }
    // A command word that a shell expansion sets is not known inside a shell text, where it may be a gh write or a push.
    if (unknown && depth > 0) {
      sends.push({ unreadable: true, dir: commandDir });
      continue;
    }
    const change = directoryCommand(name, powershell);
    if (change === 'cd') {
      dir = cdTarget(argv, dir);
      continue;
    }
    if (change === 'pushd') {
      directories.push(dir);
      dir = pushdTarget(argv, dir, powershell);
      continue;
    }
    if (change === 'popd') {
      dir = directories.length === 0 || /^(?:[+-]\d|-n$)/.test(argv[1] ?? '') ? null : directories.pop();
      continue;
    }
    if (sendsText(argv, commandDir)) {
      sends.push({ argv, dir: commandDir, assigned, afterChange: state.changed, afterBranch: state.branched, stdin: stdinHeredocs(commands, index, heredocs, command), written: [...written], contentWritten: state.contentWritten });
    }
    if (name === 'git' && commitReadsWritten(argv, written)) sends.push({ unreadable: true, dir: commandDir });
    if (name === 'git') {
      const { subcommand, index: at } = gitInvocation(argv, commandDir, assigned);
      if (COMMIT_MAKERS.has(subcommand) || makesRef(subcommand, argv, at)) state.changed = true;
      if (BRANCH_MAKERS.has(subcommand) || (subcommand === 'rebase' && rebaseNamesBranch(argv, at)) || (subcommand === 'branch' && setsUpstream(argv, at))) {
        state.branched = true;
      }
    }
    // A shell whose -c text is a command line: it is read in the directory and after the changes before it. A commit or a
    // branch change it makes counts for the commands after it; a directory it changes does not.
    if (text !== null) {
      if (depth >= MAX_SHELL_DEPTH) {
        sends.push({ unreadable: true, dir: commandDir });
      } else {
        // The variables this command sets before its name (`GIT_DIR=<dir> bash -c '...'`) reach that text, where the repository is not
        // known. Only what the text itself sets reaches the commands after it.
        const inherits = Object.keys(assigned).length > 0;
        const inner = { ...state, flat: false, exported: state.exported || inherits, written };
        sends.push(...shellSends(text, commandDir, false, heredocsOf(text), inner, depth + 1));
        state.changed = inner.changed;
        state.branched = inner.branched;
        if (!inherits) state.exported = inner.exported;
      }
    }
  }
  return sends;
}

function denialFor(hit) {
  return `[PUBLIC BOUNDARY] ${hit.where} holds ${hit.category} at line ${hit.line}. Remove it before the write, or publish it from a remote that publicRemotes does not name.`;
}

const UNREADABLE_DENIAL =
  '[PUBLIC BOUNDARY] the text, the commit range, the directory, the shell text or a file of this write cannot be read (a file over 256 KiB counts as unreadable), so the write is refused. Pass the literal text, write the file in an earlier command, or give a plain path.';

const COMMIT_BEFORE_PUSH_DENIAL =
  '[PUBLIC BOUNDARY] a commit or a branch change comes before this push in the same command, so the commits it sends are not known yet. Run the push in its own command.';

const BRANCH_BEFORE_PUSH_DENIAL =
  '[PUBLIC BOUNDARY] a branch change comes before this bare push in the same command, so the upstream it would name is not known yet. Run the push in its own command, and name the remote.';

const SOURCE_DENIAL =
  '[PUBLIC BOUNDARY] a source of this push names no commit (a tag or branch that does not exist yet, or a pattern), so the commits it sends are not known. Name an existing commit or ref, or create the ref in an earlier command.';

const UNFETCHED_REMOTE_DENIAL =
  '[PUBLIC BOUNDARY] the commits of this push cannot be read in time, and the remote has no fetched refs to leave out. Run git fetch <remote>, then push to <remote> by its name.';

const UNNAMED_ADDRESS_DENIAL =
  '[PUBLIC BOUNDARY] the commits of this push cannot be read in time, and its address is no remote name. Add the address as a remote (git remote add <remote> <address>), run git fetch <remote>, then push to <remote> by its name.';

// The commands of a PowerShell line in the shape that shellSends reads.
function powerShellLines(lines) {
  return lines.map((words) => ({ words, start: 0, end: 0, targets: words.targets ?? [] }));
}

// The parts of a tool call that send text outside the machine, or null when it sends none: a GitHub MCP write, or the gh
// writes and git pushes of a shell command. A read (git status) is no send, so no setting or rule refuses it.
function boundaryCall(toolName, toolInput, cwd, commands) {
  const powershell = toolName === 'PowerShell';
  const isMcpWrite = (OMC_GITHUB_PUBLISH.test(toolName) && toolInput?.action !== 'inspect_pr') || (MCP_GITHUB_TOOL.test(toolName) && !MCP_GITHUB_READ.test(MCP_GITHUB_TOOL.exec(toolName)[1]));
  if (isMcpWrite) return { isMcpWrite, sends: [], powershell };
  if (toolName !== 'Bash' && !powershell) return null;
  const texts = commands ?? [typeof toolInput?.command === 'string' ? toolInput.command : ''];
  const state = { changed: false, branched: false };
  // A here-document inside a word (`--title "$(cat <<'T' ...)"`) feeds that substitution, not a command of the line.
  const sends = texts.flatMap((command) => {
    const heredocs = powershell ? [] : heredocsOf(command);
    // A PowerShell line is read twice: flat, as a dev line is read, with no names written by its commands, and in command order, where a
    // file that a command writes is read as it will be. A send that either reading finds is refused.
    return powershell
      ? [
          ...shellSends(command, cwd, true, heredocs, { changed: false, branched: false, flat: true }, 0, powerShellLines(powerShellCommandsFlat(command))),
          ...shellSends(command, cwd, true, heredocs, { changed: false, branched: false }, 0, powerShellLines(powerShellCommands(command))),
        ]
      : shellSends(command, cwd, false, heredocs, state);
  });
  return sends.length === 0 ? null : { isMcpWrite, sends, powershell };
}

/**
 * The denial reason for a tool call that would send text outside the machine, or null when it may go.
 *
 * A shell call reads `toolInput.command`; `commands` (the bash commands of a sandbox_batch, in order) takes its place. Each command is
 * read from `cwd` on its own: a commit or a branch change made by an earlier one counts for the later ones, a `cd` does not.
 *
 * @param {{ toolName: string, toolInput: Record<string, unknown>, commands?: string[], cwd: string, configPath: string, env?: NodeJS.ProcessEnv }} call
 * @returns {string | null}
 */
export function publicBoundaryDenial({ toolName, toolInput, commands, cwd, configPath, env = process.env }) {
  // The commands that send text are found before the settings are read: a read (git status) is never refused by them.
  const call = boundaryCall(toolName, toolInput, cwd, commands);
  if (call === null) return null;
  const { isMcpWrite, sends, powershell } = call;
  let settings;
  try {
    settings = loadPublicBoundaryRules({ configPath, cwd, env });
  } catch (error) {
    return `[PUBLIC BOUNDARY] the configuration cannot be read (${error.message}); nothing is sent until the rules load.`;
  }
  if (isMcpWrite) {
    for (const text of stringValues(toolInput)) {
      for (const hit of scanLines(numbered(text), settings)) return denialFor({ ...hit, where: 'tool input' });
    }
    return null;
  }
  for (const send of sends) {
    if (send.unreadable || send.dir === null) return UNREADABLE_DENIAL;
    const { argv, dir, afterChange, afterBranch, stdin, assigned, written, contentWritten } = send;
    const entries = isGhWrite(argv) ? ghEntries(argv, dir, stdin, powershell, written, contentWritten) : pushTexts(argv, dir, settings, afterChange, afterBranch, assigned);
    for (const entry of entries) {
      if (entry.refused) return entry.refused;
      if (entry.unreadable) return UNREADABLE_DENIAL;
      for (const hit of scanLines(entry.lines, settings)) return denialFor({ ...hit, where: entry.where });
    }
  }
  return null;
}

// The fingerprint of the rules a session starts with: the external rules file, the publicBoundary section of the
// configuration file and the owner of the rules. A file that cannot be read has the fingerprint null.
function fileSha256(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

function sectionSha256(configPath) {
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    return createHash('sha256').update(JSON.stringify(parsed?.publicBoundary ?? null)).digest('hex');
  } catch {
    return null;
  }
}

export function rulesFingerprint({ configPath, env = process.env }) {
  const external = externalRulesPath(env);
  return {
    external: external === null ? null : { path: external, sha256: fileSha256(external) },
    section: existsSync(configPath) ? sectionSha256(configPath) : null,
    owner: fileSha256(PUBLIC_SAFE_TEXT_PATH),
  };
}

// The primary checkout of the repository of a directory. Every linked worktree of one repository maps to the same one, so a session
// that runs in a worktree reads the snapshot its SessionStart wrote; resolveOmcStateRoot alone gives each worktree its own root.
// Outside git, or for a submodule, it is the directory itself.
function primaryCheckout(directory) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: BOUNDED_GIT_TIMEOUT_MS,
    }).trim();
    if (basename(commonDir) === '.git') return dirname(commonDir);
  } catch {}
  return directory;
}

/** The snapshot file of the session, or null when there is no session id. */
export async function publicBoundarySnapshotPath(directory, sessionId) {
  if (!sessionId) return null;
  const paths = await resolveSessionStatePathsForHook(directory, PUBLIC_BOUNDARY_RULES_STATE, sessionId, {
    fileName: PUBLIC_BOUNDARY_RULES_FILE,
    omcRoot: await resolveOmcStateRoot(primaryCheckout(directory)),
  });
  return paths.sessionScopedPath ?? null;
}

function writeSnapshot(path, fingerprint) {
  atomicWriteFileSync(path, JSON.stringify({ fingerprint }, null, 2));
}

function readSnapshot(path) {
  if (path === null) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed?.fingerprint && typeof parsed.fingerprint === 'object' ? parsed.fingerprint : null;
  } catch {
    return null;
  }
}

/**
 * SessionStart with the lock on: takes the rules of the session into its snapshot. Does nothing while the lock is off.
 *
 * keepExisting (a compact or resume start) keeps a snapshot the session already has; a startup or clear takes the rules as they are.
 *
 * @param {{ directory: string, sessionId: string | undefined, configPath: string, env?: NodeJS.ProcessEnv, keepExisting?: boolean }} call
 */
export async function snapshotPublicBoundaryRules({ directory, sessionId, configPath, env = process.env, keepExisting = false }) {
  if (!lockOn(env)) return;
  const path = await publicBoundarySnapshotPath(directory, sessionId);
  if (path === null) return;
  if (keepExisting && existsSync(path)) return;
  writeSnapshot(path, rulesFingerprint({ configPath, env }));
}

/**
 * `omc public-check --accept-rules`: takes the current rules into the snapshot of every session of the project, so the
 * sessions go on after a deliberate change. A snapshot whose external rules file is not the one the environment names is
 * refused: the call throws and writes nothing, since the session would then be checked against rules it never had.
 * Returns the number of snapshots written.
 */
export async function acceptPublicBoundaryRules({ directory, configPath, env = process.env }) {
  const sessionsDir = join(await resolveOmcStateRoot(primaryCheckout(directory)), 'state', 'sessions');
  if (!existsSync(sessionsDir)) return 0;
  const fingerprint = rulesFingerprint({ configPath, env });
  const paths = [];
  for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
    const path = join(sessionsDir, entry.name, PUBLIC_BOUNDARY_RULES_FILE);
    if (!entry.isDirectory() || !existsSync(path)) continue;
    const snapshot = readSnapshot(path);
    const sessionRules = snapshot?.external?.path ?? null;
    const environmentRules = fingerprint.external?.path ?? null;
    if (snapshot !== null && sessionRules !== environmentRules) {
      throw new Error(
        `session ${entry.name} has the external rules file ${sessionRules ?? 'none'}, the environment gives ${environmentRules ?? 'none'}; ` +
          'set OMC_PUBLIC_BOUNDARY_LOCK and OMC_PUBLIC_BOUNDARY_CONFIG as the session has them',
      );
    }
    paths.push(path);
  }
  for (const path of paths) writeSnapshot(path, fingerprint);
  return paths.length;
}

function rulesChangedDenial(detail) {
  return `[PUBLIC BOUNDARY] rules-changed: ${detail}. Start a new session, or run \`omc public-check --accept-rules\` in a terminal to take the current rules.`;
}

// The rules files by path: the configuration file, the external rules file and the owner of the rules.
function rulesPaths(configPath, env) {
  return [configPath, externalRulesPath(env), PUBLIC_SAFE_TEXT_PATH].filter((path) => path !== null);
}

// True when the call would change a rules file: one of rulesPaths, or a session snapshot (a file of the snapshot name, in any session).
function writesRulesFile(toolName, data, cwd, configPath, env) {
  if (!WRITE_TOOLS.has(toolName) && toolName !== 'Bash') return false;
  const rulesFiles = rulesPaths(configPath, env);
  const targets = absoluteWriteTargets(toolName, data, cwd);
  return targets.some(
    ({ path }) => basename(path) === PUBLIC_BOUNDARY_RULES_FILE || rulesFiles.some((file) => realOrResolved(path) === realOrResolved(file)),
  );
}

// True when a shell command names a rules file or a snapshot: by full path, by the owner's project-relative path, or by the
// snapshot or configuration file name. The scanner of the write targets does not read every interpreter or variable, so a
// command that names the file is refused whatever it does with it.
// This is a substring match and best effort only: a name built by a glob, a concatenation or a variable, or a session directory copied
// whole, is not matched.
function namesRulesFile(command, configPath, env) {
  const names = [
    ...rulesPaths(configPath, env),
    PUBLIC_BOUNDARY_RULES_FILE,
    basename(configPath),
    PUBLIC_SAFE_TEXT_NAME,
    PUBLIC_SAFE_TEXT_NAME.replaceAll('/', '\\'),
  ].filter((name) => name !== '');
  return names.some((name) => command.includes(name));
}

/**
 * The denial reason of the rules lock (OMC_PUBLIC_BOUNDARY_LOCK=1), or null when the call may go on to publicBoundaryDenial.
 * A call may not change a rules file. A call that sends text must run under the rules of its session: a missing snapshot or a
 * snapshot that differs from the rules now is refused.
 *
 * @param {{ toolName: string, toolInput: Record<string, unknown>, data: Record<string, unknown>, cwd: string, configPath: string, env?: NodeJS.ProcessEnv, snapshotPath: string | null }} call
 * @returns {string | null}
 */
export function publicBoundaryLockDenial({ toolName, toolInput, data, cwd, configPath, env = process.env, snapshotPath }) {
  if (writesRulesFile(toolName, data, cwd, configPath, env)) {
    return '[PUBLIC BOUNDARY] rules-locked: the public boundary rules change only outside the session, so this write is refused. Reading them with the Read tool stays allowed.';
  }
  const command = (toolName === 'Bash' || toolName === 'PowerShell') && typeof toolInput?.command === 'string' ? toolInput.command : null;
  if (command !== null && /accept-rules/.test(command)) {
    return '[PUBLIC BOUNDARY] rules-locked: the rules are accepted from a terminal only, so a session may not run --accept-rules.';
  }
  if (command !== null && namesRulesFile(command, configPath, env)) {
    return '[PUBLIC BOUNDARY] rules-locked: this command names a rules file or a session snapshot, so it is refused. Read the rules with the Read tool.';
  }
  if (boundaryCall(toolName, toolInput, cwd) === null) return null;
  const snapshot = readSnapshot(snapshotPath);
  if (snapshot === null) return rulesChangedDenial('there is no rules snapshot for this session');
  if (JSON.stringify(snapshot) !== JSON.stringify(rulesFingerprint({ configPath, env }))) {
    return rulesChangedDenial('the rules changed after SessionStart');
  }
  return null;
}
