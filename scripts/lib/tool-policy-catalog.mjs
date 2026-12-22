// Tool policy catalog: the named policies that decide one tool call. A Bash policy reads the simple commands of the command text
// (the wrappers and the assignments in front of a command skipped, a bash -c text read in turn, the substitutions read too);
// a write policy reads the path of the call. A policy returns { decision, reason }, the decision being allow, ask, deny or
// instruct. Which policies run, with which parameters, and in which mode is read by tool-policy.mjs.
//
// Names and descriptions follow failproofai docs-old/built-in-policies.mdx (MIT). The careful-mode rules (the rm exceptions,
// the SQL words, kubectl delete) follow the idea of claude-octopus .cursor-plugin/commands/octo-careful.md (MIT); the text here is
// written for this repository. The git commands (push --force, reset --hard, clean -f) are not here: scripts/git-guardrails.mjs has them.

import { existsSync, realpathSync } from 'fs';
import { isAbsolute, join, relative, resolve, sep } from 'path';
import { WRITE_PATH_FIELDS, walkKernelPath } from './kernel-path.mjs';
import { tokenizeBash, walkBashParts, wordValue } from './shell-parse.mjs';
import { DEV_WRAPPERS } from './shell-wrappers.mjs';

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh']);
const INTERPRETERS = new Set(['python', 'python3', 'perl', 'ruby', 'node']);
const FETCHERS = new Set(['curl', 'wget', 'fetch']);
const SHELL_COMMAND_OPTION = /^-[a-zA-Z]*c[a-zA-Z]*$/;
const SQL_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3']);
const SQL_DESTRUCTIVE = /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE)\b|\bDELETE\s+FROM\b(?![\s\S]*\bWHERE\b)/i;
const CLOUD_CLIS = new Set(['aws', 'gcloud', 'az']);
const CLOUD_DELETE_WORDS = new Set(['delete', 'rm', 'terminate-instances']);
const CHMOD_WORLD_WRITABLE = /^(0?777|[ugoa]*[+=]rwx)$/;
const MAX_NESTED = 4;
// A secret flag or assignment and its value. A quoted value is taken whole (a password with spaces, an unclosed quote to the end of the
// text); an unquoted value ends at a space or a shell operator, so `cat /etc/passwd | sh` keeps its pipe.
const SECRET_ASSIGNMENT =
  /((?:token|secret(?:[_-](?:access[_-])?key)?|password|passwd|api[_-]?key|authorization|bearer|(?:private|access)[_-]?key)[=:\s]+)(?:"[^"]*"?|'[^']*'?|[^\s|;&<>]+)/gi;
// The password of `docker login -p`, read only after `docker login`.
const DOCKER_LOGIN_PASSWORD = /(\bdocker\s+login\b[^\n|;&]*?\s-p\s*)(?:"[^"]*"?|'[^']*'?|[^\s|;&<>]+)/g;
const SECRET_TOKEN = /\b(?:sk|ghp|gho|xox[abpr])[-_][A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}/g;

// The directories directly under the working directory that a recursive rm may remove (the default of block-rm-rf).
export const RM_EXEMPT = ['node_modules', 'dist', 'build', '.next', '__pycache__', 'coverage', '.turbo'];

// The text a log row keeps: the argv or the path with the values of secrets replaced.
export function maskArgv(text) {
  return String(text).replace(SECRET_ASSIGNMENT, '$1***').replace(DOCKER_LOGIN_PASSWORD, '$1***').replace(SECRET_TOKEN, '***');
}

const hasExpansion = (parts) =>
  parts.some(
    (part) =>
      part.kind === 'param' ||
      part.kind === 'cmdsub' ||
      part.kind === 'backtick' ||
      part.kind === 'arith' ||
      part.kind === 'procsub' ||
      (part.kind === 'double' && hasExpansion(part.parts)),
  );

// The simple commands of one token list, split at the operators; a pipe puts the next command into the same pipeline.
// A command is { words: [{ value, dynamic }], heredoc }: value is the word's text (null when the tokenizer cannot decode it),
// dynamic is true when the word holds an expansion.
function collect(tokens, source, heredoc, pipelines) {
  let pipeline = [];
  let words = [];
  const endCommand = () => {
    if (words.length > 0) pipeline.push({ words, heredoc });
    words = [];
  };
  const endPipeline = () => {
    endCommand();
    if (pipeline.length > 0) pipelines.push(pipeline);
    pipeline = [];
  };
  for (const token of tokens) {
    if (token.type === 'word') {
      words.push({ value: wordValue(token, source) ?? null, dynamic: hasExpansion(token.parts) });
    } else if (token.type === 'op') {
      if (token.value === '|' || token.value === '|&') endCommand();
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

// The text of a shell's -c option (bash -c "..."), or null.
function shellCommandText(words) {
  const { name, args } = commandOf(words);
  if (name === null || !SHELLS.has(name)) return null;
  const option = args.findIndex((arg) => typeof arg === 'string' && SHELL_COMMAND_OPTION.test(arg));
  if (option === -1) return null;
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
      const inner = shellCommandText(command.words);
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
    for (const command of pipeline) yield { ...commandOf(command.words), heredoc: command.heredoc };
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

// The last part of a path, with a Windows separator as well as a slash.
const baseName = (path) => path.split(/[\\/]/).pop();

const isEnvFile = (path) => {
  const base = baseName(path);
  return (base === '.env' || base.startsWith('.env.')) && !base.endsWith('.example');
};

function projectRoot(cwd) {
  try {
    return realpathSync(cwd);
  } catch {
    return resolve(cwd);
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
      for (const c of eachCommand(bash)) {
        if (!SQL_CLIENTS.has(c.name)) continue;
        const text = [...c.args.filter((arg) => typeof arg === 'string'), c.heredoc].join('\n');
        if (SQL_DESTRUCTIVE.test(text)) return deny('SQL that drops, truncates or deletes without WHERE');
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
      const isRunner = (command) => SHELLS.has(commandOf(command.words).name) || INTERPRETERS.has(commandOf(command.words).name);
      for (const pipeline of bash?.pipelines ?? []) {
        if (pipeline.slice(1).some(isRunner)) return deny(reason);
      }
      // A shell or an interpreter that takes a substituted or unreadable word (bash -c "$(curl ...)", bash <(curl ...)) in a text that fetches.
      const fetches = [...eachCommand(bash)].some((command) => FETCHERS.has(command.name));
      const runsSubstitution = (bash?.pipelines ?? []).some((pipeline) =>
        pipeline.some((command) => isRunner(command) && command.words.some((word) => word.dynamic === true || word.value === null)),
      );
      return fetches && runsSubstitution ? deny(reason) : ALLOW;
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
    findCommand(bash, (c) => c.name === 'chmod' && c.args.some((arg) => typeof arg === 'string' && CHMOD_WORLD_WRITABLE.test(arg)))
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
        ((c.args.includes('rm') && c.args.some((arg) => arg === '-f' || arg === '--force')) ||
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
    ['Read', 'Edit', 'Write', 'MultiEdit', 'Bash'],
    'Refuses Read, Edit, Write and Bash access to .env files; .env.example is allowed.',
    ({ toolName, toolInput, bash }) => {
      if (toolName === 'Bash') {
        for (const c of eachCommand(bash)) {
          const arg = c.args.find((value) => typeof value === 'string' && isEnvFile(value));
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
    return real === null || !insideDirectory(real, projectRoot(cwd)) ? deny('the write reaches outside the project root') : ALLOW;
  }),
  policy(
    'warn-package-manager',
    'advice',
    BASH,
    'Tells the model to use pnpm when npm install runs in a project with pnpm-lock.yaml.',
    ({ bash, cwd }) =>
      findCommand(bash, (c) => c.name === 'npm' && ['install', 'i', 'add'].includes(c.args[0]) && existsSync(join(cwd, 'pnpm-lock.yaml')))
        ? { decision: 'instruct', reason: 'this project has pnpm-lock.yaml: use pnpm (pnpm install, pnpm add) instead of npm' }
        : ALLOW,
  ),
];
