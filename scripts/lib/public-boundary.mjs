/**
 * Public boundary: the settings, the line scan and the hook decision shared by `omc public-check` and the
 * PreToolUse guard (OMC_PUBLIC_BOUNDARY=1). The rules come from ./public-safe-text.mjs.
 *
 * A write that leaves the machine is checked when it carries text: a `gh` issue, pull request, release or gist write
 * (the text of its flags and body files, and the standard input given by a here-document of the same command), a
 * `git push` (the added lines of each commit that the remote does not have yet, and their messages, for a remote that
 * publicRemotes names), and a GitHub MCP write (every string of its input). The shell forms read are the plain command,
 * one with leading environment assignments, wrappers (env, sudo, command, time), reserved words, `timeout`, a `cd`
 * before the command, a path to gh or git, and the PowerShell tool. Not read: `bash -c`, `xargs` and subshells, a push
 * with no upstream (a first push), and a refspec that names another branch than the one checked (HEAD is the checked
 * commit). A text that cannot be read (a shell expansion, a file that does not exist) refuses the write.
 * The denial reason names the category and the line, never the matched text.
 */

import { execFileSync } from 'child_process';
import { Buffer } from 'buffer';
import { closeSync, existsSync, readFileSync, readSync } from 'fs';
import { homedir } from 'os';
import { basename, join, resolve } from 'path';
import { BOUNDED_GIT_TIMEOUT_MS } from './bounded-git-timeout.mjs';
import { openRegularFile } from './regular-file.mjs';
import { classifyPrivateText, compileExpressions, PUBLIC_BOUNDARY_CATEGORIES } from './public-safe-text.mjs';
import { RESERVED_BEFORE_COMMAND, tokenizeBash, tokenizePowerShell, wordValue } from './shell-parse.mjs';

// Bytes read from a body file or a gist file: the rest of a longer file is not read.
export const PUBLIC_BOUNDARY_READ_BYTES = 256 * 1024;
// The largest output read from git for a push. A larger range is refused, not skipped.
const PUSH_GIT_MAX_BUFFER = 64 * 1024 * 1024;

const GH_GROUPS = new Set(['issue', 'pr', 'release', 'gist']);
const GH_ACTIONS = new Set(['create', 'edit', 'comment', 'review', 'close', 'merge', 'reopen']);
// The value flags of `gh`, by what the value is: text that is sent as it is, or a file whose text is sent. A flag not
// listed for its command is a switch, so the argument after it is not its value. `--comment` and `-c` carry text only in
// close and reopen (in `pr review` they are switches); `-d` carries text only in gist (elsewhere it is --draft or
// --delete-branch).
const GH_TEXT_FLAGS = new Set(['--body', '-b', '--title', '-t', '--notes', '-n']);
const GH_FILE_FLAGS = new Set(['--body-file', '-F', '--notes-file']);
const GH_CLOSE_TEXT_FLAGS = new Set(['--comment', '-c']);
const GH_GIST_TEXT_FLAGS = new Set(['--desc', '-d']);
// The flag of `gh gist` whose value is a file name, not a file to read.
const GH_GIST_NAME_FLAGS = new Set(['--filename', '-f']);
// Wrappers that run the command after them, and the options of a wrapper that take a value.
const WRAPPERS = new Set(['env', 'command', 'exec', 'nohup', 'nice', 'time', 'sudo']);
const WRAPPER_VALUE_OPTIONS = new Set(['-u', '-C', '-n', '-g']);
// `timeout [option] duration command`: the options that take a value; the duration follows the options.
const TIMEOUT_VALUE_OPTIONS = new Set(['-s', '-k', '--signal', '--kill-after']);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
// Marks a word that a shell expansion may change (a parameter, a command substitution, an arithmetic expansion, a
// backquote, a PowerShell variable). Its text is not known, so a text or file argument with it refuses the write.
const UNKNOWN_WORD = '\u0000';
const EXPANSION_PARTS = new Set(['param', 'cmdsub', 'procsub', 'arith', 'backtick', 'group']);
// Git subcommands that make or move commits: a push after one of them in the same command sends commits that the hook
// cannot know yet.
const COMMIT_MAKERS = new Set(['commit', 'merge', 'rebase', 'cherry-pick', 'am', 'reset', 'checkout', 'switch', 'pull', 'revert']);
// GitHub MCP tools whose name starts with one of these verbs only read; every other GitHub MCP tool is checked.
const MCP_GITHUB_TOOL = /^mcp__.*github.*__(.+)$/i;
const MCP_GITHUB_READ = /^(?:get|list|search|read|view|fetch|download)(?:_|$)/i;

function listOf(section, key) {
  const value = section[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`publicBoundary.${key} must be a list of strings`);
  }
  return value;
}

/**
 * The `publicBoundary` section of the configuration file. A missing file or section gives the defaults; an unreadable
 * or invalid one throws (the message names the file, not its path).
 *
 * @param {string} configPath
 * @returns {{ orgMarkers: string[], allowPrivateDocUrls: string[], publicRemotes: string[] }}
 */
export function readPublicBoundarySettings(configPath) {
  const settings = { orgMarkers: [], allowPrivateDocUrls: [], publicRemotes: [] };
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
  return { orgMarkers, allowPrivateDocUrls, publicRemotes: listOf(section, 'publicRemotes') };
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
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      file = null;
    } else if (!inHunk && line.startsWith('+++ ')) {
      const target = line.slice(4);
      file = target === '/dev/null' ? null : target.replace(/^b\//, '');
      if (file !== null && !files.has(file)) files.set(file, []);
    } else if (line.startsWith('@@ ')) {
      inHunk = true;
      hunk += 1;
      const match = /\+(\d+)(?:,\d+)? @@/.exec(line);
      newLine = match ? Number(match[1]) : 0;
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

// The first 256 KiB of a regular file, or null when it cannot be read (the write then gets no verdict from it).
function readBoundedFile(path) {
  let fd;
  try {
    fd = openRegularFile(path);
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.alloc(PUBLIC_BOUNDARY_READ_BYTES);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString('utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

// One git call with the bounded timeout; null when git fails or runs past the limit.
function git(cwd, args, maxBuffer) {
  try {
    return execFileSync('git', ['-c', 'core.quotePath=off', ...args], {
      cwd,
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

// Whether a word holds a part that a shell expansion may change.
function hasExpansion(parts) {
  return parts.some((part) => EXPANSION_PARTS.has(part.kind) || (part.kind === 'double' && hasExpansion(part.parts)));
}

// The words of each simple command of a shell line (operators separate the commands). A word that a shell expansion may
// change starts with UNKNOWN_WORD.
function simpleCommands(command) {
  const commands = [];
  let words = [];
  for (const token of tokenizeBash(command).tokens) {
    if (token.type === 'word') {
      const value = wordValue(token, command);
      words.push(hasExpansion(token.parts) ? UNKNOWN_WORD + value : value);
    } else if (words.length > 0) {
      commands.push(words);
      words = [];
    }
  }
  if (words.length > 0) commands.push(words);
  return commands;
}

// The words of each simple command of a PowerShell line: code split on white space and on `;`, `|` and `&`. A quoted
// part joins the word it touches and is read as its text; a part that PowerShell expands (a `$`, a here-string, an
// unclosed quote) makes its word UNKNOWN_WORD.
function powerShellCommands(command) {
  const commands = [];
  let words = [];
  let word = null;
  let expands = false;
  const add = (text, expandable) => {
    word = (word ?? '') + text;
    expands = expands || expandable;
  };
  const endWord = () => {
    if (word !== null) words.push(expands ? UNKNOWN_WORD + word : word);
    word = null;
    expands = false;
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
      add(segment.closed ? segment.text.slice(1, -1).replace(/`(.)/gs, '$1') : '', !segment.closed || segment.text.includes('$'));
    } else if (segment.kind !== 'code') {
      add('', true);
    } else {
      for (let k = 0; k < segment.text.length; k += 1) {
        const char = segment.text[k];
        if (/\s/.test(char)) endWord();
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
  return basename(word.replace(/\\/g, '/')).replace(/\.exe$/i, '');
}

// The words of a simple command without what stands in front of the command name: environment assignments, reserved
// words, wrappers, and the options and duration of `timeout`.
function unwrapped(words) {
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    const name = commandName(word);
    if (ENV_ASSIGNMENT.test(word.replace(UNKNOWN_WORD, ''))) {
      i += 1;
    } else if (RESERVED_BEFORE_COMMAND.has(word)) {
      i += 1;
    } else if (WRAPPERS.has(name)) {
      i += 1;
      while (i < words.length && words[i].startsWith('-')) i += WRAPPER_VALUE_OPTIONS.has(words[i]) ? 2 : 1;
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

// The git subcommand of an argument vector (after `-C <dir>`, `-c <key=value>` and similar), with its index and the
// directory git runs in (null when that is not known).
function gitInvocation(argv, cwd) {
  let dir = cwd;
  for (let i = 1; i < argv.length; i += 1) {
    const word = argv[i];
    if (GIT_VALUE_OPTIONS.has(word)) {
      if (word === '-C') dir = directoryOf(dir, argv[i + 1] ?? '.');
      i += 1;
    } else if (!word.startsWith('-')) {
      return { subcommand: word, index: i, dir };
    }
  }
  return { subcommand: null, index: -1, dir };
}

function isGhWrite(argv) {
  return commandName(argv[0]) === 'gh' && GH_GROUPS.has(argv[1]) && GH_ACTIONS.has(argv[2]);
}

// A simple command that sends text out: a gh write, or a git push.
function sendsText(argv, cwd) {
  if (argv.length === 0) return false;
  if (isGhWrite(argv)) return true;
  return commandName(argv[0]) === 'git' && gitInvocation(argv, cwd).subcommand === 'push';
}

// The value flags of one `gh` command: a Map from each flag to its kind ('text', 'file' or 'name').
function ghValueFlags(group, action) {
  const kinds = new Map();
  for (const flag of GH_TEXT_FLAGS) kinds.set(flag, 'text');
  for (const flag of GH_FILE_FLAGS) kinds.set(flag, 'file');
  if (action === 'close' || action === 'reopen') for (const flag of GH_CLOSE_TEXT_FLAGS) kinds.set(flag, 'text');
  if (group === 'gist') {
    for (const flag of GH_GIST_TEXT_FLAGS) kinds.set(flag, 'text');
    for (const flag of GH_GIST_NAME_FLAGS) kinds.set(flag, 'name');
  }
  return kinds;
}

// The value flag that an argument names, with its value and the number of arguments after it that the value uses:
// `--flag=value`, `--flag value`, `-Xvalue`, `-X value`, or a short cluster such as `-dF file`, where the first letter
// that takes a value takes the rest of the cluster or the next argument. Null when the argument is no value flag here.
function valueFlag(arg, next, kinds) {
  if (arg.startsWith('--')) {
    const equals = arg.indexOf('=');
    const kind = kinds.get(equals > 0 ? arg.slice(0, equals) : arg);
    if (kind === undefined) return null;
    return equals > 0 ? { kind, value: arg.slice(equals + 1), used: 0 } : { kind, value: next, used: 1 };
  }
  if (!arg.startsWith('-')) return null;
  for (let k = 1; k < arg.length; k += 1) {
    const kind = kinds.get(`-${arg[k]}`);
    if (kind === undefined) continue;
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

// The entry of a file argument: `-` is the standard input; a file that cannot be read is unreadable.
function fileEntry(where, path, cwd, powershell) {
  if (path === '-') return { where, stdin: true };
  // PowerShell takes a backslash as a separator in a path; the POSIX reading of it is a different file.
  const name = powershell ? path.replace(/\\/g, '/') : path;
  if (name.includes(UNKNOWN_WORD)) return { where, unreadable: true };
  const text = readBoundedFile(resolve(cwd, expandHome(name)));
  return text === null ? { where, unreadable: true } : { where, text };
}

// Text a `gh` write sends: the text of its value flags, the body files, and the gist files. The standard input (`-`) is
// an entry of its own: the caller reads it from the here-documents of the command.
function ghWriteTexts(argv, cwd, powershell) {
  const [, group, action, ...rest] = argv;
  const kinds = ghValueFlags(group, action);
  const texts = [];
  for (let i = 0; i < rest.length; i += 1) {
    const found = valueFlag(rest[i], rest[i + 1], kinds);
    if (found !== null) {
      i += found.used;
      if (found.value === undefined) continue;
      if (found.kind === 'text') texts.push(textEntry('gh argument', found.value));
      else if (found.kind === 'file') texts.push(fileEntry('gh body file', found.value, cwd, powershell));
    } else if (group === 'gist' && (rest[i] === '-' || !rest[i].startsWith('-'))) {
      texts.push(fileEntry('gist file', rest[i], cwd, powershell));
    }
  }
  return texts;
}

// The bodies of the here-documents of a command: the text that the standard input of a gh write reads. Null for a body
// that does not end, or an unquoted one that a shell expansion may change.
function heredocTexts(command) {
  return tokenizeBash(command).heredocs.map((heredoc) =>
    !heredoc.terminated || heredoc.unread || (!heredoc.quoted && /[$`]/.test(heredoc.body)) ? null : heredoc.body,
  );
}

// The entries to scan for a gh write: its texts, and for its standard input each here-document of the command. With no
// here-document, or one that cannot be read, the standard input is unreadable.
function ghEntries(argv, cwd, heredocs, powershell) {
  const entries = [];
  for (const entry of ghWriteTexts(argv, cwd, powershell)) {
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

// The remote a push targets: the remote named on the command line, else the remote of the upstream (`@{push}`).
function pushRemote(operands, dir) {
  const positional = operands.filter((word) => !word.startsWith('-'));
  if (positional.length > 0) return positional[0];
  const upstream = git(dir, ['rev-parse', '--abbrev-ref', '@{push}']);
  if (upstream === null || !upstream.includes('/')) return null;
  return upstream.trim().split('/')[0];
}

// A remote matches a pattern when the whole address matches it (`*` stands for any run of characters).
function remoteMatches(url, patterns) {
  if (patterns.length === 0) return true;
  return patterns.some((pattern) => {
    const source = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp(`^${source}$`).test(url);
  });
}

// The texts of a push: the added lines of each commit that the remote does not have, and the commit messages. The commits
// are `HEAD` without the remote-tracking refs of the remote the push names. A push to a remote that publicRemotes does
// not name, or a push without an upstream, has no text here. When the range cannot be read, the result is one
// `unreadable` entry, and the push is refused.
function pushTexts(argv, cwd, settings) {
  const { index, dir } = gitInvocation(argv, cwd);
  if (dir === null) return [{ unreadable: true }];
  const remote = pushRemote(argv.slice(index + 1), dir);
  if (remote === null) return [];
  if (remote.includes(UNKNOWN_WORD)) return [{ unreadable: true }];
  // A push goes to every push URL of the remote; the remote's fetch URL is not the one that receives the push.
  const pushUrls = git(dir, ['remote', 'get-url', '--push', '--all', remote]);
  const addresses = pushUrls === null ? [remote] : pushUrls.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  if (!addresses.some((address) => remoteMatches(address, settings.publicRemotes))) return [];
  if (git(dir, ['rev-parse', '--verify', '--quiet', '@{push}']) === null) return [];
  const range = ['HEAD', '--not', `--remotes=${remote}`];
  const diff = git(dir, ['log', '-p', '-m', '--unified=0', '--no-color', '--no-ext-diff', '--format=', ...range], PUSH_GIT_MAX_BUFFER);
  const messages = git(dir, ['log', '--format=%B', ...range], PUSH_GIT_MAX_BUFFER);
  if (diff === null || messages === null) return [{ unreadable: true }];
  const texts = [];
  for (const [file, lines] of addedLinesByFile(diff)) texts.push({ where: `pushed diff of ${file}`, lines });
  texts.push({ where: 'pushed commit message', lines: numbered(messages) });
  return texts;
}

// The simple commands of a shell line that send text out, each with the directory it runs in (null when that is not
// known) and whether a commit or a branch change comes before it on the line.
function shellSends(command, cwd, powershell) {
  const sends = [];
  let dir = cwd;
  let changed = false;
  for (const words of powershell ? powerShellCommands(command) : simpleCommands(command)) {
    const argv = unwrapped(words);
    if (argv.length === 0) continue;
    if (commandName(argv[0]) === 'cd') {
      dir = cdTarget(argv, dir);
      continue;
    }
    if (sendsText(argv, dir)) sends.push({ argv, dir, afterChange: changed });
    if (commandName(argv[0]) === 'git' && COMMIT_MAKERS.has(gitInvocation(argv, dir).subcommand)) changed = true;
  }
  return sends;
}

function denialFor(hit) {
  return `[PUBLIC BOUNDARY] ${hit.where} holds ${hit.category} at line ${hit.line}. Remove it before the write, or publish it from a remote that publicRemotes does not name.`;
}

const UNREADABLE_DENIAL =
  '[PUBLIC BOUNDARY] the text, the commit range or the directory of this write cannot be read, so the write is refused. Pass the literal text, write the file in an earlier command, or give a plain path.';

const COMMIT_BEFORE_PUSH_DENIAL =
  '[PUBLIC BOUNDARY] a commit or a branch change comes before this push in the same command, so the commits it sends are not known yet. Run the push in its own command.';

/**
 * The denial reason for a tool call that would send text outside the machine, or null when it may go.
 *
 * @param {{ toolName: string, toolInput: Record<string, unknown>, cwd: string, configPath: string }} call
 * @returns {string | null}
 */
export function publicBoundaryDenial({ toolName, toolInput, cwd, configPath }) {
  const isShell = toolName === 'Bash' || toolName === 'PowerShell';
  const powershell = toolName === 'PowerShell';
  const isMcpWrite = MCP_GITHUB_TOOL.test(toolName) && !MCP_GITHUB_READ.test(MCP_GITHUB_TOOL.exec(toolName)[1]);
  if (!isShell && !isMcpWrite) return null;
  // The commands that send text are found before the settings are read: a read (git status) is never refused by them.
  const command = isShell && typeof toolInput.command === 'string' ? toolInput.command : '';
  const sends = isMcpWrite ? [] : shellSends(command, cwd, powershell);
  if (!isMcpWrite && sends.length === 0) return null;
  let settings;
  try {
    settings = readPublicBoundarySettings(configPath);
  } catch (error) {
    return `[PUBLIC BOUNDARY] the configuration cannot be read (${error.message}); fix publicBoundary in the configuration file.`;
  }
  if (isMcpWrite) {
    for (const text of stringValues(toolInput)) {
      for (const hit of scanLines(numbered(text), settings)) return denialFor({ ...hit, where: 'tool input' });
    }
    return null;
  }
  const heredocs = powershell ? [] : heredocTexts(command);
  for (const { argv, dir, afterChange } of sends) {
    if (dir === null) return UNREADABLE_DENIAL;
    if (afterChange && commandName(argv[0]) === 'git') return COMMIT_BEFORE_PUSH_DENIAL;
    const entries = isGhWrite(argv) ? ghEntries(argv, dir, heredocs, powershell) : pushTexts(argv, dir, settings);
    for (const entry of entries) {
      if (entry.unreadable) return UNREADABLE_DENIAL;
      for (const hit of scanLines(entry.lines, settings)) return denialFor({ ...hit, where: entry.where });
    }
  }
  return null;
}
