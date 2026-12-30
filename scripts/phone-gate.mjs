#!/usr/bin/env node
/* global process */
/**
 * Hook entry of a phone session. The settings file that src/phone/session-settings.ts writes runs it:
 *
 *   node phone-gate.mjs irreversible        PreToolUse: refuses an irreversible action, or a call that names the secrets file (OMC_PHONE_SECRETS_FILE)
 *   node phone-gate.mjs incoming            PostToolUse: tells the session that a call is coming, once
 *
 * It reads one JSON object from stdin and prints one hook output object, the shape scripts/coordinator-gate.mjs prints.
 * It always exits 0. Without a decision it prints nothing.
 */
import { Buffer } from 'node:buffer';
import { existsSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REFUSAL =
  'This needs consent. Tell the person on the call what you did not do, and that they can approve it at the computer.';
const INCOMING = 'A phone call is about to come in. Leave the work in the background and run the wait.';

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const MAX_DEPTH = 4;
const DESTRUCTIVE_SQL = /\b(drop\s+(table|database|schema|index|view)|truncate|delete\s+from|dropdatabase)\b/i;
const DB_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'mongosh', 'mongo', 'clickhouse-client', 'sqlcmd', 'duckdb']);
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
// The options that take a value, for the programs whose subcommand may come after one (`gh -R o/r pr`, `docker -H host ps`).
const GH_VALUE_FLAGS = new Set(['-R', '--repo', '-b', '--body', '-F', '--body-file', '-t', '--title']);
const DOCKER_VALUE_FLAGS = new Set([
  '-H', '--host', '-c', '--context', '--config', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey',
  '-f', '--file', '-p', '--project-name', '--project-directory', '--env-file', '--profile', '--ansi', '--progress', '--parallel',
  '--index', '-e', '--env', '-u', '--user', '-w', '--workdir', '--detach-keys',
]);
const SSH_VALUE_FLAGS = new Set(['-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w']);
const KUBECTL_VALUE_FLAGS = new Set([
  '-c', '--container', '-n', '--namespace', '-s', '--server', '--context', '--kubeconfig', '--as', '--as-group', '--cluster', '--user', '-l', '--selector', '-o', '--output',
]);
// The tools whose input is a shell command line; the sandbox tools, of this server (mcp__<server>__) or of the plain name.
const SHELL_TOOLS = new Set(['Bash', 'Monitor', 'PowerShell']);
const SANDBOX_RUN = /(^|__)sandbox_run$/;
const SANDBOX_BATCH = /(^|__)sandbox_batch$/;
const SHELL_KEYWORDS = new Set(['if', 'elif', 'then', 'do', 'else', 'while', 'until', '!', '{']);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
// grep and its kin: their first operand is the pattern, unless -e or -f gives it.
const GREP_PROGRAMS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ack']);
const GREP_VALUE_FLAGS = new Set(['-A', '-B', '-C', '-d', '-D', '-m', '--max-count', '--include', '--exclude', '--exclude-dir', '--label', '--context']);
// The secrets file: its path, its name, or a path that ends in its name. A redirection operator in front of a word is not part of it.
const SECRETS_NAME = 'secrets.env';
const REDIRECT = /^&?\d*[<>]+&?/;
// The name in a text (code, not a longer name such as secrets.env.example or mysecrets.env).
const SECRETS_NAME_IN_TEXT = /(^|[^\w.-])secrets\.env(?![\w-]|\.\w)/;
const PYTHON_REPL = /(^|__)python_repl$/;
// A here-document leaves a reference in its place: `<<` + HEREDOC_MARK + its index in the list of the text's here-documents.
const HEREDOC_MARK = '\uE000';
const HEREDOC_REF = /^<<\uE000(\d+)$/;
const HEREDOC_END = ' \t\r\n;&|()<>';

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
// The indexes of the words that are not options, nor the value of an option in `values`: `gh -R o/r pr comment` has pr and comment.
function positional(args, values) {
  const at = [];
  for (let i = 0; i < args.length; i++) {
    if (values.has(args[i])) i++;
    else if (!args[i].startsWith('-')) at.push(i);
  }
  return at;
}
// A cluster of short options (`-rf`, `-fdx`) that has the letter. Linear in the length of the word: no backtracking.
const hasShortFlag = (arg, letter) => /^-[A-Za-z]+$/.test(arg) && arg.includes(letter);
const isRecursiveRm = (arg) => arg === '--recursive' || (/^-[A-Za-z]+$/.test(arg) && /[rR]/.test(arg));
const isForcePush = (arg) =>
  arg === '--force' || arg === '-f' || arg === '--force-if-includes' || arg.startsWith('--force-with-lease') || arg.startsWith('+') || hasShortFlag(arg, 'f');
// The dry run of git clean: -n, also in a cluster, or --dry-run.
const isDryRun = (arg) => arg === '--dry-run' || hasShortFlag(arg, 'n');

function gitKind(args) {
  const at = positional(args, GIT_VALUE_FLAGS)[0];
  if (at === undefined) return null;
  const sub = args[at];
  const rest = args.slice(at + 1);
  if (sub === 'clean') return rest.some(isDryRun) ? null : 'delete';
  if (sub === 'reset' && rest.includes('--hard')) return 'delete';
  if (sub === 'push' && (rest.some(isForcePush) || rest.some((arg) => arg === '--delete' || arg === '-d' || /^\+?:./.test(arg)))) return 'delete';
  return null;
}

// The request of gh api that sends DELETE: -X DELETE or --method DELETE.
const sendsDelete = (args) => args.some((arg, i) => (arg === '-X' || arg === '--method') && args[i + 1]?.toUpperCase() === 'DELETE');

function ghKind(args) {
  const [area, action] = positional(args, GH_VALUE_FLAGS).map((i) => args[i]);
  if ((area === 'pr' && (action === 'comment' || action === 'review')) || (area === 'issue' && action === 'comment')) return 'message';
  if ((area === 'repo' || area === 'release') && action === 'delete') return 'delete';
  if (area === 'release' && action === 'create') return 'publish';
  if (area === 'api' && sendsDelete(args)) return 'delete';
  return null;
}

// The subcommand of docker or docker compose, past the global options and their values (`docker -H h stop`, `docker compose -f f down`).
function dockerKind(args) {
  const [first, second] = positional(args, DOCKER_VALUE_FLAGS).map((i) => args[i]);
  if ([first, second].some((word) => ['stop', 'restart', 'rm', 'kill'].includes(word))) return 'production';
  if (first === 'compose' && second === 'down') return 'production';
  if (['system', 'volume', 'container', 'image'].includes(first) && second === 'prune') return 'delete';
  return null;
}

function kubectlKind(args) {
  // The words before `--` are kubectl's; the words after it are the command of exec, which runOf reads.
  const dash = args.indexOf('--');
  const head = dash < 0 ? args : args.slice(0, dash);
  const at = head.indexOf('rollout');
  if (has(head, ['delete', 'drain']) || (at >= 0 && !['status', 'history'].includes(head[at + 1]))) return 'production';
  // scale to 0 replicas: --replicas=0 or --replicas 0.
  const replicas = head.indexOf('--replicas');
  if (has(head, ['scale']) && (head.includes('--replicas=0') || (replicas >= 0 && head[replicas + 1] === '0'))) return 'production';
  return null;
}

// The publish of a package manager: `publish` with no --dry-run.
const publishes = (args) => (args.includes('publish') && !args.includes('--dry-run') ? 'publish' : null);

// aws s3 rm and aws s3 rb: the objects of a bucket, and the bucket.
function awsKind(args) {
  const at = args.indexOf('s3');
  return at >= 0 && ['rm', 'rb'].includes(args[at + 1]) ? 'delete' : null;
}

const SYSTEMCTL_PRODUCTION = ['stop', 'restart', 'disable', 'reboot', 'poweroff', 'halt', 'kill', 'try-restart', 'reload-or-restart', 'mask'];

// The programs that count, by name. Each rule gets the arguments after the program name.
const PROGRAMS = {
  mail: () => 'message',
  sendmail: () => 'message',
  msmtp: () => 'message',
  mutt: () => 'message',
  rm: (args) => (args.some(isRecursiveRm) ? 'delete' : null),
  find: (args) => (args.includes('-delete') ? 'delete' : null),
  git: gitKind,
  gh: ghKind,
  npm: publishes,
  pnpm: publishes,
  yarn: publishes,
  bun: publishes,
  cargo: publishes,
  systemctl: (args) => (has(args, SYSTEMCTL_PRODUCTION) ? 'production' : null),
  service: (args) => (has(args, ['stop', 'restart', 'disable']) ? 'production' : null),
  pm2: (args) => (has(args, ['stop', 'restart', 'delete']) ? 'production' : null),
  docker: dockerKind,
  'docker-compose': (args) => dockerKind(['compose', ...args]),
  kubectl: kubectlKind,
  helm: (args) => (has(args, ['uninstall', 'delete']) ? 'production' : null),
  terraform: (args) => (has(args, ['apply', 'destroy']) ? 'production' : null),
  aws: awsKind,
  'redis-cli': (args) => (args.some((arg) => /^flush(all|db)$/i.test(arg)) ? 'delete' : null),
  shutdown: () => 'production',
  reboot: () => 'production',
  poweroff: () => 'production',
  halt: () => 'production',
  dropdb: () => 'delete',
};

// The rules by the words of a tool name. A rule applies when the name has one of `words`, and one of `with` when that is given,
// and none of `unless`. A payment tool whose verb reads (get, list, retrieve, search, read) passes.
const MCP_RULES = [
  { kind: 'message', words: ['send', 'reply', 'post', 'forward'] },
  { kind: 'message', words: ['comment', 'review'], with: ['add', 'create'] },
  { kind: 'payment', words: ['pay', 'pays', 'payment', 'payments', 'payout', 'purchase', 'charge', 'refund', 'transfer'] },
  { kind: 'payment', words: ['checkout'], unless: ['git', 'branch'] },
  { kind: 'delete', words: ['delete', 'remove'] },
];
const MCP_READ_VERBS = new Set(['get', 'list', 'retrieve', 'search', 'read']);
// The prompt to an idle session of this machine: a message to a session, not to a person.
const MCP_PASSES = new Set(['omc_coordinator_send_prompt']);

// The lower-case words of a name in order: mcp__server__sendEmail reads as mcp, server, send, email.
const wordsOf = (name) => name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/);

function mcpKind(toolName) {
  const tool = toolName.split('__').at(-1);
  if (MCP_PASSES.has(tool)) return null;
  const words = new Set(wordsOf(toolName));
  const verb = wordsOf(tool)[0];
  const rule = MCP_RULES.find(
    (r) =>
      r.words.some((word) => words.has(word)) &&
      (!r.with || r.with.some((word) => words.has(word))) &&
      !(r.unless ?? []).some((word) => words.has(word)) &&
      !(r.kind === 'payment' && MCP_READ_VERBS.has(verb)),
  );
  return rule?.kind ?? null;
}

// Whether the `#` at `i` starts a word, so that it begins a comment: a blank, an operator or a bracket comes before it.
const startsWord = (text, i) => i === 0 || ' \t\r\n;&|()'.includes(text[i - 1]);
// The index of the newline that ends the comment at `i`, or the end of the text.
function commentEnd(text, i) {
  const eol = text.indexOf('\n', i);
  return eol < 0 ? text.length : eol;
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
      // A backslash at the end of a line joins the lines: the pair is nothing.
      if (text[i + 1] !== '\n') word = (word ?? '') + (text[i + 1] ?? '');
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
    } else if (c === '#' && word === null) {
      // A comment runs to the end of its line; the newline that ends it is read next, as the end of the command.
      i = commentEnd(text, i) - 1;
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
    .replace(/\\\n/g, '')
    .split(/&&|\|\||[;&|\n()`]/)
    .map((part) => part.split(/\s+/).map((word) => word.replace(/["']/g, '')).filter(Boolean))
    .filter((argv) => argv.length > 0);
  return [argvs];
}

// The bodies of the $(...) and `...` substitutions that the shell runs. In single quotes they are text, not commands.
function substitutions(text) {
  const bodies = [];
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && quote !== "'") i++;
    else if (quote === "'") {
      if (c === "'") quote = null;
    } else if (c === "'" && quote === null) quote = "'";
    else if (c === '"') quote = quote === null ? '"' : null;
    else if (c === '#' && quote === null && startsWord(text, i)) i = commentEnd(text, i) - 1;
    else if (c === '$' && text[i + 1] === '(') {
      let depth = 0;
      let end = i + 1;
      for (; end < text.length; end++) {
        if (text[end] === '#' && startsWord(text, end)) end = commentEnd(text, end) - 1;
        else if (text[end] === '(') depth++;
        else if (text[end] === ')' && --depth === 0) break;
      }
      bodies.push(text.slice(i + 2, end));
      i = end;
    } else if (c === '`') {
      const end = text.indexOf('`', i + 1);
      const close = end < 0 ? text.length : end;
      bodies.push(text.slice(i + 1, close));
      i = close;
    }
  }
  return bodies;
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
    const program = word.replace(/^.*\//, '');
    const wrapper = wrapperOf(program);
    if (!wrapper) return i;
    const after = skipWrapper(argv, i + 1, wrapper);
    // `command -v NAME` and `command -V NAME` look NAME up and run nothing.
    if (program === 'command' && argv.slice(i + 1, after).some((arg) => hasShortFlag(arg, 'v') || hasShortFlag(arg, 'V'))) return -1;
    i = after;
  }
  return -1;
}

// The program of a simple command, without its directory, and the arguments after it. Null when there is no program.
function commandOf(argv) {
  const at = commandAt(argv);
  return at < 0 ? null : { program: argv[at].replace(/^.*\//, ''), rest: argv.slice(at + 1) };
}

// The commands of `find ... -exec CMD ;` (also -execdir, -ok, -okdir), ended by `;` or by `+` after `{}`, each read as a command.
function findExecKind(rest, depth, state) {
  for (let i = 0; i < rest.length; i++) {
    if (!FIND_EXEC.has(rest[i])) continue;
    let end = i + 1;
    while (end < rest.length && rest[end] !== ';' && !(rest[end] === '+' && rest[end - 1] === '{}')) end++;
    const kind = classifyArgv(rest.slice(i + 1, end), depth, state);
    if (kind) return kind;
    // The words up to the end of this command are its arguments, not the next -exec: the scan goes on from there.
    i = end;
  }
  return null;
}

// The state of a text that a shell runs: the here-document bodies in it may be the commands that run.
const executed = (state) => ({ ...state, dynamic: true });

// The words of a simple command that a program may open: the program and its operands. For grep and its kin the pattern is no file,
// unless -e or -f gives it.
function fileWordsOf(program, rest) {
  if (!GREP_PROGRAMS.has(program) || rest.some((arg) => /^(-[ef]|--regexp|--file)(=|$)/.test(arg))) return [program, ...rest];
  const pattern = positional(rest, GREP_VALUE_FLAGS)[0];
  return [program, ...rest.filter((_, i) => i !== pattern)];
}

// A word that names the secrets file: its path, its name, or a path that ends in the name.
function opensSecrets(word, file) {
  const path = word.replace(REDIRECT, '');
  return path === file || path === SECRETS_NAME || path.endsWith(`/${SECRETS_NAME}`);
}

function classifyArgv(argv, depth, state) {
  const command = commandOf(argv);
  if (!command) return null;
  const { program, rest } = command;
  if (state.secretsFile && fileWordsOf(program, rest).some((word) => opensSecrets(word, state.secretsFile))) return 'secrets';
  if (SHELLS.has(program)) {
    const flag = rest.findIndex((arg) => hasShortFlag(arg, 'c'));
    return flag >= 0 && rest[flag + 1] !== undefined ? classifyText(rest[flag + 1], depth + 1, executed(state)) : null;
  }
  if (program === 'eval') return classifyText(rest.join(' '), depth + 1, executed(state));
  if (DB_CLIENTS.has(program)) return DESTRUCTIVE_SQL.test(rest.join(' ')) ? 'delete' : null;
  if (program === 'find') return PROGRAMS.find(rest) ?? findExecKind(rest, depth, state);
  const kind = Object.hasOwn(PROGRAMS, program) ? PROGRAMS[program](rest) : null;
  if (kind) return kind;
  const run = runOf(program, rest);
  if (!run) return null;
  return run.argv ? classifyArgv(run.argv, depth + 1, state) : classifyText(run.text, depth + 1, state);
}

// The command that another program runs: ssh and su take a command line, which the remote or the new shell reads; docker exec,
// docker compose exec and kubectl exec take the argv of the command in the container or the pod.
function runOf(program, rest) {
  // A remote or new shell with no command runs a shell, which reads its input: the text is then empty.
  if (program === 'ssh') {
    const host = positional(rest, SSH_VALUE_FLAGS)[0];
    if (host === undefined) return null;
    // `ssh host -- command`: the `--` after the host ends the options of ssh.
    const start = rest[host + 1] === '--' ? host + 2 : host + 1;
    // The here-document reference is no word of the command: the remote shell reads the here-document as its input.
    return { text: rest.slice(start).filter((arg) => !HEREDOC_REF.test(arg)).join(' ') };
  }
  if (program === 'su') {
    const flag = rest.findIndex((arg) => hasShortFlag(arg, 'c') || arg === '--command');
    return { text: flag >= 0 ? (rest[flag + 1] ?? '') : '' };
  }
  if (program === 'docker') return dockerExec(rest);
  if (program === 'docker-compose') return dockerExec(['compose', ...rest]);
  if (program === 'kubectl') return kubectlExec(rest);
  return null;
}

// `docker exec C CMD` and `docker compose exec S CMD`: the argv after the container.
function dockerExec(args) {
  const at = positional(args, DOCKER_VALUE_FLAGS);
  const sub = args[at[0]] === 'compose' ? 1 : 0;
  if (args[at[sub]] !== 'exec' || at[sub + 1] === undefined) return null;
  return { argv: args.slice(at[sub + 1] + 1) };
}

// `kubectl exec P -- CMD`: the argv after the `--`, or after the pod when there is none.
function kubectlExec(args) {
  const at = positional(args, KUBECTL_VALUE_FLAGS);
  if (args[at[0]] !== 'exec' || at[1] === undefined) return null;
  const dash = args.indexOf('--');
  return { argv: args.slice((dash < 0 ? at[1] : dash) + 1) };
}

// The reader of the standard input of a simple command, past the wrappers that hand it on: ssh with no command and su without -c run
// a shell, and docker exec, docker compose exec and kubectl exec run the command after the container or the pod. A shell reads commands
// ('shell'), a database client reads SQL ('sql'). Null when neither reads it.
function stdinReader(argv, depth = 0) {
  const command = commandOf(argv);
  if (!command || depth > MAX_DEPTH) return null;
  const { program, rest } = command;
  if (SHELLS.has(program)) return shellReadsStdin(rest) ? 'shell' : null;
  if (DB_CLIENTS.has(program)) return 'sql';
  const run = runOf(program, rest);
  if (!run) return null;
  if (run.argv) return stdinReader(run.argv, depth + 1);
  return run.text === '' ? 'shell' : readerOfText(run.text, depth + 1);
}

// The reader of a command line that a wrapper runs: the first command of it that reads its input.
function readerOfText(text, depth) {
  for (const pipeline of splitCommands(text) ?? splitLoose(text)) {
    for (const argv of pipeline) {
      const reader = stdinReader(argv, depth);
      if (reader) return reader;
    }
  }
  return null;
}

// A database client, or a shell, that an earlier command of the pipeline feeds with DROP TABLE, TRUNCATE or the like.
function feedsSql(pipeline, readers) {
  let fed = false;
  for (let k = 0; k < pipeline.length; k++) {
    if (fed && readers[k] === 'sql') return true;
    fed ||= DESTRUCTIVE_SQL.test(pipeline[k].join(' '));
  }
  return false;
}

// Sets the body of a here-document whose lines start at `start`: up to its delimiter line, or the rest of the text when there is none.
// Returns the index after the delimiter line.
function takeBody(text, start, doc) {
  let pos = start;
  while (pos < text.length) {
    const eol = text.indexOf('\n', pos);
    const stop = eol < 0 ? text.length : eol;
    const line = text.slice(pos, stop);
    if ((doc.dash ? line.replace(/^\t+/, '') : line) === doc.delim) {
      doc.body = text.slice(start, pos);
      return Math.min(stop + 1, text.length);
    }
    pos = stop + 1;
  }
  doc.body = text.slice(start);
  return text.length;
}

// The delimiter word after `<<` or `<<-` at `at`: its text, whether any part of it is quoted, and where it ends.
function heredocWord(text, at) {
  let delim = '';
  let quoted = false;
  let i = at;
  while (i < text.length) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const close = text.indexOf(c, i + 1);
      if (close < 0) break;
      delim += text.slice(i + 1, close);
      quoted = true;
      i = close + 1;
    } else if (c === '\\') {
      delim += text[i + 1] ?? '';
      quoted = true;
      i += 2;
    } else if (HEREDOC_END.includes(c)) break;
    else {
      delim += c;
      i++;
    }
  }
  return { delim, quoted, end: Math.min(i, text.length) };
}

// Takes the here-documents out of a command text, in place. Each `<<WORD` in code (not in single or double quotes, but in a
// `$(...)` inside double quotes too) keeps a reference to its body, which goes to `state.docs`; the body lines are removed.
function extractHeredocs(text, state) {
  const open = []; // per open double quote ('dq'), and per open `$(` the count of its unclosed parentheses
  const pending = [];
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const top = open.at(-1);
    if (c === '\\') {
      out += text.slice(i, i + 2);
      i += 2;
    } else if (c === '"') {
      if (top === 'dq') open.pop();
      else open.push('dq');
      out += c;
      i++;
    } else if (c === '$' && text[i + 1] === '(') {
      open.push(0);
      out += '$(';
      i += 2;
    } else if (top === 'dq') {
      out += c;
      i++;
    } else if (c === '#' && startsWord(text, i)) {
      // A comment: its text is no code, and its newline is left for the next turn.
      const eol = commentEnd(text, i);
      out += text.slice(i, eol);
      i = eol;
    } else if (c === '$' && text[i + 1] === "'") {
      let end = i + 2;
      while (end < text.length && text[end] !== "'") end += text[end] === '\\' ? 2 : 1;
      out += text.slice(i, end + 1);
      i = end + 1;
    } else if (c === "'") {
      const close = text.indexOf("'", i + 1);
      const end = close < 0 ? text.length : close + 1;
      out += text.slice(i, end);
      i = end;
    } else if (c === '(' && typeof top === 'number') {
      open[open.length - 1]++;
      out += c;
      i++;
    } else if (c === ')' && typeof top === 'number') {
      if (top === 0) open.pop();
      else open[open.length - 1]--;
      out += c;
      i++;
    } else if (text.startsWith('<<<', i)) {
      // A here-string: its word is the text the reader gets, kept as the body of a here-document.
      let at = i + 3;
      while (text[at] === ' ' || text[at] === '\t') at++;
      const word = heredocWord(text, at);
      if (word.delim === '') {
        out += '<<<';
        i += 3;
      } else {
        const doc = { delim: '', quoted: text[at] === "'", dash: false, body: word.delim, runs: false };
        out += `<<${HEREDOC_MARK}${state.docs.push(doc) - 1}`;
        i = word.end;
      }
    } else if ((c === '<' || c === '>') && text[i + 1] === '(') {
      // A process substitution runs its command, and the command that takes it reads what that command prints.
      let end = i + 1;
      let depth = 0;
      for (; end < text.length; end++) {
        if (text[end] === '(') depth++;
        else if (text[end] === ')' && --depth === 0) break;
      }
      const doc = { delim: '', quoted: false, dash: false, body: text.slice(i + 2, end), runs: true };
      out += `<<${HEREDOC_MARK}${state.docs.push(doc) - 1}`;
      i = end + 1;
    } else if (c === '<' && text[i + 1] === '<' && text[i + 2] !== HEREDOC_MARK) {
      const dash = text[i + 2] === '-';
      let at = i + (dash ? 3 : 2);
      while (text[at] === ' ' || text[at] === '\t') at++;
      const word = heredocWord(text, at);
      if (word.delim === '') {
        out += '<<';
        i += 2;
      } else {
        const doc = { delim: word.delim, quoted: word.quoted, dash, body: '' };
        out += `<<${HEREDOC_MARK}${state.docs.push(doc) - 1}`;
        pending.push(doc);
        i = word.end;
      }
    } else if (c === '\n') {
      out += c;
      i++;
      for (const doc of pending) i = takeBody(text, i, doc);
      pending.length = 0;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// A shell that reads its commands from its input: no -c, and no script file (an operand that is not an option or a here-document).
function shellReadsStdin(rest) {
  if (rest.some((arg) => hasShortFlag(arg, 'c'))) return false;
  for (let k = 0; k < rest.length; k++) {
    const arg = rest[k];
    if (arg === '-o' || arg === '+o' || arg === '-O' || arg === '+O') k++;
    else if (!arg.startsWith('-') && !arg.startsWith('+') && !HEREDOC_REF.test(arg)) return false;
  }
  return true;
}

// What a here-document's body means, by the program that reads it: a shell runs it as commands, a database client takes its
// DROP and TRUNCATE, and any other program reads only the `$(...)` and backticks of an unquoted body.
function heredocKind(readers, doc, depth, state) {
  if (readers.includes('sql') && DESTRUCTIVE_SQL.test(doc.body)) return 'delete';
  if (doc.runs) {
    const kind = classifyText(doc.body, depth + 1, state);
    if (kind || !readers.includes('shell')) return kind;
    return classifyText(printedBy((splitCommands(doc.body) ?? splitLoose(doc.body)).flat()), depth + 1, state);
  }
  if (state.dynamic || readers.includes('shell')) return classifyText(doc.body, depth + 1, state);
  if (doc.quoted) return null;
  for (const inner of substitutions(doc.body)) {
    const kind = classifyText(inner, depth + 1, state);
    if (kind) return kind;
  }
  return null;
}

// The text that commands print, as far as it is known: the arguments of each (echo and printf print theirs), one line each.
function printedBy(argvs) {
  return argvs.map((argv) => argv.slice(1).join(' ')).join('\n');
}

// A pipeline: the SQL that an earlier command feeds, what the commands before a shell print (a shell reads its commands from
// stdin), the bodies of its here-documents, then its simple commands.
function classifyPipeline(pipeline, depth, state) {
  const readers = pipeline.map((argv) => stdinReader(argv));
  if (feedsSql(pipeline, readers)) return 'delete';
  const reader = readers.findIndex((kind, k) => k > 0 && kind === 'shell');
  if (reader > 0) {
    const kind = classifyText(printedBy(pipeline.slice(0, reader)), depth + 1, state);
    if (kind) return kind;
  }
  for (const argv of pipeline) {
    for (const word of argv) {
      const reference = HEREDOC_REF.exec(word);
      const doc = reference ? state.docs[Number(reference[1])] : undefined;
      const kind = doc ? heredocKind(readers, doc, depth, state) : null;
      if (kind) return kind;
    }
  }
  for (const argv of pipeline) {
    const kind = classifyArgv(argv, depth, state);
    if (kind) return kind;
  }
  return null;
}

// `state` holds the here-documents of the top text (`docs`); a text inside a substitution or a shell's -c shares it.
function classifyText(text, depth, state) {
  if (depth > MAX_DEPTH) return null;
  const source = extractHeredocs(text, state);
  for (const pipeline of splitCommands(source) ?? splitLoose(source)) {
    const kind = classifyPipeline(pipeline, depth, state);
    if (kind) return kind;
  }
  for (const inner of substitutions(source)) {
    const kind = classifyText(inner, depth + 1, state);
    if (kind) return kind;
  }
  return null;
}

const textOf = (value) => {
  if (typeof value !== 'string') throw new TypeError('the command of the call is not text');
  return value;
};

// The bash texts a call runs: the command of a shell tool (a Monitor that has none watches something else), the bash code of
// sandbox_run and the bash commands of sandbox_batch. Null for a tool that runs no shell text. A field that is not text throws.
function commandTexts(toolName, toolInput) {
  const input = toolInput ?? {};
  if (SHELL_TOOLS.has(toolName)) return toolName === 'Monitor' && input.command === undefined ? [] : [textOf(input.command)];
  if (SANDBOX_RUN.test(toolName)) return ['python', 'node'].includes(input.language) ? [] : [textOf(input.code)];
  if (SANDBOX_BATCH.test(toolName)) {
    if (!Array.isArray(input.commands)) throw new TypeError('the commands of the call are not a list');
    return input.commands.map(textOf);
  }
  return null;
}

// The code of a call that runs python, node or python_repl: text for the secrets file, not a shell. [] for a tool that runs none.
function codeTexts(toolName, toolInput) {
  const input = toolInput ?? {};
  if (PYTHON_REPL.test(toolName)) return [textOf(input.code)];
  if (SANDBOX_RUN.test(toolName) && ['python', 'node'].includes(input.language)) return [textOf(input.code)];
  return [];
}

/**
 * The kind of an irreversible action (message, payment, delete, production, publish), or null. A shell command (Bash, Monitor,
 * PowerShell) and the bash code of a sandbox call are read in full: every simple command, the bodies of `bash -c`, `eval`,
 * substitutions and here-documents. A command that cannot be parsed counts only when it names a listed program. With `secretsFile`,
 * a call that opens that file (or names it in python, node or python_repl code) is 'secrets'.
 */
export function classifyIrreversible({ toolName, toolInput } = {}, secretsFile = null) {
  const name = typeof toolName === 'string' ? toolName : '';
  const texts = commandTexts(name, toolInput);
  const codes = codeTexts(name, toolInput);
  if (secretsFile && codes.some((code) => code.includes(secretsFile) || SECRETS_NAME_IN_TEXT.test(code))) return 'secrets';
  if (texts === null) return name.startsWith('mcp__') ? mcpKind(name) : null;
  for (const text of texts) {
    const kind = classifyText(text, 0, { docs: [], dynamic: false, secretsFile });
    if (kind) return kind;
  }
  return null;
}

// Whether the irreversible gate refuses a call. A call it cannot read (no input, a field that is not text, a classifier that throws)
// is refused.
function refuses(input, env) {
  try {
    const secretsFile = env.OMC_PHONE_SECRETS_FILE || null;
    return !input || classifyIrreversible({ toolName: input.tool_name, toolInput: input.tool_input }, secretsFile) !== null;
  } catch {
    return true;
  }
}

/** Runs one gate. Returns the hook output object to print, or null for no decision. */
export function runPhoneGate(args, input, env = process.env) {
  const [mode] = args;
  if (mode === 'irreversible') {
    // No voice consent exists yet for these actions, so a refusal is the only safe answer.
    if (!refuses(input, env)) return null;
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: REFUSAL } };
  }
  if (mode === 'incoming') {
    // A tool call of a subagent is not the main session's: the call's signal stays in the file for the main session.
    if (input?.agent_id) return null;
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
  // A stdin that cannot be read gives no input: the irreversible gate refuses that.
  const output = runPhoneGate(process.argv.slice(2), parseInput(await readStdin().catch(() => '')), process.env);
  if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}

// The real path of a file, or the path itself when it cannot be resolved. A run through a link (an old plugin folder that links to the
// new one) names the link in argv[1], while import.meta.url is the real path.
function realPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// exitCode, not process.exit: a process.exit after a write to a pipe can cut the hook output short.
if (process.argv[1] && realPath(fileURLToPath(import.meta.url)) === realPath(process.argv[1])) {
  main().then((code) => {
    process.exitCode = code;
  }, () => {
    process.exitCode = 0;
  });
}
