// Large-output hint (judged while the sandbox-run group is enabled, read by pre-tool-enforcer.mjs for Bash calls). A Bash call that would
// print a whole large file, or a log without a line limit, is told once per session that the sandbox_run tool keeps its output bounded.
// The text names no file and shows no content. Only one simple command is judged: a pipe, a redirect, a list operator, quotes, a dollar
// sign, a backtick or a newline leaves the call unjudged. The hint never refuses a call.
//
// Exports: sandboxHint({ command, cwd, stateDir, sessionId }) -> { text, commit } | null. commit() writes the session's marker under
// <stateDir>/tool-hints/, named by the sha256 of the session id; a session with a marker gets no further hint.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { splitSimpleCommands } from './bash-segments.mjs';

const HINT_TEXT = 'This command may print a large output. Run it with the sandbox_run tool, which keeps the output bounded.';
const LARGE_FILE_BYTES = 256 * 1024;
// The commands that print their file operands whole. jq, awk and sed take a program or a script before the files, unless a script option
// names it.
const FILE_READERS = new Set(['cat', 'sort', 'jq', 'awk', 'sed']);
const PROGRAM_FIRST = new Set(['jq', 'awk', 'sed']);
const SCRIPT_OPTIONS = new Set(['-e', '-f', '--expression', '--file', '--from-file']);
// The log commands that print a whole history unless a line limit is given. words: the command words; options: the limit options (a long
// one takes its value after =, a short one attached to it, or as the next word, which the option itself already shows); count: a limit
// written as -<number>, which git log accepts.
const LOG_COMMANDS = [
  { words: ['git', 'log'], options: ['-n', '--max-count'], count: /^-\d+$/ },
  { words: ['docker', 'logs'], options: ['--tail'] },
  { words: ['journalctl'], options: ['-n', '--lines'] },
];

function isLimitOption(arg, option) {
  if (arg === option) return true;
  if (option.startsWith('--')) return arg.startsWith(`${option}=`);
  return new RegExp(`^${option}\\d+$`).test(arg);
}

function hasLineLimit(args, rule) {
  return args.some((arg) => rule.options.some((option) => isLimitOption(arg, option)) || Boolean(rule.count && rule.count.test(arg)));
}

function isLargeFile(path) {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size >= LARGE_FILE_BYTES;
  } catch {
    return false;
  }
}

// The words of the arguments that are not options. A lone - is an operand (stdin); -- ends the options.
function operandsOf(args) {
  const operands = [];
  let options = true;
  for (const arg of args) {
    if (options && arg === '--') options = false;
    else if (options && arg.startsWith('-') && arg !== '-') continue;
    else operands.push(arg);
  }
  return operands;
}

// The file operands of a file reader (words: the command word and its arguments).
function fileOperandsOf(words) {
  const [name, ...args] = words;
  const operands = operandsOf(args);
  const scripted = args.some((arg) => SCRIPT_OPTIONS.has(arg) || arg.startsWith('--expression=') || arg.startsWith('--file='));
  return PROGRAM_FIRST.has(name) && !scripted ? operands.slice(1) : operands;
}

function expandHome(path) {
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

// Whether the command words of one simple command get the hint: a log command without a line limit, or a file reader with a large file operand.
function wantsHint(words, cwd) {
  const log = LOG_COMMANDS.find((rule) => rule.words.every((word, i) => words[i] === word));
  if (log) return !hasLineLimit(words.slice(log.words.length), log);
  if (!FILE_READERS.has(words[0])) return false;
  return fileOperandsOf(words).some((operand) => isLargeFile(resolve(cwd, expandHome(operand))));
}

// The marker of a session that got its hint. A marker that cannot be written leaves the session open for the next hint.
function writeMarker(marker) {
  try {
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, '');
  } catch {
    // fail-open: no marker
  }
}

// { text, commit } when the command gets the hint for this session, else null. Any error gives null.
export function sandboxHint({ command, cwd, stateDir, sessionId }) {
  try {
    if (typeof command !== 'string' || typeof cwd !== 'string' || typeof stateDir !== 'string') return null;
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    if (/["'`$\r\n]/.test(command)) return null;
    const split = splitSimpleCommands(command);
    if (!split.ok || split.segments.length !== 1) return null;
    const [segment] = split.segments;
    if (segment.words.length === 0 || segment.redirects.length > 0) return null;
    const words = [basename(segment.words[0]), ...segment.words.slice(1)];
    if (!wantsHint(words, cwd)) return null;
    const marker = join(stateDir, 'tool-hints', createHash('sha256').update(sessionId).digest('hex'));
    if (existsSync(marker)) return null;
    return { text: HINT_TEXT, commit: () => writeMarker(marker) };
  } catch {
    return null;
  }
}
