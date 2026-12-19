// The session guard: the state of one session (careful and freeze), the freeze verdict for the write tools and the careful label
// of a Bash command. The state file is written by scripts/session-guard-cli.mjs and read by the PreToolUse hook
// (pre-tool-enforcer.mjs, OMC_SESSION_GUARD=1). It guards against mistakes; a model that runs the CLI itself can switch it off.

import { createHash } from 'node:crypto';
import process from 'node:process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, isAbsolute, join, relative, sep } from 'path';
import { WRITE_PATH_FIELDS, WRITE_TOOLS, walkKernelPath } from './kernel-path.mjs';
import { tokenizeBash, walkBashParts, wordValue } from './shell-parse.mjs';
import { DEV_WRAPPERS } from './shell-wrappers.mjs';

const PLAIN_SESSION_ID = /^[A-Za-z0-9_-]+$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SQL_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3']);
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh']);
const SHELL_COMMAND_OPTION = /^-[a-zA-Z]*c[a-zA-Z]*$/;
// Reserved words that may lead a simple command (after ';', '&&' or a pipe, or in a group): the command is the word after them.
const LEADING_RESERVED = new Set(['then', 'do', 'else', 'elif', '{', '!', 'if', 'while', 'until']);
// git options that take a value in the next word, before the subcommand.
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const SQL_DROP = /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE)\b/i;
const SQL_DELETE = /\bDELETE\s+FROM\b/i;
const SQL_WHERE = /\bWHERE\b/i;

// The label of a command the guard cannot read: a tokenizer error, or a command name whose value is not known before it runs (an
// expansion, or an ANSI-C text: $RM, $'\x72m', a back quote). Asked, not run.
const UNREADABLE_LABEL = 'a command the guard cannot read';
// The word kinds of the tokenizer whose value is only known when the command runs (ansi: its escapes are not decoded by wordValue).
const OPAQUE_KINDS = new Set(['param', 'cmdsub', 'procsub', 'arith', 'backtick', 'ansi']);

// The folder of the session states: <OMC_STATE_DIR or ~/.omc>/state. It is the same for every working directory, so a `cd` into
// another repository does not lose the state of a session (the state root of a repository depends on the directory).
export function guardStateRoot() {
  return join(process.env.OMC_STATE_DIR || join(homedir(), '.omc'), 'state');
}

// The file of a session's state: <stateDir>/guard/<session id>.json. A session id that is not a plain name is hashed, so no id writes outside the folder.
export function guardStatePath(stateDir, sessionId) {
  const name = PLAIN_SESSION_ID.test(sessionId) ? sessionId : createHash('sha256').update(String(sessionId)).digest('hex');
  return join(stateDir, 'guard', `${name}.json`);
}

// The state {careful, freeze, since} of a session, or null when there is none or the file does not read as one.
export function readGuardState(stateDir, sessionId) {
  try {
    const state = JSON.parse(readFileSync(guardStatePath(stateDir, sessionId), 'utf8'));
    if (state === null || typeof state !== 'object' || typeof state.careful !== 'boolean') return null;
    if (state.freeze !== null && typeof state.freeze !== 'string') return null;
    return state;
  } catch {
    return null;
  }
}

export function writeGuardState(stateDir, sessionId, state) {
  const path = guardStatePath(stateDir, sessionId);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state)}\n`);
  renameSync(temp, path);
}

export function removeGuardState(stateDir, sessionId) {
  rmSync(guardStatePath(stateDir, sessionId), { force: true });
}

function insideDirectory(path, directory) {
  const rel = relative(directory, path);
  return rel === '' || (rel.split(sep)[0] !== '..' && !isAbsolute(rel));
}

// For a write tool with a frozen directory: the first path of the call that the kernel does not reach inside that directory
// ({ path, frozen }), or null. A path that cannot be resolved is outside. Other tools and calls without a path are not judged.
export function freezeVerdict(toolName, toolInput, cwd, guard) {
  if (!guard?.freeze || !WRITE_TOOLS.has(toolName)) return null;
  if (toolInput === null || typeof toolInput !== 'object' || Array.isArray(toolInput)) return null;
  for (const field of WRITE_PATH_FIELDS) {
    const value = toolInput[field];
    if (typeof value !== 'string' || value.trim() === '') continue;
    const real = walkKernelPath(value, cwd);
    if (real === null || !insideDirectory(real, guard.freeze)) return { path: value, frozen: guard.freeze };
  }
  return null;
}

// True when a word holds a part whose value is not known before the command runs (see OPAQUE_KINDS).
function isOpaque(token) {
  let opaque = false;
  walkBashParts([token], (part) => {
    if (OPAQUE_KINDS.has(part.kind)) opaque = true;
  });
  return opaque;
}

// Each simple command of the tokens (split at the operators) as its words: { text, opaque }, where text is the word as written in the
// source (an expansion stays as written, so an argument such as the SQL text of psql keeps it) and opaque marks a word whose value
// is not known (see isOpaque).
function collectSegments(tokens, source, segments) {
  let current = [];
  const flush = () => {
    if (current.length > 0) segments.push(current);
    current = [];
  };
  for (const token of tokens) {
    if (token.type === 'word') current.push({ text: wordValue(token, source), opaque: isOpaque(token) });
    else if (token.type === 'op') flush();
  }
  flush();
  return segments;
}

// The wrappers in front of a command (sudo -u root, env A=1, timeout 5), the assignments and the reserved words before it are skipped.
function unwrap(words) {
  let index = 0;
  while (index < words.length) {
    const word = words[index].text;
    if (LEADING_RESERVED.has(word) || ASSIGNMENT.test(word)) {
      index += 1;
      continue;
    }
    const name = word.split('/').pop();
    if (!Object.hasOwn(DEV_WRAPPERS, name)) break;
    const wrapper = DEV_WRAPPERS[name];
    index += 1;
    while (index < words.length && words[index].text.startsWith('-')) {
      const option = words[index].text;
      index += 1;
      if (wrapper.val.includes(option)) index += 1;
    }
    index += wrapper.skip ?? 0;
  }
  return words.slice(index);
}

const isRecursiveRemoval = (arg) => arg === '--recursive' || (/^-[^-]/.test(arg) && /[rR]/.test(arg));
// A long force option, or a short option cluster that holds f (-f, -uf, -fu).
const isForceOption = (arg) => arg === '--force' || arg.startsWith('--force-with-lease') || (/^-[^-]/.test(arg) && arg.includes('f'));

function gitLabel(args) {
  let index = 0;
  while (index < args.length && args[index].startsWith('-')) index += GIT_VALUE_OPTIONS.has(args[index]) ? 2 : 1;
  const subcommand = args[index];
  const rest = args.slice(index + 1);
  if (subcommand === 'push' && rest.some(isForceOption)) {
    return 'git push --force';
  }
  if (subcommand === 'reset' && rest.includes('--hard')) return 'git reset --hard';
  if (subcommand === 'clean' && rest.some(isForceOption)) {
    return 'git clean -f';
  }
  return null;
}

// True when one SQL text (an argument, or a here-document body) holds a DROP, a TRUNCATE, or a DELETE FROM whose own statement has no
// WHERE. The statements are the parts split at ';', so a WHERE of a later statement does not make an earlier DELETE FROM safe.
function sqlDestructive(text) {
  return SQL_DROP.test(text) || text.split(';').some((statement) => SQL_DELETE.test(statement) && !SQL_WHERE.test(statement));
}

// The label of the first simple command of `words` that the careful mode asks before, or null. `heredocs`: the bodies of the here-documents.
function classify(words, heredocs) {
  const rest = unwrap(words);
  if (rest.length === 0) return null;
  const [command, ...argWords] = rest;
  if (command.opaque) return UNREADABLE_LABEL;
  const name = command.text.split('/').pop();
  const args = argWords.map((word) => word.text);
  if (name === 'rm') return args.some(isRecursiveRemoval) ? 'rm -r (recursive delete)' : null;
  if (name === 'git') return gitLabel(args);
  if (SQL_CLIENTS.has(name)) {
    return [...args, ...heredocs].some(sqlDestructive) ? 'SQL DROP, TRUNCATE or DELETE without WHERE' : null;
  }
  if (SHELLS.has(name)) {
    const option = args.findIndex((arg) => SHELL_COMMAND_OPTION.test(arg));
    if (option === -1 || args[option + 1] === undefined) return null;
    return carefulLabel(args[option + 1]);
  }
  return null;
}

// The label of a Bash command that the careful mode asks before running (a recursive rm, a forced git push, reset or clean,
// an SQL statement that drops, truncates or deletes without WHERE, and the same inside a shell's -c text or a command
// substitution), or null. A command the tokenizer cannot read, or with an expansion in a command name, is asked as well.
export function carefulLabel(command) {
  const parsed = tokenizeBash(command);
  if (parsed.errors.length > 0) return UNREADABLE_LABEL;
  const segments = collectSegments(parsed.tokens, command, []);
  walkBashParts(parsed.tokens, (part) => {
    if (!part.tokens) return;
    const text = part.kind === 'backtick' ? part.text.replace(/\\([`\\$])/g, '$1') : command;
    collectSegments(part.tokens, text, segments);
  });
  const heredocs = parsed.heredocs.map((doc) => doc.body);
  for (const words of segments) {
    const label = classify(words, heredocs);
    if (label) return label;
  }
  return null;
}
