/**
 * Public boundary: the settings, the line scan and the hook decision shared by `omc public-check` and the
 * PreToolUse guard (OMC_PUBLIC_BOUNDARY=1). The rules come from ./public-safe-text.mjs.
 *
 * A write that leaves the machine is checked when it carries text: a `gh` issue, pull request, release or gist write,
 * a `git push` (the added lines and the commit messages of `@{push}..HEAD`, for a remote that publicRemotes names), and
 * a GitHub MCP write. The denial reason names the category and the line, never the matched text.
 */

import { execFileSync } from 'child_process';
import { Buffer } from 'buffer';
import { closeSync, existsSync, readFileSync, readSync } from 'fs';
import { basename, resolve } from 'path';
import { BOUNDED_GIT_TIMEOUT_MS } from './bounded-git-timeout.mjs';
import { openRegularFile } from './regular-file.mjs';
import { classifyPrivateText, compileExpressions, PUBLIC_BOUNDARY_CATEGORIES } from './public-safe-text.mjs';
import { tokenizeBash, wordValue } from './shell-parse.mjs';

// Bytes read from a body file or a gist file: the rest of a longer file is not read.
export const PUBLIC_BOUNDARY_READ_BYTES = 256 * 1024;

const GH_GROUPS = new Set(['issue', 'pr', 'release', 'gist']);
const GH_ACTIONS = new Set(['create', 'edit', 'comment', 'review']);
// The flags of `gh` that carry text as an argument (the value follows the flag or sits after `=`).
const GH_TEXT_FLAGS = new Set(['--body', '-b', '--title', '-t', '--notes', '-n']);
const GH_BODY_FILE_FLAGS = new Set(['--body-file', '-F']);
const MCP_GITHUB_WRITE = /^mcp__.*github.*__(create|add|update|push|merge)/i;
const MCP_TEXT_FIELDS = ['body', 'title', 'message', 'content', 'description'];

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

/** The added lines of a unified diff with zero context, as a Map from the new path to `{ number, text }` lines. */
export function addedLinesByFile(diff) {
  const files = new Map();
  let file = null;
  let newLine = 0;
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
      const match = /\+(\d+)(?:,\d+)? @@/.exec(line);
      newLine = match ? Number(match[1]) : 0;
    } else if (inHunk && line.startsWith('+') && file !== null) {
      files.get(file)?.push({ number: newLine, text: line.slice(1) });
      newLine += 1;
    }
  }
  return files;
}

/**
 * Scans numbered lines as one text (the rules that span lines apply) and maps each hit to its line.
 * Returns `{ line, category, reason }` per hit; the matched text is not returned.
 *
 * @param {{ number: number, text: string }[]} lines
 * @param {{ orgMarkers: string[], allowPrivateDocUrls: string[] }} settings
 */
export function scanLines(lines, settings) {
  if (lines.length === 0) return [];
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

// Text of a string, numbered from 1.
function numbered(text) {
  return text.split('\n').map((line, index) => ({ number: index + 1, text: line }));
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
function git(cwd, args) {
  try {
    return execFileSync('git', ['-c', 'core.quotePath=off', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: BOUNDED_GIT_TIMEOUT_MS,
      windowsHide: true,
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

// Text a `gh` write sends: the flag values and the body files of the command.
function ghWriteTexts(words, cwd) {
  const [command, group, action, ...rest] = words;
  if (command !== 'gh' || !GH_GROUPS.has(group) || !GH_ACTIONS.has(action)) return [];
  const texts = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const equals = arg.indexOf('=');
    const flag = arg.startsWith('--') && equals > 0 ? arg.slice(0, equals) : arg;
    const inline = arg.startsWith('--') && equals > 0 ? arg.slice(equals + 1) : undefined;
    if (GH_TEXT_FLAGS.has(flag)) {
      const value = inline ?? rest[(i += 1)];
      if (value !== undefined) texts.push({ where: 'gh argument', text: value });
    } else if (GH_BODY_FILE_FLAGS.has(flag)) {
      const path = inline ?? rest[(i += 1)];
      const content = path === undefined ? null : readBoundedFile(resolve(cwd, path));
      if (content !== null) texts.push({ where: 'gh body file', text: content });
    } else if (group === 'gist' && !arg.startsWith('-')) {
      const content = readBoundedFile(resolve(cwd, arg));
      if (content !== null) texts.push({ where: 'gist file', text: content });
    }
  }
  return texts;
}

// The remote a push targets: the remote named on the command line, else the remote of the upstream (`@{push}`).
function pushRemote(words, cwd) {
  const positional = words.slice(words.indexOf('push') + 1).filter((word) => !word.startsWith('-'));
  if (positional.length > 0) return positional[0];
  const upstream = git(cwd, ['rev-parse', '--abbrev-ref', '@{push}']);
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

function pushTexts(words, cwd, settings) {
  const remote = pushRemote(words, cwd);
  if (remote === null) return [];
  const url = git(cwd, ['remote', 'get-url', remote]);
  const address = (url ?? remote).trim();
  if (!remoteMatches(address, settings.publicRemotes)) return [];
  const diff = git(cwd, ['diff', '--unified=0', '--no-color', '--no-ext-diff', '@{push}..HEAD']);
  const messages = git(cwd, ['log', '--format=%B', '@{push}..HEAD']);
  if (diff === null || messages === null) return [];
  const texts = [];
  for (const [file, lines] of addedLinesByFile(diff)) texts.push({ where: `pushed diff of ${file}`, lines });
  texts.push({ where: 'pushed commit message', lines: numbered(messages) });
  return texts;
}

function denialFor(hit) {
  return `[PUBLIC BOUNDARY] ${hit.where} holds ${hit.category} at line ${hit.line}. Remove it before the write, or publish it from a remote that publicRemotes does not name.`;
}

/**
 * The denial reason for a tool call that would send text outside the machine, or null when it may go.
 *
 * @param {{ toolName: string, toolInput: Record<string, unknown>, cwd: string, configPath: string }} call
 * @returns {string | null}
 */
export function publicBoundaryDenial({ toolName, toolInput, cwd, configPath }) {
  const isBash = toolName === 'Bash';
  const isMcpWrite = MCP_GITHUB_WRITE.test(toolName);
  if (!isBash && !isMcpWrite) return null;
  const command = isBash && typeof toolInput.command === 'string' ? toolInput.command : '';
  if (isBash && !/\b(gh|git)\b/.test(command)) return null;
  let settings;
  try {
    settings = readPublicBoundarySettings(configPath);
  } catch (error) {
    return `[PUBLIC BOUNDARY] the configuration cannot be read (${error.message}); fix publicBoundary in the configuration file.`;
  }
  if (isMcpWrite) {
    for (const field of MCP_TEXT_FIELDS) {
      const value = toolInput[field];
      if (typeof value !== 'string') continue;
      for (const hit of scanLines(numbered(value), settings)) return denialFor({ ...hit, where: 'tool input' });
    }
    return null;
  }
  for (const words of simpleCommands(command)) {
    const texts = [];
    if (words[0] === 'gh') {
      for (const text of ghWriteTexts(words, cwd)) texts.push({ where: text.where, lines: numbered(text.text) });
    } else if (words[0] === 'git' && words.indexOf('push') > 0) {
      texts.push(...pushTexts(words, cwd, settings));
    }
    for (const entry of texts) {
      for (const hit of scanLines(entry.lines, settings)) return denialFor({ ...hit, where: entry.where });
    }
  }
  return null;
}
