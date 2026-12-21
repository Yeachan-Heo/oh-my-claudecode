/**
 * Public boundary: the settings, the line scan and the hook decision shared by `omc public-check` and the
 * PreToolUse guard (OMC_PUBLIC_BOUNDARY=1). The rules come from ./public-safe-text.mjs.
 *
 * A write that leaves the machine is checked when it carries text: a `gh` issue, pull request, release or gist write
 * (the text of its flags and body files), a `git push` (the added lines of each commit in `@{push}..HEAD` and their
 * messages, for a remote that publicRemotes names), and a GitHub MCP write (every string of its input). The shell
 * forms read are the plain command, one with leading environment assignments or wrappers (env, sudo, command, time),
 * a path to gh or git, and the PowerShell tool. Not read: `bash -c`, `xargs` and subshells, a push whose range has no
 * upstream (a first push), and a refspec that names another branch than the one checked (HEAD is the checked commit).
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
import { tokenizeBash, wordValue } from './shell-parse.mjs';

// Bytes read from a body file or a gist file: the rest of a longer file is not read.
export const PUBLIC_BOUNDARY_READ_BYTES = 256 * 1024;
// The largest output read from git for a push. A larger range is refused, not skipped.
const PUSH_GIT_MAX_BUFFER = 64 * 1024 * 1024;

const GH_GROUPS = new Set(['issue', 'pr', 'release', 'gist']);
const GH_ACTIONS = new Set(['create', 'edit', 'comment', 'review', 'close', 'merge', 'reopen']);
// The flags of `gh` that carry text as an argument (the value follows the flag, after `=`, or is attached to a short flag).
const GH_TEXT_FLAGS = new Set(['--body', '-b', '--title', '-t', '--notes', '-n', '--comment', '-c', '--desc', '-d']);
const GH_BODY_FILE_FLAGS = new Set(['--body-file', '-F', '--notes-file']);
// The flag of `gh gist` whose value is a file name, not a file to read.
const GH_GIST_NAME_FLAGS = new Set(['--filename', '-f']);
// Wrappers that run the command after them, and the options of a wrapper that take a value.
const WRAPPERS = new Set(['env', 'command', 'exec', 'nohup', 'nice', 'time', 'sudo']);
const WRAPPER_VALUE_OPTIONS = new Set(['-u', '-C', '-n', '-g']);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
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
    groups.set(key, [...(groups.get(key) ?? []), line]);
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

// The words of each simple command of a shell line (operators separate the commands).
function simpleCommands(command) {
  const commands = [];
  let words = [];
  for (const token of tokenizeBash(command).tokens) {
    if (token.type === 'word') {
      words.push(wordValue(token, command));
    } else if (words.length > 0) {
      commands.push(words);
      words = [];
    }
  }
  if (words.length > 0) commands.push(words);
  return commands;
}

// The name of a command word: its basename without a directory or an .exe suffix.
function commandName(word) {
  return basename(word.replace(/\\/g, '/')).replace(/\.exe$/i, '');
}

// The words of a simple command without the environment assignments and wrappers in front of the command name.
function unwrapped(words) {
  let i = 0;
  while (i < words.length) {
    if (ENV_ASSIGNMENT.test(words[i])) {
      i += 1;
    } else if (WRAPPERS.has(commandName(words[i]))) {
      i += 1;
      while (i < words.length && words[i].startsWith('-')) i += WRAPPER_VALUE_OPTIONS.has(words[i]) ? 2 : 1;
    } else {
      break;
    }
  }
  return words.slice(i);
}

// The git subcommand of an argument vector (after `-C <dir>`, `-c <key=value>` and similar), with its index and the
// directory git runs in.
function gitInvocation(argv, cwd) {
  let dir = cwd;
  for (let i = 1; i < argv.length; i += 1) {
    const word = argv[i];
    if (GIT_VALUE_OPTIONS.has(word)) {
      if (word === '-C') dir = resolve(dir, argv[i + 1] ?? '.');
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

// A flag argument split into its flag and its inline value (`--body=x`, `-b=x`, `-bx`); the value is undefined when the
// argument carries none.
function flagParts(arg) {
  if (arg.startsWith('--')) {
    const equals = arg.indexOf('=');
    return equals > 0 ? { flag: arg.slice(0, equals), inline: arg.slice(equals + 1) } : { flag: arg, inline: undefined };
  }
  if (/^-[A-Za-z]=/.test(arg)) return { flag: arg.slice(0, 2), inline: arg.slice(3) };
  if (/^-[A-Za-z]./.test(arg)) return { flag: arg.slice(0, 2), inline: arg.slice(2) };
  return { flag: arg, inline: undefined };
}

// Text a `gh` write sends: the flag values and the body files of the command.
function ghWriteTexts(argv, cwd) {
  const [, group, , ...rest] = argv;
  const texts = [];
  for (let i = 0; i < rest.length; i += 1) {
    const { flag, inline } = flagParts(rest[i]);
    if (GH_TEXT_FLAGS.has(flag)) {
      const value = inline ?? rest[(i += 1)];
      if (value !== undefined) texts.push({ where: 'gh argument', text: value });
    } else if (GH_BODY_FILE_FLAGS.has(flag)) {
      const path = inline ?? rest[(i += 1)];
      const content = path === undefined ? null : readBoundedFile(resolve(cwd, expandHome(path)));
      if (content !== null) texts.push({ where: 'gh body file', text: content });
    } else if (group === 'gist' && GH_GIST_NAME_FLAGS.has(flag)) {
      if (inline === undefined) i += 1;
    } else if (group === 'gist' && !rest[i].startsWith('-')) {
      const content = readBoundedFile(resolve(cwd, expandHome(rest[i])));
      if (content !== null) texts.push({ where: 'gist file', text: content });
    }
  }
  return texts;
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

// The texts of a push: the added lines of each commit in `@{push}..HEAD` and the commit messages. A push to a remote
// that publicRemotes does not name, or a push without an upstream, has no text here. When the range cannot be read,
// the result is one `unreadable` entry, and the push is refused.
function pushTexts(argv, cwd, settings) {
  const { index, dir } = gitInvocation(argv, cwd);
  const remote = pushRemote(argv.slice(index + 1), dir);
  if (remote === null) return [];
  const url = git(dir, ['remote', 'get-url', remote]);
  const address = (url ?? remote).trim();
  if (!remoteMatches(address, settings.publicRemotes)) return [];
  if (git(dir, ['rev-parse', '--verify', '--quiet', '@{push}']) === null) return [];
  const range = '@{push}..HEAD';
  const diff = git(dir, ['log', '-p', '-m', '--unified=0', '--no-color', '--no-ext-diff', '--format=', range], PUSH_GIT_MAX_BUFFER);
  const messages = git(dir, ['log', '--format=%B', range], PUSH_GIT_MAX_BUFFER);
  if (diff === null || messages === null) return [{ unreadable: true }];
  const texts = [];
  for (const [file, lines] of addedLinesByFile(diff)) texts.push({ where: `pushed diff of ${file}`, lines });
  texts.push({ where: 'pushed commit message', lines: numbered(messages) });
  return texts;
}

function denialFor(hit) {
  return `[PUBLIC BOUNDARY] ${hit.where} holds ${hit.category} at line ${hit.line}. Remove it before the write, or publish it from a remote that publicRemotes does not name.`;
}

const UNREADABLE_PUSH_DENIAL =
  '[PUBLIC BOUNDARY] the commits of this push cannot be read, so the push cannot be checked and is refused. Push a shorter range, or run omc public-check first.';

/**
 * The denial reason for a tool call that would send text outside the machine, or null when it may go.
 *
 * @param {{ toolName: string, toolInput: Record<string, unknown>, cwd: string, configPath: string }} call
 * @returns {string | null}
 */
export function publicBoundaryDenial({ toolName, toolInput, cwd, configPath }) {
  const isShell = toolName === 'Bash' || toolName === 'PowerShell';
  const isMcpWrite = MCP_GITHUB_TOOL.test(toolName) && !MCP_GITHUB_READ.test(MCP_GITHUB_TOOL.exec(toolName)[1]);
  if (!isShell && !isMcpWrite) return null;
  // The commands that send text are found before the settings are read: a read (git status) is never refused by them.
  const command = isShell && typeof toolInput.command === 'string' ? toolInput.command : '';
  const sends = isMcpWrite ? [] : simpleCommands(command).map(unwrapped).filter((argv) => sendsText(argv, cwd));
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
  for (const argv of sends) {
    const texts = isGhWrite(argv)
      ? ghWriteTexts(argv, cwd).map((text) => ({ where: text.where, lines: numbered(text.text) }))
      : pushTexts(argv, cwd, settings);
    for (const entry of texts) {
      if (entry.unreadable) return UNREADABLE_PUSH_DENIAL;
      for (const hit of scanLines(entry.lines, settings)) return denialFor({ ...hit, where: entry.where });
    }
  }
  return null;
}
