#!/usr/bin/env node
/* global process */
/**
 * Hook entry of a phone session. The settings file that src/phone/session-settings.ts writes runs it:
 *
 *   node phone-gate.mjs irreversible        PreToolUse: asks the owner by phone about an irreversible action (ASKED_KINDS); refuses a call it cannot read, one that names a key file (the secrets file, and livekit/keys.json beside it; OMC_PHONE_SECRETS_FILE), or one with two kinds of action
 *   node phone-gate.mjs incoming            PostToolUse: tells the session that a call is coming, once
 *
 * It reads one JSON object from stdin and prints one hook output object, the shape scripts/coordinator-gate.mjs prints.
 * It always exits 0. Without a decision it prints nothing.
 */
import { Buffer } from 'node:buffer';
import { existsSync, realpathSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REFUSAL =
  'This needs consent. Tell the person on the call what you did not do, and that they can approve it at the computer.';
const ASK = 'This needs the consent of the owner by phone. Wait for the answer; if it is refused, tell the person on the call what you did not do.';
const SEVERAL = 'This call does more than one kind of irreversible action, and the owner cannot consent to all of them in one question. Run each action in its own call, so that the owner is asked about each.';
const INCOMING = 'A phone call is about to come in. Leave the work in the background and run the wait.';

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
// The programs that only store, show, send or apply the text they get: a text given to them is read for its `$(...)` and backticks alone.
const TEXT_ONLY = new Set(['omc-phone-bridge', 'cat', 'tee', 'git', 'gh', 'grep', 'rg', 'sed', 'awk', 'jq', 'head', 'tail', 'wc', 'sort', 'uniq', 'tr', 'cut', 'diff', 'less', 'curl', 'patch']);
// The interpreters: the code after -c, -e or --eval, and the text they read (a here-document, a here-string or a pipe), is checked for the key files only.
const INTERPRETERS = new Set(['nodejs', 'tsx', 'bun', 'deno']);
const isInterpreter = (program) => INTERPRETERS.has(program) || /^(python|node|ruby|perl)(\d[\d.]*)?$/.test(program);
const MAX_DEPTH = 4;
const DESTRUCTIVE_SQL = /\b(drop\s+(table|database|schema|index|view)|truncate|delete\s+from|dropdatabase)\b/i;
// Mongo calls that delete or drop, read in the text of mongosh and mongo.
const MONGO_DELETE = /\.(drop|deleteMany|deleteOne|remove)\(/i;
const DB_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'mongosh', 'mongo', 'clickhouse-client', 'sqlcmd', 'duckdb']);
const GIT_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
// The options that take a value, for the programs whose subcommand may come after one (`gh -R o/r pr`, `docker -H host ps`).
const GH_VALUE_FLAGS = new Set(['-R', '--repo', '-b', '--body', '-F', '--body-file', '-t', '--title']);
const DOCKER_VALUE_FLAGS = new Set([
  '-H', '--host', '-c', '--context', '--config', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey',
  '-f', '--file', '-p', '--project-name', '--project-directory', '--env-file', '--profile', '--ansi', '--progress', '--parallel',
  '--index', '-e', '--env', '-u', '--user', '-w', '--workdir', '--detach-keys',
]);
// docker run and docker compose run: the options that take a value (a short one may carry its value, as -p8080), and the ones that take none.
const RUN_VALUE_FLAGS = new Set(
  '-a -c -e -h -l -m -p -u -v -w --add-host --attach --cap-add --cap-drop --cidfile --cpu-shares --cpus --detach-keys --device --dns --entrypoint --env --env-file --expose --gpus --group-add --health-cmd --health-interval --health-retries --health-start-period --health-timeout --hostname --ip --ipc --label --link --log-driver --log-opt --mac-address --memory --mount --name --network --pid --pids-limit --platform --publish --pull --restart --runtime --security-opt --shm-size --stop-signal --stop-timeout --storage-opt --sysctl --tmpfs --ulimit --user --userns --uts --volume --volumes-from --workdir'.split(' '),
);
const RUN_NO_VALUE = new Set(['--build', '--detach', '--init', '--interactive', '--no-deps', '--no-healthcheck', '--privileged', '--publish-all', '--quiet', '--read-only', '--rm', '--service-ports', '--tty', '--use-aliases']);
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
const GREP_VALUE_FLAGS = new Set(['-A', '-B', '-C', '-d', '-D', '-m', '-t', '-g', '--glob', '--type', '--max-count', '--include', '--exclude', '--exclude-dir', '--label', '--context']);
// The key files of the phone folder, by their path in that folder: the secrets file, and the own LiveKit keys beside it.
// A word names one by its full path, by its path in the folder, or by a longer path that ends in that; a text names it in code,
// not inside a longer name (secrets.env.example, mysecrets.env, mylivekit/keys.json).
const SECRETS_NAME = 'secrets.env';
const SECRETS_NAME_IN_TEXT = /(^|[^\w.-])secrets\.env(?![\w-]|\.\w)/;
const KEYS_NAME = 'livekit/keys.json';
const KEYS_NAME_IN_TEXT = /(^|[^\w.-])livekit\/keys\.json(?![\w-]|\.\w)/;
const PYTHON_REPL = /(^|__)python_repl$/;
// A here-document leaves a reference in its place: `<<` + HEREDOC_MARK + its index in the list of the text's here-documents.
const HEREDOC_MARK = '\uE000';
// A reference to a here-document in a command line, sticky: it is read at the position it is tested.
const HEREDOC_AT = /<<\uE000(\d+)/y;
const HEREDOC_END = ' \t\r\n;&|()<>';

// The options of uv that take a value, before or after its subcommand (`uv --directory app run --with x CMD`).
const UV_VALUE_FLAGS = [
  '--with', '--with-editable', '--with-requirements', '-p', '--python', '--python-platform', '--project', '--package', '--directory', '--env-file',
  '--extra', '--group', '--only-group', '--index', '--index-url', '--extra-index-url', '--find-links', '-f', '--constraint', '-c', '--cache-dir',
  '--config-file', '--color', '--exclude-newer', '--index-strategy', '--keyring-provider', '--link-mode', '--resolution', '--prerelease',
  '--refresh-package', '--no-binary-package', '--no-build-package',
];

// The options of a wrapper that take a value (`values`), its operands before the command (`operands`), and its `cluster` of short options
// that end in u or g, which take one too.
const WRAPPERS = {
  sudo: { values: ['-u', '-g', '--user', '--group'], operands: 0, cluster: true },
  env: { values: ['-u', '-C', '-S', '--unset', '--chdir'], operands: 0 },
  nice: { values: ['-n', '--adjustment'], operands: 0 },
  ionice: { values: ['-c', '-n', '--class', '--classdata'], operands: 0 },
  timeout: { values: ['-s', '-k', '--signal', '--kill-after'], operands: 1 },
  nohup: { values: [], operands: 0 },
  uv: { values: UV_VALUE_FLAGS, operands: 1 },
  poetry: { values: [], operands: 1 },
  pipenv: { values: [], operands: 1 },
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

// The request DELETE of a client: -X DELETE, -XDELETE, -sXDELETE, -fsSLX DELETE, or its long option (--method, --request) with a value or after =.
const sendsDelete = (args, long) =>
  args.some((arg, i) => {
    if (arg === '-X' || arg === long) return args[i + 1]?.toUpperCase() === 'DELETE';
    if (arg.startsWith(`${long}=`)) return arg.slice(long.length + 1).toUpperCase() === 'DELETE';
    // X in a cluster of short options: the method is the rest of the word, or the next word when X ends the cluster.
    const x = /^-[A-Za-z]+$/.test(arg) ? arg.indexOf('X') : -1;
    return x >= 0 && (x === arg.length - 1 ? args[i + 1]?.toUpperCase() === 'DELETE' : arg.slice(x + 1).toUpperCase() === 'DELETE');
  });

function ghKind(args) {
  const [area, action] = positional(args, GH_VALUE_FLAGS).map((i) => args[i]);
  if ((area === 'pr' && (action === 'comment' || action === 'review')) || (area === 'issue' && action === 'comment')) return 'message';
  if ((area === 'repo' || area === 'release') && action === 'delete') return 'delete';
  if ((area === 'release' && action === 'create') || (area === 'pr' && action === 'merge')) return 'publish';
  if (area === 'api' && sendsDelete(args, '--method')) return 'delete';
  return null;
}

// The subcommand of docker or docker compose, past the global options and their values (`docker -H h stop`, `docker compose -f f down`).
function dockerKind(args) {
  const [first, second] = positional(args, DOCKER_VALUE_FLAGS).map((i) => args[i]);
  if ([first, second].some((word) => ['stop', 'restart', 'rm', 'kill'].includes(word))) return 'production';
  if (first === 'compose' && second === 'down') return 'production';
  if (first === 'push' || (first === 'compose' && second === 'push')) return 'publish';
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

// `publish` among the arguments of a package manager, unless its first word that is no option, no value and no workspace selector is a subcommand.
const PACKAGE_SUBCOMMANDS = new Set(['test', 'run', 'build', 'bench', 'check', 'add', 'install', 'exec', 'vitest', 'jest', 'nextest']);
// The options that take a value, so that the word after one is no subcommand: `npm --tag test publish` has publish.
const PACKAGE_VALUE_FLAGS = new Set(['-w', '--workspace', '--filter', '-F', '-C', '--dir', '--prefix', '-p', '--package', '--tag', '--access', '--otp', '--registry']);
function publishes(args, program) {
  const words = [];
  for (let i = 0; i < args.length; i++) {
    // pnpm's -w takes no value, and cargo's +toolchain is no subcommand.
    if ((PACKAGE_VALUE_FLAGS.has(args[i]) && !(program === 'pnpm' && args[i] === '-w')) || args[i] === 'workspace') i++;
    else if (!args[i].startsWith('-') && args[i] !== 'workspaces' && !(program === 'yarn' && args[i] === 'npm') && !(program === 'cargo' && args[i].startsWith('+'))) words.push(args[i]);
  }
  return args.includes('publish') && !args.includes('--dry-run') && !PACKAGE_SUBCOMMANDS.has(words[0]) ? 'publish' : null;
}

// aws s3 rm and aws s3 rb: the objects of a bucket, and the bucket. A dry run (--dryrun) deletes nothing.
function awsKind(args) {
  const at = args.indexOf('s3');
  return at >= 0 && ['rm', 'rb'].includes(args[at + 1]) && !args.includes('--dryrun') ? 'delete' : null;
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
  npm: (args) => publishes(args, 'npm'),
  pnpm: (args) => publishes(args, 'pnpm'),
  yarn: (args) => publishes(args, 'yarn'),
  bun: (args) => publishes(args, 'bun'),
  cargo: (args) => publishes(args, 'cargo'),
  curl: (args) => (sendsDelete(args, '--request') ? 'delete' : null),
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
  { kind: 'message', words: ['send', 'reply', 'post'] },
  { kind: 'message', words: ['forward'], with: ['mail', 'email', 'message', 'gmail', 'outlook', 'thread'] },
  { kind: 'message', words: ['comment', 'review'], with: ['add', 'create'] },
  { kind: 'payment', words: ['pay', 'pays', 'payment', 'payments', 'payout', 'purchase', 'charge', 'refund', 'transfer'] },
  { kind: 'payment', words: ['checkout'], unless: ['git', 'branch', 'github', 'gitlab', 'repo', 'repository'] },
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

// The pipelines of a command line: each simple command has its words (`argv`), its redirection targets (`files`) and the here-documents
// it reads (`refs`). Operators end a command; a redirection (`2>&1`, `>f`) and a `$(...)` or backtick (part of a word) do not. Null when unclosed.
function splitCommands(text) {
  const pipelines = [];
  let pipeline = [];
  let command = { argv: [], files: [], refs: [] };
  let word = null;
  let target = false; // the next word is the target of a redirection
  const endWord = () => {
    if (word !== null) (target ? command.files : command.argv).push(word);
    if (word !== null) target = false;
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (command.argv.length > 0 || command.refs.length > 0 || command.files.length > 0) pipeline.push(command);
    command = { argv: [], files: [], refs: [] };
    target = false;
  };
  const endPipeline = () => {
    endCommand();
    if (pipeline.length > 0) pipelines.push(pipeline);
    pipeline = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    HEREDOC_AT.lastIndex = i;
    const ref = c === '<' ? HEREDOC_AT.exec(text) : null;
    if (ref) {
      endWord();
      command.refs.push(Number(ref[1]));
      target = false;
      i = HEREDOC_AT.lastIndex - 1;
    } else if (c === "'") {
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
    } else if (c === '$' && text[i + 1] === '(') {
      // A # after the closing parenthesis of a substitution is a character of its word.
      const close = closeOf(text, i + 1, true);
      word = (word ?? '') + text.slice(i, close + 1);
      i = close;
    } else if (c === '`') {
      const close = text.indexOf('`', i + 1);
      word = (word ?? '') + text.slice(i, close < 0 ? text.length : close + 1);
      i = close < 0 ? text.length : close;
    } else if (c === '<' || c === '>' || (c === '&' && text[i + 1] === '>')) {
      // A redirection: a file descriptor before it is no word, and the word after the operator is its target.
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      let end = i + 1;
      if (c === '>' && text[end] === '|') end++; // >| is one operator: the overwrite of a file
      while (end < text.length && '<>&'.includes(text[end])) end++;
      target = true;
      i = end - 1;
    } else if (c === '|') {
      if (text[i + 1] === '|') {
        endPipeline();
        i++;
      } else endCommand();
    } else if (c === '&') {
      // `|&` joins the pipeline too; `&&` and `&` end it.
      if (text[i - 1] === '|') endCommand();
      else endPipeline();
    } else if (c === '\n' || c === ';' || c === '(' || c === ')') endPipeline();
    else if (c === ' ' || c === '\t' || c === '\r') endWord();
    else if (c === '#' && word === null) {
      // A comment runs to the end of its line; the newline that ends it is read next, as the end of the command.
      i = commentEnd(text, i) - 1;
    } else word = (word ?? '') + c;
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

// Without a parse (an unclosed quote): the same operators split the text and the words are taken as they are, so the rules still see a
// listed program and nothing else counts. The redirections are cut off; here-document references keep their command. One pipeline.
function splitLoose(text) {
  // A here-document reference stays with its program: its << is marked as a word before the split.
  const parts = text.replace(/\\\n/g, '').replace(/(?<!\d)\d+(?=[<>])/g, '').replace(/<<\uE000(\d+)/g, '\uE001$1').split(/&&|\|\||[;&|\n()`<>]/);
  const pipeline = parts.map((part) => ({
    argv: part.replace(/\uE001\d+/g, ' ').split(/\s+/).map((word) => word.replace(/["']/g, '')).filter(Boolean),
    files: [],
    refs: [...part.matchAll(/\uE001(\d+)/g)].map((match) => Number(match[1])),
  }));
  return [pipeline.filter((command) => command.argv.length > 0 || command.refs.length > 0)];
}

// The index of the `)` that closes the `(` at `open`, or the text length. With `comments`, a comment at a word start does not count.
function closeOf(text, open, comments) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (comments && text[i] === '#' && startsWord(text, i)) i = commentEnd(text, i);
    else if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return i;
  }
  return text.length;
}

// The bodies of the $(...) and `...` substitutions that the shell runs. In single quotes they are text, not commands. A comment is skipped
// outside quotes only with `comments`: a here-document body has none.
function substitutions(text, comments = true) {
  const bodies = [];
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && quote !== "'") i++;
    else if (quote === "'") {
      if (c === "'") quote = null;
    } else if (c === "'" && quote === null) quote = "'";
    else if (c === '"') quote = quote === null ? '"' : null;
    else if (c === '#' && comments && quote === null && startsWord(text, i)) i = commentEnd(text, i) - 1;
    else if (c === '$' && text[i + 1] === '(') {
      const close = closeOf(text, i + 1, comments);
      bodies.push(text.slice(i + 2, close));
      i = close;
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

// The index after a wrapper's options (with the values of those that take one) and its operands, such as the duration of timeout or the
// subcommand of uv. Options and operands may come in either order (`uv run --with x CMD`); the first word that is neither ends them.
function skipWrapper(argv, start, wrapper) {
  let at = start;
  let operands = wrapper.operands;
  let options = true;
  while (at < argv.length) {
    const arg = argv[at];
    if (options && arg === '--') {
      options = false;
      at++;
    } else if (options && arg.startsWith('-')) {
      at += wrapper.values.includes(arg) || (wrapper.cluster && /^-[A-Za-z]*[ug]$/.test(arg)) ? 2 : 1;
    } else if (operands > 0) {
      operands--;
      at++;
    } else break;
  }
  return at;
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
function classifyFindExec(rest, depth, state) {
  for (let i = 0; i < rest.length; i++) {
    if (!FIND_EXEC.has(rest[i])) continue;
    let end = i + 1;
    while (end < rest.length && rest[end] !== ';' && !(rest[end] === '+' && rest[end - 1] === '{}')) end++;
    classifyCommand({ argv: rest.slice(i + 1, end), files: [] }, depth, state);
    // The words up to the end of this command are its arguments, not the next -exec: the scan goes on from there.
    i = end;
  }
}

// The words of a simple command that a program may open: its operands and the program itself, but not the words of echo, printf and
// omc-phone-bridge, nor the value of find -name; for grep and its kin the pattern is no file, unless -e or -f gives it, and `git grep` is grep.
function fileWordsOf(program, rest) {
  if (['echo', 'printf', 'omc-phone-bridge'].includes(program)) return [];
  if (program === 'find') return rest.some((arg) => FIND_EXEC.has(arg)) ? rest : rest.filter((_, i) => !['-name', '-iname'].includes(rest[i - 1]));
  if (program === 'git') {
    const at = positional(rest, GIT_VALUE_FLAGS)[0];
    return at !== undefined && rest[at] === 'grep' ? fileWordsOf('grep', rest.slice(at + 1)) : [program, ...rest];
  }
  if (!GREP_PROGRAMS.has(program) || rest.some((arg) => /^(-[ef]|--regexp|--file)(=|$)/.test(arg))) return [program, ...rest];
  const pattern = positional(rest, GREP_VALUE_FLAGS)[0];
  return [program, ...rest.filter((_, i) => i !== pattern)];
}

// The key files the gate guards, for the secrets file given by OMC_PHONE_SECRETS_FILE: the secrets file, and livekit/keys.json in its folder. None without it.
const keyFilesOf = (secretsFile) =>
  secretsFile
    ? [
        { path: secretsFile, name: SECRETS_NAME, inText: SECRETS_NAME_IN_TEXT },
        { path: join(dirname(secretsFile), KEYS_NAME), name: KEYS_NAME, inText: KEYS_NAME_IN_TEXT },
      ]
    : [];
// Whether a word, or a text, names a key file.
const opensKeyFile = (word, keyFiles) => keyFiles.some((key) => word === key.path || word === key.name || word.endsWith(`/${key.name}`));
const namesKeyFile = (text, keyFiles) => keyFiles.some((key) => text.includes(key.path) || key.inText.test(text));
// The destructive statements of a text that a client runs: SQL, and the mongo calls that delete or drop, in mongosh and mongo.
const destructive = (program, text) => DESTRUCTIVE_SQL.test(text) || (/^mongo(sh)?$/.test(program) && MONGO_DELETE.test(text));
// The code an interpreter runs: the word after its -c, -e or --eval, or ''.
const codeOf = (rest) => {
  const at = rest.findIndex((arg) => ['-c', '-e', '--eval'].includes(arg));
  return at < 0 ? '' : (rest[at + 1] ?? '');
};

// Records a kind of the call in `kinds` (nothing for null). Every part of the call is read, so that a refusal anywhere in it is found.
const note = (kinds, kind) => {
  if (kind) kinds.add(kind);
};

// The text a shell or a remote command runs. A text that does not parse (an unclosed quote) is unreadable, so the gate refuses it.
function classifyRunText(text, depth, state) {
  if (splitCommands(text) === null) note(state.kinds, 'unreadable');
  else classifyText(text, depth + 1, { ...state, dynamic: true });
}

// One simple command: the key files (its words, its redirection targets, the code of an interpreter), then what the command does.
// A shell runs its -c text; a wrapper or a remote command runs its text or its argv. Text that is run is read in full. The kinds found go to `state.kinds`.
function classifyCommand({ argv, files }, depth, state) {
  const command = commandOf(argv);
  const keyFiles = keyFilesOf(state.secretsFile);
  if ([...(command ? fileWordsOf(command.program, command.rest) : []), ...files].some((word) => opensKeyFile(word, keyFiles))) note(state.kinds, 'secrets');
  if (!command) return;
  const { program, rest } = command;
  if (isInterpreter(program) && namesKeyFile(codeOf(rest), keyFiles)) note(state.kinds, 'secrets');
  if (SHELLS.has(program)) {
    const flag = rest.findIndex((arg) => hasShortFlag(arg, 'c'));
    if (flag >= 0 && rest[flag + 1] !== undefined) classifyRunText(rest[flag + 1], depth, state);
    return;
  }
  if (program === 'eval') {
    classifyText(rest.join(' '), depth + 1, { ...state, dynamic: true });
    return;
  }
  if (DB_CLIENTS.has(program)) {
    if (destructive(program, rest.join(' '))) note(state.kinds, 'delete');
    return;
  }
  if (program === 'find') {
    note(state.kinds, PROGRAMS.find(rest));
    classifyFindExec(rest, depth, state);
    return;
  }
  note(state.kinds, Object.hasOwn(PROGRAMS, program) ? PROGRAMS[program](rest) : null);
  const run = runOf(program, rest);
  if (!run) return;
  if (run.unreadable) note(state.kinds, 'unreadable');
  else if (run.argv) classifyCommand({ argv: run.argv, files: [] }, depth + 1, state);
  else classifyRunText(run.text, depth, state);
}

// The command that another program runs: ssh and su take a command line, which the remote or the new shell reads; docker exec,
// docker compose exec and kubectl exec take the argv of the command in the container or the pod.
function runOf(program, rest) {
  // A remote or new shell with no command gets no text here: the here-document of the call, if any, is what it reads.
  if (program === 'ssh') {
    const host = positional(rest, SSH_VALUE_FLAGS)[0];
    if (host === undefined) return null;
    // `ssh host -- command`: the `--` after the host ends the options of ssh.
    const start = rest[host + 1] === '--' ? host + 2 : host + 1;
    return { text: rest.slice(start).join(' ') };
  }
  if (program === 'su') {
    const flag = rest.findIndex((arg) => hasShortFlag(arg, 'c') || arg === '--command');
    return { text: flag >= 0 ? (rest[flag + 1] ?? '') : '' };
  }
  // A shell runs the text after its -c.
  if (SHELLS.has(program)) {
    const flag = rest.findIndex((arg) => hasShortFlag(arg, 'c'));
    return flag >= 0 && rest[flag + 1] !== undefined ? { text: rest[flag + 1] } : null;
  }
  if (program === 'docker') return dockerExec(rest);
  if (program === 'docker-compose') return dockerExec(['compose', ...rest]);
  if (program === 'kubectl') return kubectlExec(rest);
  return null;
}

// `docker exec C CMD`, `docker compose exec S CMD`, `docker run IMAGE CMD` and `docker compose run S CMD`: the argv after the container, service or image.
function dockerExec(args) {
  const at = positional(args, DOCKER_VALUE_FLAGS);
  const sub = args[at[0]] === 'compose' ? 1 : 0;
  if (args[at[sub]] === 'run') return runArgv(args.slice(at[sub] + 1));
  if (args[at[sub]] !== 'exec' || at[sub + 1] === undefined) return null;
  return { argv: args.slice(at[sub + 1] + 1) };
}

// The image of docker run (the service of docker compose run) and the command after it. An option in neither list leaves that command unreadable.
function runArgv(args) {
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('-')) return { argv: args.slice(i + 1) };
    if (RUN_VALUE_FLAGS.has(args[i])) i++;
    else if (!RUN_NO_VALUE.has(args[i]) && !/^-[ditPqT]+$/.test(args[i]) && !args[i].includes('=') && !RUN_VALUE_FLAGS.has(args[i].slice(0, 2))) return { unreadable: true };
  }
  return null;
}

// The command that reads the standard input of a simple command: a remote shell, a container or a pod reads it for the command it runs.
// The text that is run has its leading `cd` commands skipped: its one command left is the reader, else the command itself is.
function readerOf(argv) {
  const command = commandOf(argv);
  const run = command && runOf(command.program, command.rest);
  if (!run || run.unreadable) return command;
  if (run.argv) return commandOf(run.argv) ? readerOf(run.argv) : command;
  const pipelines = splitCommands(run.text) ?? [];
  const at = pipelines.findIndex((pipeline) => pipeline.length !== 1 || commandOf(pipeline[0].argv)?.program !== 'cd');
  const left = at < 0 ? [] : pipelines.slice(at).flat();
  return left.length === 1 && commandOf(left[0].argv) ? readerOf(left[0].argv) : command;
}

// Whether a command reads its standard input as code: an interpreter that runs no script, module or subcommand (`python3 -`, `node`), so `python3 manage.py dbshell` reads its text as shell.
const readsCode = (command) => !!command && isInterpreter(command.program) && positional(command.rest, new Set()).length === 0;

// `kubectl exec P -- CMD`: the argv after the `--`, or after the pod when there is none.
function kubectlExec(args) {
  const at = positional(args, KUBECTL_VALUE_FLAGS);
  if (args[at[0]] !== 'exec' || at[1] === undefined) return null;
  const dash = args.indexOf('--');
  return { argv: args.slice((dash < 0 ? at[1] : dash) + 1) };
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

// What echo and printf among `commands` print, as a line and as each word on a line of its own (printf's formats are not applied).
const printedBy = (commands) =>
  commands.filter((c) => ['echo', 'printf'].includes(commandOf(c.argv)?.program)).map((c) => [c.argv.slice(1).join(' '), ...c.argv.slice(1)].join('\n')).join('\n');

// A pipeline. Each command reads what the earlier ones passed on (echo output, here-document bodies) and its own here-documents. A program on
// the text-only list reads only the `$(...)` and backticks of an unquoted body (all of it in a text that another program runs); an interpreter
// reads its code for the key files only; any other program, known or not, reads the whole text. A process substitution's output is its taker's input.
function classifyPipeline(pipeline, depth, state) {
  let unread = ''; // what the commands passed on, and no program has read yet
  let mongo = false; // whether a text read so far holds a mongo call that deletes or drops
  for (const command of pipeline) {
    const program = commandOf(command.argv)?.program ?? null;
    const plain = TEXT_ONLY.has(program) && !state.dynamic;
    const reader = readsCode(readerOf(command.argv));
    const docs = command.refs.map((n) => state.docs[n]);
    let input = unread;
    for (const doc of docs) {
      if (doc.runs) {
        classifyText(doc.body, depth + 1, state);
        input += `${printedBy((splitCommands(doc.body) ?? splitLoose(doc.body)).flat())}\n`;
      } else if (plain || reader) {
          if (reader && namesKeyFile(doc.body, keyFilesOf(state.secretsFile))) note(state.kinds, 'secrets');
        for (const inner of doc.quoted ? [] : substitutions(doc.body, false)) classifyText(inner, depth + 1, state);
      } else {
        input += `${doc.body}\n`;
      }
    }
    if (reader) {
      if (namesKeyFile(input, keyFilesOf(state.secretsFile))) note(state.kinds, 'secrets');
      unread = '';
    } else if (!plain) {
      if (MONGO_DELETE.test(input)) mongo = true;
      classifyText(input, depth + 1, state);
      if (destructive(program, input) || (mongo && /^mongo(sh)?$/.test(program))) note(state.kinds, 'delete');
      unread = '';
    }
    classifyCommand(command, depth, state);
    unread += `${printedBy([command])}\n`;
    if (!reader) for (const doc of docs) if (!doc.runs) unread += `${doc.body}\n`;
  }
}

// `state` holds the here-documents of the top text (`docs`) and the kinds found (`kinds`). A text inside a substitution, or a text that another program runs, shares both.
function classifyText(text, depth, state) {
  if (depth > MAX_DEPTH) return;
  const source = extractHeredocs(text, state);
  for (const pipeline of splitCommands(source) ?? splitLoose(source)) classifyPipeline(pipeline, depth, state);
  for (const inner of substitutions(source)) classifyText(inner, depth + 1, state);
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

// The code of a call that runs python, node or python_repl: text for the key files, not a shell. [] for a tool that runs none.
function codeTexts(toolName, toolInput) {
  const input = toolInput ?? {};
  if (PYTHON_REPL.test(toolName)) return [textOf(input.code)];
  if (SANDBOX_RUN.test(toolName) && ['python', 'node'].includes(input.language)) return [textOf(input.code)];
  return [];
}

// The one kind of a call, from the kinds it holds. A refusal outranks every kind (secrets first, then unreadable). Two different kinds give
// 'several': one consent from the owner would cover both of them, so the call is refused.
function verdictOf(kinds) {
  if (kinds.has('secrets')) return 'secrets';
  if (kinds.has('unreadable')) return 'unreadable';
  if (kinds.size > 1) return 'several';
  return kinds.size === 1 ? [...kinds][0] : null;
}

/**
 * The kind of an irreversible action (message, payment, delete, production, publish), or null. A shell command (Bash, Monitor,
 * PowerShell) and the bash code of a sandbox call are read in full: every simple command, the bodies of `bash -c`, `eval`,
 * substitutions and here-documents. A command that cannot be parsed counts only when it names a listed program; an inner command that a
 * shell or a remote host runs and that cannot be read is 'unreadable'. With `secretsFile`,
 * a call that opens a key file of its folder (the secrets file, or livekit/keys.json beside it), or names one in python, node or
 * python_repl code, is 'secrets'. Every part of the call is read, so a refusal
 * anywhere in it outranks the kinds, and a call with two kinds is 'several'.
 */
export function classifyIrreversible({ toolName, toolInput } = {}, secretsFile = null) {
  const name = typeof toolName === 'string' ? toolName : '';
  const texts = commandTexts(name, toolInput);
  const codes = codeTexts(name, toolInput);
  const kinds = new Set();
  const keyFiles = keyFilesOf(secretsFile);
  if (codes.some((code) => namesKeyFile(code, keyFiles))) kinds.add('secrets');
  if (texts === null) note(kinds, name.startsWith('mcp__') ? mcpKind(name) : null);
  for (const text of texts ?? []) classifyText(text, 0, { docs: [], dynamic: false, secretsFile, kinds });
  return verdictOf(kinds);
}

/**
 * The kinds of an irreversible action that the owner is asked about by phone, mapped to the name the voice process gives each
 * (KINDS in scripts/phone/consent.py). Every other refused kind is refused outright. src/phone/permissions.ts reads this table too.
 */
export const ASKED_KINDS = new Map([
  ['message', 'message'],
  ['payment', 'payment'],
  ['delete', 'delete'],
  ['production', 'production_stop'],
  ['publish', 'publish'],
]);

/** The kind the irreversible gate reads from a call, or null for a call that may run. A call it cannot read is 'unreadable'; two kinds are 'several'. */
export function irreversibleKind(input, env = process.env) {
  if (!input) return 'unreadable';
  try {
    return classifyIrreversible({ toolName: input.tool_name, toolInput: input.tool_input }, env.OMC_PHONE_SECRETS_FILE || null);
  } catch {
    return 'unreadable';
  }
}

/** Runs one gate. Returns the hook output object to print, or null for no decision. */
export function runPhoneGate(args, input, env = process.env) {
  const [mode] = args;
  if (mode === 'irreversible') {
    const kind = irreversibleKind(input, env);
    if (kind === null) return null;
    // The owner is asked by phone through the PermissionRequest hook. A call that cannot be asked about is refused here, before that hook.
    if (ASKED_KINDS.has(kind)) {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: ASK } };
    }
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: kind === 'several' ? SEVERAL : REFUSAL } };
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
