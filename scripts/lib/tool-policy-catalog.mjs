// Tool policy catalog: the named policies that decide one tool call. A Bash policy reads the simple commands of the command text
// (the wrappers and the assignments in front of a command skipped, a bash -c text read in turn, the substitutions read too);
// a write policy reads the path of the call. A policy returns { decision, reason }, the decision being allow, ask, deny or
// instruct. Which policies run, with which parameters, and in which mode is read by tool-policy.mjs.
//
// Names and descriptions follow failproofai docs-old/built-in-policies.mdx (MIT). The careful-mode rules (the rm exceptions,
// the SQL words, kubectl delete) follow the idea of claude-octopus .cursor-plugin/commands/octo-careful.md (MIT); the text here is
// written for this repository. The git commands (push --force, reset --hard, clean -f) are not here: scripts/git-guardrails.mjs has them.

import { existsSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { WRITE_PATH_FIELDS, walkKernelPath } from './kernel-path.mjs';
import { RESERVED_BEFORE_COMMAND, tokenizeBash, walkBashParts, wordValue } from './shell-parse.mjs';
import { DEV_WRAPPERS } from './shell-wrappers.mjs';

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh']);
const INTERPRETERS = new Set(['python', 'python3', 'perl', 'ruby', 'node']);
const FETCHERS = new Set(['curl', 'wget', 'fetch']);
const FETCHED = /\b(?:curl|wget|fetch)\b/;
const SHELL_COMMAND_OPTION = /^-[a-zA-Z]*c[a-zA-Z]*$/;
const SQL_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3']);
const SQL_DESTRUCTIVE = /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE)\b|\bDELETE\s+FROM\b(?![\s\S]*\bWHERE\b)/i;
const CLOUD_CLIS = new Set(['aws', 'gcloud', 'az']);
const CLOUD_DELETE_WORDS = new Set(['delete', 'rm', 'terminate-instances']);
const RUNNERS = new Set([...SHELLS, ...INTERPRETERS, 'eval', 'source', '.']);
const MAX_NESTED = 4;
const SECRET_ASSIGNMENT = /((?:token|secret|password|passwd|api[_-]?key|authorization|bearer)[=:\s]+)\S+/gi;
const SECRET_TOKEN = /\b(?:sk|ghp|gho|xox[abpr])[-_][A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}/g;

// The directories directly under the working directory that a recursive rm may remove (the default of block-rm-rf).
export const RM_EXEMPT = ['node_modules', 'dist', 'build', '.next', '__pycache__', 'coverage', '.turbo'];

// The text a log row keeps: the argv or the path with the values of secrets replaced.
export function maskArgv(text) {
  return String(text).replace(SECRET_ASSIGNMENT, '$1***').replace(SECRET_TOKEN, '***');
}

const hasExpansion = (parts) =>
  parts.some(
    (part) =>
      part.kind === 'param' ||
      part.kind === 'cmdsub' ||
      part.kind === 'backtick' ||
      part.kind === 'procsub' ||
      (part.kind === 'double' && hasExpansion(part.parts)),
  );

// The simple commands of one token list, split at the operators; a pipe puts the next command into the same pipeline.
// A command is { words: [{ value, dynamic }], heredoc }: value is the word's text (null when the tokenizer cannot decode it),
// dynamic is true when the word holds an expansion.
function collect(tokens, source, heredoc, pipelines) {
  let pipeline = [];
  let words = [];
  let targets = [];
  let pendingTarget = false;
  let afterPipe = false;
  const endCommand = () => {
    if (words.length > 0 || targets.length > 0) pipeline.push({ words, targets, heredoc });
    words = [];
    targets = [];
  };
  const endPipeline = () => {
    endCommand();
    if (pipeline.length > 0) pipelines.push(pipeline);
    pipeline = [];
  };
  for (const token of tokens) {
    if (token.type === 'word') {
      afterPipe = false;
      const value = wordValue(token, source) ?? null;
      // The word after a redirection without a target of its own is the file that redirection names: a target, not an argument.
      if (pendingTarget) targets.push(value);
      else words.push({ value, dynamic: hasExpansion(token.parts), raw: source.slice(token.start, token.end) });
      pendingTarget = false;
    } else if (token.type === 'redir') {
      pendingTarget = token.target === undefined;
    } else if (token.type === 'op') {
      // A newline or a parenthesis right after a pipe still belongs to the next command of that pipeline.
      if (afterPipe && (token.value === '\n' || token.value === '(')) continue;
      afterPipe = token.value === '|' || token.value === '|&';
      if (afterPipe) endCommand();
      else endPipeline();
    }
  }
  endPipeline();
}

// The command words of a simple command: the names it runs through (wrappers, then the command itself), the word of that
// command and the argument values after it. Assignments in front are skipped; a null name is a word the tokenizer cannot decode.
function commandOf(words) {
  const names = [];
  let index = 0;
  while (index < words.length) {
    const value = words[index].value;
    if (value === null) {
      names.push(null);
      break;
    }
    if (RESERVED_BEFORE_COMMAND.has(value)) {
      index += 1;
      continue;
    }
    if (ASSIGNMENT.test(value)) {
      index += 1;
      continue;
    }
    const name = value.split('/').pop();
    names.push(name);
    if (!Object.hasOwn(DEV_WRAPPERS, name)) break;
    const wrapper = DEV_WRAPPERS[name];
    index += 1;
    while (index < words.length && typeof words[index].value === 'string' && words[index].value.startsWith('-')) {
      const option = words[index].value;
      index += 1;
      if (wrapper.val.includes(option)) index += 1;
    }
    index += wrapper.skip ?? 0;
  }
  const word = words[index];
  return {
    names,
    word,
    name: word === undefined || names.length === 0 ? null : names[names.length - 1],
    args: words.slice(index + 1).map((item) => item.value),
  };
}

// The shell text a command runs: the -c text of a shell or its here-document, the words of eval, or the -S text of env. Null when the
// command runs no text of its own.
function nestedText(command) {
  const { name, args } = commandOf(command.words);
  if (commandOf(command.words).names[0] === 'env') {
    const option = command.words.findIndex((word) => word.value === '-S');
    if (option !== -1) return command.words[option + 1]?.value ?? null;
  }
  if (name === 'eval') return args.every((arg) => typeof arg === 'string') ? args.join(' ') : null;
  if (name === null || !SHELLS.has(name)) return null;
  const option = args.findIndex((arg) => typeof arg === 'string' && SHELL_COMMAND_OPTION.test(arg));
  if (option === -1) return command.heredoc === '' ? null : command.heredoc;
  const text = args[option + 1];
  return typeof text === 'string' ? text : null;
}

// Reads a Bash text into pipelines: its own commands, the commands of its substitutions, and the commands of its bash -c texts.
// Returns false when the tokenizer reports an error (an unterminated quote), or when a bash -c text in it is unreadable: one
// nested deeper than MAX_NESTED is not read, so it counts as unreadable too.
function readBash(text, pipelines, depth) {
  const parsed = tokenizeBash(text);
  if (parsed.errors.length > 0) return false;
  const heredoc = parsed.heredocs.map((doc) => doc.body).join('\n');
  const found = [];
  collect(parsed.tokens, text, heredoc, found);
  walkBashParts(parsed.tokens, (part) => {
    if (part.tokens) collect(part.tokens, part.kind === 'backtick' ? part.text.replace(/\\([`\\$])/g, '$1') : text, heredoc, found);
  });
  let readable = true;
  for (const pipeline of found) {
    pipelines.push(pipeline);
    for (const command of pipeline) {
      const inner = nestedText(command);
      if (inner === null) continue;
      if (depth >= MAX_NESTED || !readBash(inner, pipelines, depth + 1)) {
        pipelines.push([{ words: [{ value: null, dynamic: true }], heredoc: '' }]);
        readable = false;
      }
    }
  }
  return readable;
}

// The pipelines of a Bash text (see readBash). unreadable is true when the tokenizer cannot read the text.
export function bashPipelines(text) {
  const pipelines = [];
  const readable = readBash(text, pipelines, 0);
  return { pipelines, unreadable: !readable };
}

// The text a hit log keeps of a Bash call: the names of its commands, never their arguments, so a token in an argument is not written
// down. An unreadable text is kept as its byte count only.
export function bashLogText(bash, text) {
  if (bash.unreadable) return `<unreadable command, ${Buffer.byteLength(text, 'utf8')} bytes>`;
  const names = [];
  for (const pipeline of bash.pipelines) {
    for (const command of pipeline) {
      const { name } = commandOf(command.words);
      if (name) names.push(name);
    }
  }
  return names.join(' ').slice(0, 300);
}

// Each simple command of a Bash text as commandOf reads it, with the heredoc text of its text.
function* eachCommand(bash) {
  if (!bash) return;
  for (const pipeline of bash.pipelines) {
    for (const command of pipeline) {
      yield { ...commandOf(command.words), heredoc: command.heredoc, targets: command.targets ?? [] };
    }
  }
}

function findCommand(bash, predicate) {
  for (const command of eachCommand(bash)) {
    if (predicate(command)) return command;
  }
  return null;
}

const ALLOW = Object.freeze({ decision: 'allow', reason: '' });
const deny = (reason) => ({ decision: 'deny', reason });
const isRecursiveFlag = (arg) => arg === '--recursive' || (typeof arg === 'string' && /^-[^-]/.test(arg) && /[rR]/.test(arg));
const isRmTarget = (arg) => arg !== '--' && (arg === null || !arg.startsWith('-'));

// find runs a recursive rm with -exec or -execdir: the paths it removes are the ones find prints, which this reading does not know.
const findExecRemovesRecursively = (args) => {
  const start = args.findIndex((arg) => arg === '-exec' || arg === '-execdir' || arg === '-ok' || arg === '-okdir');
  if (start === -1) return false;
  const run = args.slice(start + 1);
  return run.includes('rm') && run.some(isRecursiveFlag);
};

// True when a chmod mode gives write permission to others: an octal mode with the write bit for others, or a symbolic clause that adds or
// sets write for others (o, a, or no who list as in +w). Every comma-separated clause counts, so u+rwx,o+w is refused.
function grantsWorldWrite(mode) {
  if (/^[0-7]{3,4}$/.test(mode)) return (Number.parseInt(mode, 8) & 0o002) !== 0;
  return mode.split(',').some((clause) => {
    const match = /^([ugoa]*)((?:[-+=][rwxXst]*)+)$/.exec(clause);
    if (match === null || !/^$|[oa]/.test(match[1])) return false;
    return [...match[2].matchAll(/([-+=])([rwxXst]*)/g)].some(([, op, perms]) => op !== '-' && perms.includes('w'));
  });
}

// The last part of a path, with a Windows separator as well as a slash.
const baseName = (path) => path.split(/[\\/]/).pop();

const isEnvFile = (path) => {
  const base = baseName(path);
  return (base === '.env' || base.startsWith('.env.')) && !base.endsWith('.example');
};

// The project root of a call: the nearest ancestor of cwd that holds a .git entry, or cwd when there is none. The home directory is
// never a project root, so a dotfiles repository in ~ does not make the user's own switch files repository files.
export function projectRootOf(cwd, home = homedir()) {
  const start = resolve(cwd);
  let dir = start;
  while (dir !== home) {
    if (existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return start;
}

// The real path of the project root, so a symlink inside the project that points outside it is outside the project.
function realProjectRoot(cwd) {
  const root = projectRootOf(cwd);
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

const insideDirectory = (path, directory) => {
  const rel = relative(directory, path);
  return rel === '' || (rel.split(sep)[0] !== '..' && !isAbsolute(rel));
};

const BASH = ['Bash'];
const WRITE = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];

const policy = (name, category, tools, description, decide) => ({ name, category, description, events: ['PreToolUse'], tools, decide });

export const POLICIES = [
  policy('block-sudo', 'privilege', BASH, 'Refuses sudo, also behind env, timeout or an assignment, and inside bash -c.', ({ bash }) =>
    findCommand(bash, (c) => c.names.includes('sudo')) ? deny('sudo runs the command as another user') : ALLOW,
  ),
  policy(
    'block-rm-rf',
    'destructive',
    BASH,
    'Refuses a recursive rm, except for the directories directly under the working directory that the policy allows (node_modules, dist, build, .next, __pycache__, coverage, .turbo by default).',
    ({ bash, cwd, params }) => {
      const exempt = Array.isArray(params.allow) ? params.allow : RM_EXEMPT;
      for (const c of eachCommand(bash)) {
        if (c.name === 'rm' && c.names.includes('xargs') && c.args.some(isRecursiveFlag)) {
          return deny('recursive rm behind xargs is refused: its targets are not known');
        }
        if (c.name === 'find' && findExecRemovesRecursively(c.args)) {
          return deny('recursive rm run by find -exec is refused: its targets are not known');
        }
        if (c.name !== 'rm' || !c.args.some(isRecursiveFlag)) continue;
        const refused = c.args.find(
          (arg) => isRmTarget(arg) && (arg === null || !exempt.some((name) => resolve(cwd, arg) === resolve(cwd, name))),
        );
        if (refused !== undefined) {
          const target = refused === null ? 'a path the guard cannot read' : `"${refused}"`;
          return deny(`recursive rm of ${target} is refused; the directories it may remove are ${exempt.join(', ') || 'none'}`);
        }
      }
      return ALLOW;
    },
  ),
  policy(
    'block-sql-destructive',
    'destructive',
    BASH,
    'Refuses SQL that drops, truncates or deletes without WHERE, given to psql, mysql, mariadb or sqlite3.',
    ({ bash }) => {
      for (const pipeline of bash?.pipelines ?? []) {
        for (const [index, command] of pipeline.entries()) {
          const client = commandOf(command.words);
          if (!SQL_CLIENTS.has(client.name)) continue;
          // What echo or printf writes into the same pipeline is the input the client reads, so it is read as SQL too.
          const piped = pipeline.slice(0, index).flatMap((prev) => {
            const { name, args } = commandOf(prev.words);
            return name === 'echo' || name === 'printf' ? args : [];
          });
          const text = [...piped, ...client.args, command.heredoc].filter((value) => typeof value === 'string').join('\n');
          // Each statement is checked alone: a WHERE in another statement does not excuse a DELETE.
          if (text.split(';').some((statement) => SQL_DESTRUCTIVE.test(statement))) {
            return deny('SQL that drops, truncates or deletes without WHERE');
          }
        }
      }
      return ALLOW;
    },
  ),
  policy(
    'block-curl-pipe-sh',
    'remote',
    BASH,
    'Refuses input piped into a shell or an interpreter, such as curl ... | sh, and a download run through $(...) or <(...) in a shell.',
    ({ bash }) => {
      const reason = 'input piped into a shell or an interpreter runs code nobody read; save it to a file and read it first';
      const isRunner = (command) => RUNNERS.has(commandOf(command.words).name);
      for (const pipeline of bash?.pipelines ?? []) {
        if (pipeline.slice(1).some(isRunner)) return deny(reason);
      }
      // A shell or an interpreter whose word runs a download: a substitution in that word that fetches (bash -c "$(curl ...)",
      // bash <(curl ...)). A word the tokenizer cannot decode counts when the text fetches anywhere, since its content is unknown.
      const fetches = [...eachCommand(bash)].some((command) => FETCHERS.has(command.name));
      const runsDownload = (bash?.pipelines ?? []).some((pipeline) =>
        pipeline.some((command) =>
          isRunner(command) && command.words.some((word) => (word.value === null ? fetches : word.dynamic === true && FETCHED.test(word.raw))),
        ),
      );
      return runsDownload ? deny(reason) : ALLOW;
    },
  ),
  policy(
    'block-var-exec',
    'remote',
    BASH,
    'Refuses a command whose name comes from a variable or a substitution, such as $CMD arg.',
    ({ bash }) => (findCommand(bash, (c) => c.word?.dynamic === true) ? deny('the command name comes from a variable or a substitution') : ALLOW),
  ),
  policy('block-chmod-777', 'permissions', BASH, 'Refuses chmod that makes a file world-writable (777, a+rwx).', ({ bash }) =>
    findCommand(bash, (c) => c.name === 'chmod' && c.args.some((arg) => typeof arg === 'string' && grantsWorldWrite(arg)))
      ? deny('chmod makes the file writable by everyone')
      : ALLOW,
  ),
  policy('infra-kubectl-delete', 'destructive', BASH, 'Destructive: kubectl delete.', ({ bash }) =>
    findCommand(bash, (c) => c.name === 'kubectl' && c.args.includes('delete')) ? deny('kubectl delete removes cluster objects') : ALLOW,
  ),
  policy('infra-terraform-destroy', 'destructive', BASH, 'Destructive: terraform destroy.', ({ bash }) =>
    findCommand(bash, (c) => c.name === 'terraform' && c.args.some((arg) => arg === 'destroy' || arg === '-destroy'))
      ? deny('terraform destroy removes the infrastructure of the state')
      : ALLOW,
  ),
  policy('infra-docker-destroy', 'destructive', BASH, 'Destructive: docker rm -f and docker system prune.', ({ bash }) =>
    findCommand(
      bash,
      (c) =>
        c.name === 'docker' &&
        ((c.args.includes('rm') &&
          c.args.some((arg) => typeof arg === 'string' && (arg === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg)))) ||
          (c.args.includes('system') && c.args.includes('prune'))),
    )
      ? deny('docker rm -f or docker system prune removes containers, images or volumes')
      : ALLOW,
  ),
  policy('infra-cloud-delete', 'destructive', BASH, 'Destructive: delete and remove calls of the aws, gcloud and az CLIs.', ({ bash }) =>
    findCommand(
      bash,
      (c) =>
        CLOUD_CLIS.has(c.name) &&
        c.args.some((arg) => typeof arg === 'string' && (CLOUD_DELETE_WORDS.has(arg) || arg.startsWith('delete-'))),
    )
      ? deny('a cloud CLI delete or remove call deletes resources')
      : ALLOW,
  ),
  policy(
    'protect-env-files',
    'secrets',
    ['Read', 'Edit', 'Write', 'MultiEdit', 'Grep', 'Bash'],
    'Refuses Read, Edit, Write, Grep and Bash access to .env files; .env.example is allowed.',
    ({ toolName, toolInput, bash }) => {
      if (toolName === 'Bash') {
        for (const c of eachCommand(bash)) {
          const arg = [...c.args, ...c.targets].find((value) => typeof value === 'string' && isEnvFile(value));
          if (arg !== undefined) return deny(`the secrets file ${baseName(arg)} is refused`);
        }
        return ALLOW;
      }
      const path = [toolInput.file_path, toolInput.path].find((value) => typeof value === 'string');
      return path !== undefined && isEnvFile(path) ? deny(`the secrets file ${baseName(path)} is refused`) : ALLOW;
    },
  ),
  policy('block-outside-project', 'workspace', WRITE, 'Refuses writes that reach outside the project root.', ({ toolInput, cwd }) => {
    const path = WRITE_PATH_FIELDS.map((field) => toolInput[field]).find((value) => typeof value === 'string' && value.trim() !== '');
    if (path === undefined) return ALLOW;
    const real = walkKernelPath(path, cwd);
    return real === null || !insideDirectory(real, realProjectRoot(cwd)) ? deny('the write reaches outside the project root') : ALLOW;
  }),
  policy(
    'warn-package-manager',
    'advice',
    BASH,
    'Tells the model to use pnpm when npm install runs in a project with pnpm-lock.yaml.',
    ({ bash, cwd }) =>
      findCommand(bash, (c) => c.name === 'npm' && ['install', 'i', 'add'].includes(c.args[0]) && existsSync(join(projectRootOf(cwd), 'pnpm-lock.yaml')))
        ? { decision: 'instruct', reason: 'this project has pnpm-lock.yaml: use pnpm (pnpm install, pnpm add) instead of npm' }
        : ALLOW,
  ),
];
