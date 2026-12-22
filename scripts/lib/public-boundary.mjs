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
 * The denial reason names the category and the line, never the matched text. With OMC_PUBLIC_BOUNDARY_LOCK=1 the rules
 * are fixed for the session (publicBoundaryLockDenial).
 */

import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { Buffer } from 'buffer';
import { closeSync, existsSync, readdirSync, readFileSync, readSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { BOUNDED_GIT_TIMEOUT_MS } from './bounded-git-timeout.mjs';
import { openRegularFile } from './regular-file.mjs';
import { resolveOmcStateRoot, resolveSessionStatePathsForHook } from './state-root.mjs';
import { classifyPrivateText, compileExpressions, PUBLIC_BOUNDARY_CATEGORIES } from './public-safe-text.mjs';
import { absoluteWriteTargets } from './tdd-guard.mjs';
import { tokenizeBash, wordValue } from './shell-parse.mjs';

// Bytes read from a body file or a gist file: the rest of a longer file is not read.
export const PUBLIC_BOUNDARY_READ_BYTES = 256 * 1024;
// The largest output read from git for a push. A larger range is refused, not skipped.
const PUSH_GIT_MAX_BUFFER = 64 * 1024 * 1024;

// The owner of the rules: a write to it is refused under the lock, as a write to the rules files is.
export const PUBLIC_SAFE_TEXT_PATH = fileURLToPath(new URL('./public-safe-text.mjs', import.meta.url));
export const PUBLIC_BOUNDARY_RULES_STATE = 'public-boundary-rules';
export const PUBLIC_BOUNDARY_RULES_FILE = 'public-boundary-rules.json';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const EXTERNAL_RULE_KEYS = new Set(['orgMarkers', 'privatePaths']);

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
  if (isUnder(real, realOrResolved(cwd))) {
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

// Text a `gh` write sends: the flag values and the body files of the command. Under the lock (failClosed) a body file that
// cannot be read is listed as unreadable, so the write is refused rather than sent unchecked.
function ghWriteTexts(argv, cwd, failClosed) {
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
      else if (failClosed) texts.push({ where: 'gh body file', unreadable: true });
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

function unreadableDenial(where) {
  return `[PUBLIC BOUNDARY] ${where} cannot be read, so the write is refused. Make the file readable, or pass the text in the command.`;
}

// The parts of a tool call that send text outside the machine, or null when it sends none: a GitHub MCP write, or the gh
// writes and git pushes of a shell command. A read (git status) is no send, so no setting or rule refuses it.
function boundaryCall(toolName, toolInput, cwd) {
  const isMcpWrite = MCP_GITHUB_TOOL.test(toolName) && !MCP_GITHUB_READ.test(MCP_GITHUB_TOOL.exec(toolName)[1]);
  if (isMcpWrite) return { isMcpWrite, sends: [] };
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return null;
  const command = typeof toolInput?.command === 'string' ? toolInput.command : '';
  const sends = simpleCommands(command).map(unwrapped).filter((argv) => sendsText(argv, cwd));
  return sends.length === 0 ? null : { isMcpWrite, sends };
}

/**
 * The denial reason for a tool call that would send text outside the machine, or null when it may go.
 *
 * @param {{ toolName: string, toolInput: Record<string, unknown>, cwd: string, configPath: string, env?: NodeJS.ProcessEnv }} call
 * @returns {string | null}
 */
export function publicBoundaryDenial({ toolName, toolInput, cwd, configPath, env = process.env }) {
  // The commands that send text are found before the settings are read.
  const call = boundaryCall(toolName, toolInput, cwd);
  if (call === null) return null;
  const { isMcpWrite, sends } = call;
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
  for (const argv of sends) {
    const texts = isGhWrite(argv)
      ? ghWriteTexts(argv, cwd, lockOn(env)).map((text) => (text.unreadable ? text : { where: text.where, lines: numbered(text.text) }))
      : pushTexts(argv, cwd, settings);
    for (const entry of texts) {
      if (entry.unreadable) return entry.where === undefined ? UNREADABLE_PUSH_DENIAL : unreadableDenial(entry.where);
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

// True when a shell command names a rules file or a snapshot: by full path, or by the snapshot or configuration file name. The scanner of
// the write targets does not read every interpreter or variable, so a command that names the file is refused whatever it does with it.
// This is a substring match and best effort only: a name built by a glob, a concatenation or a variable, or a session directory copied
// whole, is not matched.
function namesRulesFile(command, configPath, env) {
  const names = [...rulesPaths(configPath, env), PUBLIC_BOUNDARY_RULES_FILE, basename(configPath)].filter((name) => name !== '');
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
