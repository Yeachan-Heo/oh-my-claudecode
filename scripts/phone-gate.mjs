#!/usr/bin/env node
/* global process */
/**
 * Hook entry of a phone session. The settings file that src/phone/session-settings.ts writes runs it:
 *
 *   node phone-gate.mjs irreversible        PreToolUse: refuses an irreversible action with a sentence for the session
 *   node phone-gate.mjs incoming            PostToolUse: tells the session that a call is coming, once
 *
 * It reads one JSON object from stdin and prints one hook output object, the shape scripts/coordinator-gate.mjs prints.
 * It always exits 0. Without a decision it prints nothing.
 */
import { Buffer } from 'node:buffer';
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REFUSAL =
  'This needs consent. Tell the person on the call what you did not do, and that they can approve it at the computer.';
const INCOMING = 'A phone call is about to come in. Leave the work in the background and run the wait.';

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const MAX_DEPTH = 4;
const DESTRUCTIVE_SQL = /\b(drop\s+(table|database|schema|index|view)|truncate)\b/i;
const DB_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'mongosh', 'clickhouse-client', 'sqlcmd', 'duckdb']);
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const SHELL_KEYWORDS = new Set(['if', 'elif', 'then', 'do', 'else', 'while', 'until', '!', '{']);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);

// The options of a wrapper that take a value (`values`), and the operands it takes before its command (`operands`).
const WRAPPERS = {
  sudo: { values: ['-u', '-g', '--user', '--group'], operands: 0 },
  env: { values: ['-u', '-C', '-S', '--unset', '--chdir'], operands: 0 },
  nice: { values: ['-n', '--adjustment'], operands: 0 },
  ionice: { values: ['-c', '-n', '--class', '--classdata'], operands: 0 },
  timeout: { values: ['-s', '-k', '--signal', '--kill-after'], operands: 1 },
  nohup: { values: [], operands: 0 },
  time: { values: ['-f', '-o', '--format', '--output'], operands: 0 },
  setsid: { values: [], operands: 0 },
  stdbuf: { values: ['-i', '-o', '-e'], operands: 0 },
  command: { values: [], operands: 0 },
  exec: { values: ['-a'], operands: 0 },
  xargs: {
    values: ['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-chars', '--max-lines'],
    operands: 0,
  },
};

const has = (args, words) => args.some((arg) => words.includes(arg));
const firstWords = (args, count) => args.filter((arg) => !arg.startsWith('-')).slice(0, count);
const isRecursiveRm = (arg) => arg === '--recursive' || (/^-[A-Za-z]+$/.test(arg) && /[rR]/.test(arg));
const isForcePush = (arg) =>
  arg === '--force' || arg === '-f' || arg === '--force-if-includes' || arg.startsWith('--force-with-lease') || arg.startsWith('+') || /^-[A-Za-z]*f[A-Za-z]*$/.test(arg);

// The index of the git subcommand: the first word that is not a global option (or the value of one).
function gitSubcommand(args) {
  for (let i = 0; i < args.length; i++) {
    if (GIT_VALUE_FLAGS.has(args[i])) {
      i++;
      continue;
    }
    if (!args[i].startsWith('-')) return i;
  }
  return -1;
}

function gitKind(args) {
  const at = gitSubcommand(args);
  if (at < 0) return null;
  const sub = args[at];
  const rest = args.slice(at + 1);
  if (sub === 'clean') return 'delete';
  if (sub === 'reset' && rest.includes('--hard')) return 'delete';
  if (sub === 'push' && (rest.some(isForcePush) || rest.some((arg) => arg === '--delete' || arg === '-d' || /^\+?:./.test(arg)))) return 'delete';
  return null;
}

function ghKind(args) {
  const [area, action] = firstWords(args, 2);
  if ((area === 'pr' && (action === 'comment' || action === 'review')) || (area === 'issue' && action === 'comment')) return 'message';
  if (area === 'repo' && action === 'delete') return 'delete';
  if (area === 'release' && action === 'create') return 'publish';
  return null;
}

function dockerKind(args) {
  const [first, second] = firstWords(args, 2);
  if ([first, second].some((word) => word === 'stop' || word === 'restart' || word === 'rm')) return 'production';
  if (first === 'compose' && second === 'down') return 'production';
  return null;
}

// The programs that count, by name. Each rule gets the arguments after the program name.
const PROGRAMS = {
  mail: () => 'message',
  sendmail: () => 'message',
  rm: (args) => (args.some(isRecursiveRm) ? 'delete' : null),
  find: (args) => (args.includes('-delete') ? 'delete' : null),
  git: gitKind,
  gh: ghKind,
  npm: (args) => (args.includes('publish') ? 'publish' : null),
  systemctl: (args) => (has(args, ['stop', 'restart', 'disable']) ? 'production' : null),
  service: (args) => (has(args, ['stop', 'restart', 'disable']) ? 'production' : null),
  docker: dockerKind,
  kubectl: (args) => (has(args, ['delete', 'rollout']) ? 'production' : null),
  terraform: (args) => (has(args, ['apply', 'destroy']) ? 'production' : null),
  shutdown: () => 'production',
  reboot: () => 'production',
};

const MCP_WORDS = [
  ['message', ['send', 'reply', 'post']],
  ['payment', ['pay', 'purchase', 'checkout', 'refund', 'transfer']],
  ['delete', ['delete', 'remove']],
];

// The words of a tool name: mcp__server__send_email reads as mcp, server, send, email.
function mcpKind(toolName) {
  const words = new Set(toolName.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/));
  return MCP_WORDS.find(([, list]) => list.some((word) => words.has(word)))?.[0] ?? null;
}

// The pipelines of a command line: the simple commands joined by pipes, split at the other shell operators outside quotes.
// A simple command is its argv. Null when a quote is not closed.
function splitCommands(text) {
  const pipelines = [];
  let pipeline = [];
  let argv = [];
  let word = null;
  const endWord = () => {
    if (word !== null) argv.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (argv.length > 0) pipeline.push(argv);
    argv = [];
  };
  const endPipeline = () => {
    endCommand();
    if (pipeline.length > 0) pipelines.push(pipeline);
    pipeline = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'") {
      const close = text.indexOf("'", i + 1);
      if (close < 0) return null;
      word = (word ?? '') + text.slice(i + 1, close);
      i = close;
    } else if (c === '"') {
      const close = closingDoubleQuote(text, i);
      if (close < 0) return null;
      word = (word ?? '') + text.slice(i + 1, close).replace(/\\([\\"$`\n])/g, '$1');
      i = close;
    } else if (c === '\\') {
      word = (word ?? '') + (text[i + 1] ?? '');
      i++;
    } else if (c === '|') {
      if (text[i + 1] === '|') {
        endPipeline();
        i++;
      } else endCommand();
    } else if (c === '&') {
      // `|&` joins the pipeline too; `&&` and `&` end it.
      if (text[i - 1] === '|') endCommand();
      else endPipeline();
    } else if (c === '\n' || c === ';' || c === '(' || c === ')') {
      endPipeline();
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
    } else {
      word = (word ?? '') + c;
    }
  }
  endPipeline();
  return pipelines;
}

function closingDoubleQuote(text, open) {
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') return i;
  }
  return -1;
}

// Without a parse (an unclosed quote): the same operators split the text and the words are taken as they are, so the
// rules still see a listed program and nothing else counts. The parts form one pipeline.
function splitLoose(text) {
  const argvs = text
    .split(/&&|\|\||[;&|\n()`]/)
    .map((part) => part.split(/\s+/).map((word) => word.replace(/["']/g, '')).filter(Boolean))
    .filter((argv) => argv.length > 0);
  return [argvs];
}

// The bodies of $(...) and `...` substitutions, which run as commands too.
function substitutions(text) {
  return [...text.matchAll(/\$\(((?:[^()]|\([^()]*\))*)\)/g), ...text.matchAll(/`([^`]*)`/g)].map((match) => match[1]);
}

const wrapperOf = (program) => (Object.hasOwn(WRAPPERS, program) ? WRAPPERS[program] : null);

// The index after a wrapper's options (with the values of those that take one) and its operands, such as the duration of timeout.
function skipWrapper(argv, start, wrapper) {
  let at = start;
  while (at < argv.length && argv[at].startsWith('-')) {
    if (argv[at] === '--') {
      at++;
      break;
    }
    at += wrapper.values.includes(argv[at]) ? 2 : 1;
  }
  return at + wrapper.operands;
}

// The index of the program of a simple command: the first word that is not a shell keyword, a NAME=value word or a wrapper
// with its options. -1 when there is none.
function commandAt(argv) {
  let i = 0;
  while (i < argv.length) {
    const word = argv[i];
    if (SHELL_KEYWORDS.has(word) || ENV_ASSIGNMENT.test(word)) {
      i++;
      continue;
    }
    const wrapper = wrapperOf(word.replace(/^.*\//, ''));
    if (!wrapper) return i;
    i = skipWrapper(argv, i + 1, wrapper);
  }
  return -1;
}

// The program of a simple command, without its directory, and the arguments after it. Null when there is no program.
function commandOf(argv) {
  const at = commandAt(argv);
  return at < 0 ? null : { program: argv[at].replace(/^.*\//, ''), rest: argv.slice(at + 1) };
}

// The commands of `find ... -exec CMD ;` (also -execdir, -ok, -okdir), ended by `;` or by `+` after `{}`, each read as a command.
function findExecKind(rest, depth) {
  for (let i = 0; i < rest.length; i++) {
    if (!FIND_EXEC.has(rest[i])) continue;
    let end = i + 1;
    while (end < rest.length && rest[end] !== ';' && !(rest[end] === '+' && rest[end - 1] === '{}')) end++;
    const kind = classifyArgv(rest.slice(i + 1, end), depth);
    if (kind) return kind;
  }
  return null;
}

function classifyArgv(argv, depth) {
  const command = commandOf(argv);
  if (!command) return null;
  const { program, rest } = command;
  if (SHELLS.has(program)) {
    const flag = rest.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
    return flag >= 0 && rest[flag + 1] !== undefined ? classifyText(rest[flag + 1], depth + 1) : null;
  }
  if (program === 'eval') return classifyText(rest.join(' '), depth + 1);
  if (DB_CLIENTS.has(program)) return DESTRUCTIVE_SQL.test(rest.join(' ')) ? 'delete' : null;
  if (program === 'find') return PROGRAMS.find(rest) ?? findExecKind(rest, depth);
  return Object.hasOwn(PROGRAMS, program) ? PROGRAMS[program](rest) : null;
}

// A database client that a pipe or a here-document feeds: DROP TABLE and TRUNCATE count when an earlier command of the pipeline
// names them, or when the here-document of the text names them.
function feedsSql(pipeline, text) {
  const heredoc = pipeline.some((argv) => argv.some((word) => word.startsWith('<<')));
  return pipeline.some((argv, k) => {
    const command = commandOf(argv);
    if (!command || !DB_CLIENTS.has(command.program)) return false;
    return pipeline.slice(0, k).some((earlier) => DESTRUCTIVE_SQL.test(earlier.join(' '))) || (heredoc && DESTRUCTIVE_SQL.test(text));
  });
}

function classifyText(text, depth) {
  if (depth > MAX_DEPTH) return null;
  for (const pipeline of splitCommands(text) ?? splitLoose(text)) {
    if (feedsSql(pipeline, text)) return 'delete';
    for (const argv of pipeline) {
      const kind = classifyArgv(argv, depth);
      if (kind) return kind;
    }
  }
  for (const inner of substitutions(text)) {
    const kind = classifyText(inner, depth + 1);
    if (kind) return kind;
  }
  return null;
}

/**
 * The kind of an irreversible action (message, payment, delete, production, publish), or null. A Bash command is read in full:
 * every simple command, the bodies of `bash -c`, `eval` and substitutions. A command that cannot be parsed counts only when it
 * names a listed program.
 */
export function classifyIrreversible({ toolName, toolInput } = {}) {
  const name = typeof toolName === 'string' ? toolName : '';
  if (name.startsWith('mcp__')) return mcpKind(name);
  if (name === 'Bash' && typeof toolInput?.command === 'string') return classifyText(toolInput.command, 0);
  return null;
}

/** Runs one gate. Returns the hook output object to print, or null for no decision. */
export function runPhoneGate(args, input, env = process.env) {
  const [mode] = args;
  if (mode === 'irreversible') {
    // No voice consent exists yet for these actions, so a refusal is the only safe answer.
    if (!input || !classifyIrreversible({ toolName: input.tool_name, toolInput: input.tool_input })) return null;
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: REFUSAL } };
  }
  if (mode === 'incoming') {
    const bridgeDir = env.OMC_PHONE_BRIDGE_DIR;
    if (!bridgeDir) return null;
    const path = join(bridgeDir, 'incoming');
    if (!existsSync(path)) return null;
    // The notice is given once: the file is the call's signal, and the session has it now.
    try {
      unlinkSync(path);
    } catch {
      // gone already: the notice is still due once
    }
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: INCOMING } };
  }
  return null;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function parseInput(text) {
  if (!text.trim()) return null;
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

async function main() {
  const output = runPhoneGate(process.argv.slice(2), parseInput(await readStdin()), process.env);
  if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}

// exitCode, not process.exit: a process.exit after a write to a pipe can cut the hook output short.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => {
    process.exitCode = code;
  }, () => {
    process.exitCode = 0;
  });
}
