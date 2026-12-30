// Enforcement of the team worker PR flow (OMC_TEAM_PR_FLOW=1 with OMC_TEAM_WORKER set), used by scripts/git-guardrails.mjs.
// A worker may push only its own branch omc-team/<team>/<worker> to origin, as `git push <remote> <refspec>` with HEAD or that
// branch as the refspec. It may not merge a pull request (gh pr merge) and may not push anywhere else. A push that depends on
// the directory or the repository (git -C, -c, --git-dir, --work-tree, a cd, a GIT_DIR assignment) is refused, and so is a push
// in the same command as one that moves HEAD or a branch. Limit: the branch is read once, from the cwd of the hook call.

import { execFileSync } from 'node:child_process';
import { trapActionIndex } from './shell-options.mjs';
import { ansiValue, RESERVED_BEFORE_COMMAND, tokenizeBash, walkBashParts, walkParts, wordValue } from './shell-parse.mjs';

const UNREADABLE = 'command that cannot be read';
const MERGE = 'gh pr merge';
const PUSH = 'git push outside the worker branch';
const PUSH_AFTER_CHANGE = 'git push in the same command as a directory or repository change (split the push into its own command)';
const PUSH_AFTER_BRANCH = 'git push in the same command as a branch change (split the push into its own command)';
const PUSH_WRAPPED = 'git push behind a wrapper command (run the push as a plain git push)';
const REMOTE = 'a change of a remote or of a URL rewrite (git remote, git config remote.* or url.*)';
const MAX_DEPTH = 8;
const PUSH_REMOTE = 'origin';
// Git global options that take a value in the next word (the `=` forms carry it inline).
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
// Git global options that change the repository or its configuration: a push with one of them is refused.
const GIT_REDIRECT_OPTIONS = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env'];
// A simple command that changes the directory or the repository a push runs in, beyond what the hook call sees: a cd, and a GIT_ repository
// variable set as an assignment or exported. Checked on the words of each command, so quoted text does not count.
const DIRECTORY_COMMANDS = new Set(['cd', 'pushd', 'popd']);
const REDIRECT_VARIABLE = /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG\w*)=/;
const EXPORTERS = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
// Git subcommands that can move HEAD or a branch. A push in the same command runs after them, so the branch read at the hook is not the one pushed.
const BRANCH_MOVING = new Set(['checkout', 'switch', 'reset', 'rebase', 'merge', 'pull', 'am', 'cherry-pick', 'revert', 'update-ref', 'symbolic-ref', 'worktree']);
// `git branch` moves or renames a branch only with one of these options. A listing, the creation of a branch and --show-current leave HEAD alone.
const BRANCH_CHANGE_OPTIONS = new Set(['-m', '-M', '--move', '-c', '-C', '--copy', '-d', '-D', '--delete', '-f', '--force', '-u', '--set-upstream-to', '--unset-upstream']);
// Subcommands of git remote that change a remote; git config changes one with a write option, or with two words (a key and a value).
const REMOTE_SUBCOMMANDS = new Set(['set-url', 'add', 'rename', 'remove', 'rm', 'set-head']);
const CONFIG_WRITE_OPTIONS = new Set(['--unset', '--unset-all', '--add', '--replace-all', '--rename-section', '--remove-section']);
// A config key that changes a remote, a URL rewrite, an alias (a second name for a command) or a program that git runs: refused as a change.
const REMOTE_CONFIG_KEY = /^(?:(?:remote|url|alias)\.|core\.(?:sshcommand|hookspath)(?:=|$))/i;
// A wrapper option that changes the directory the wrapped command runs in: env -C, env --chdir, sudo -D, sudo --chdir.
const DIRECTORY_WRAPPER_OPTION = /^(?:-[CD]|--chdir(?:=|$))/;
// gh alias set and gh alias import make a second name for a command, like a git alias.
const GH_ALIAS = 'a change of a gh alias (gh alias set or import)';
// The long push options the worker exemption accepts: output and transport options that send no extra refs, plus the explicit
// neutralizers of configured tag following and submodule recursion. Everything else (including a git long-option abbreviation
// such as --force-with-l) is refused before the exemption is granted.
const PUSH_ALLOWED_LONG_OPTIONS = new Set([
  '--verbose', '--no-verbose', '--quiet', '--no-quiet', '--dry-run', '--no-dry-run',
  '--porcelain', '--no-porcelain', '--thin', '--no-thin', '--atomic', '--no-atomic',
  '--set-upstream', '--no-set-upstream', '--progress', '--no-progress', '--no-verify', '--verify',
  '--signed', '--no-signed', '--ipv4', '--ipv6', '--no-follow-tags', '--no-recurse-submodules',
]);
const PUSH_ALLOWED_SIGNED = /^--signed=(?:yes|no|if-asked)$/;
// The short push options the exemption accepts (v, q, n, u, 4, 6), alone or clustered; f, d, o and others are refused.
const PUSH_ALLOWED_SHORT_OPTIONS = /^-[vqnu46]+$/;
// The config keys whose enabled state makes a plain push send tags or recurse into submodules: a push under them needs
// --no-follow-tags or --no-recurse-submodules (or the config write is refused).
const PUSH_TAGS_CONFIG_KEY = /^push\.followtags$/i;
const PUSH_TAGS_CONFIG = 'a change of push.followTags (git config push.followTags)';
const PUSH_SUBMODULE_CONFIG_KEY = /^(?:push\.recursesubmodules|submodule\.recurse)$/i;
const PUSH_SUBMODULE_CONFIG = 'a change of push.recurseSubmodules or submodule.recurse (git config)';
// gh options that take their value in the next word: they may stand before the command or the subcommand of gh pr.
const GH_VALUE_OPTIONS = new Set(['-R', '--repo', '--hostname']);
const SHELLS = new Set(['sh', 'bash', 'dash', 'ash', 'ksh', 'zsh', 'mksh', 'rbash', 'yash', 'fish', 'csh', 'tcsh']);
// Words that may stand before the command without being it.
const PREFIX_WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'timeout', 'sudo', 'xargs']);
// The options of a prefix wrapper that take their value in the next word: `sudo -u root git ...` runs git, not root.
const WRAPPER_VALUE_OPTIONS = new Map([
  ['sudo', new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U', '--user', '--group', '--host', '--prompt', '--role', '--type', '--other-user', '--command-timeout', '--chdir'])],
  ['env', new Set(['-u', '-C', '--unset', '--chdir'])],
  ['nice', new Set(['-n'])],
  ['timeout', new Set(['-s', '-k', '--signal', '--kill-after'])],
  ['xargs', new Set(['-n', '-I', '-L', '-P', '-d', '-E', '-s', '-a', '--max-args', '--max-procs'])],
  ['time', new Set(['-f', '-o'])],
  ['exec', new Set(['-a'])],
]);
// env -S (--split-string) takes a whole command line: its text is checked as a command.
const ENV_SPLIT = /^(?:-S|--split-string=?)/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const NUMBER = /^\d+(\.\d+)?[smhd]?$/;
const SHELL_TEXT_OPTION = /^-[A-Za-z]*c[A-Za-z]*$/;

function currentBranch(cwd) {
  try {
    return execFileSync('git', ['-C', cwd, 'symbolic-ref', '--short', '-q', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 5000,
    }).trim() || null;
  } catch {
    return null;
  }
}

function gitConfigOutput(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, 'config', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 5000,
    }).trim();
  } catch {
    return '';
  }
}

// True when the repository configuration of cwd follows tags on every push (push.followTags).
function pushFollowsTags(cwd) {
  return gitConfigOutput(cwd, ['--bool', '--get', 'push.followTags']) === 'true';
}

// True when the repository configuration of cwd recurses into submodules on push (push.recurseSubmodules or submodule.recurse).
function pushRecursesSubmodules(cwd) {
  const value = gitConfigOutput(cwd, ['--get', 'push.recurseSubmodules']).toLowerCase();
  if (value && !['no', 'false', 'off', '0'].includes(value)) return true;
  return gitConfigOutput(cwd, ['--bool', '--get', 'submodule.recurse']) === 'true';
}

// The executable name normalized for comparison: the last path part in lower case, without a Windows executable suffix.
function executableName(word) {
  const leaf = String(word).split(/[\\/]/).pop().toLowerCase();
  return leaf.replace(/\.(?:exe|com|bat|cmd)$/, '');
}

// The PR flow context of one hook call, or null when the flow is off (or the process is not a team worker).
export function prFlowContext(env, cwd) {
  if (env.OMC_TEAM_PR_FLOW !== '1') return null;
  const worker = env.OMC_TEAM_WORKER;
  if (typeof worker !== 'string' || !worker.includes('/')) return null;
  return {
    ownBranch: `omc-team/${worker}`,
    current: currentBranch(cwd),
    followsTags: pushFollowsTags(cwd),
    recurseSubmodules: pushRecursesSubmodules(cwd),
  };
}

// A refspec may name only the worker branch: HEAD or the branch itself as the source, and the worker branch as the destination.
function refspecTargetsOwn(refspec, own) {
  if (refspec.startsWith('+') || refspec.startsWith(':')) return false;
  const colon = refspec.indexOf(':');
  const src = colon === -1 ? refspec : refspec.slice(0, colon);
  const dst = colon === -1 ? (src === 'HEAD' ? own : src) : refspec.slice(colon + 1);
  const srcOk = src === 'HEAD' || src === own || src === `refs/heads/${own}`;
  const dstName = dst.startsWith('refs/heads/') ? dst.slice('refs/heads/'.length) : dst;
  return srcOk && dstName === own;
}

// True when a git push with these arguments (the words after `push`) sends only the worker branch from the worker branch to origin.
// Exactly one refspec is required: without one, `git push origin` follows push.default and may send other branches.
export function pushAllowed(args, ctx) {
  if (!ctx || !ctx.ownBranch || ctx.current !== ctx.ownBranch) return false;
  const positional = [];
  let noFollowTags = false;
  let noRecurseSubmodules = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    // --no-follow-tags and --no-recurse-submodules neutralize configured tag following and recursive pushes; the
    // positive --follow... and --recurse... forms would publish more than the worker branch.
    if (arg === '--no-follow-tags') noFollowTags = true;
    if (arg === '--no-recurse-submodules') noRecurseSubmodules = true;
    if (arg.startsWith('--')) {
      if (!PUSH_ALLOWED_LONG_OPTIONS.has(arg) && !PUSH_ALLOWED_SIGNED.test(arg)) return false;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      if (!PUSH_ALLOWED_SHORT_OPTIONS.test(arg)) return false;
      continue;
    }
    positional.push(arg);
  }
  if (ctx.followsTags && !noFollowTags) return false;
  if (ctx.recurseSubmodules && !noRecurseSubmodules) return false;
  return positional.length === 2 && positional[0] === PUSH_REMOTE && refspecTargetsOwn(positional[1], ctx.ownBranch);
}

// The value of a $'...' text (the text between the quotes): \n and \t are read as the newline and the tab, as bash reads them; the other
// escapes are read by ansiValue. The pairs are taken left to right, so \\n stays a backslash and an n. Characters without a backslash, non-ASCII
// ones included, are the text itself. null when an escape does not decode.
function ansiText(text) {
  const escaped = text.replace(/\\([\s\S])/g, (escape, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : escape));
  let value = '';
  // An escape (a backslash with its hex, octal or one-character form), a run of characters without a backslash, or a lone backslash.
  for (const piece of escaped.match(/\\(?:x[0-9a-fA-F]{1,2}|[0-7]{1,3}|[^\n\t])|[^\\]+|\\/g) ?? []) {
    if (!piece.startsWith('\\')) {
      value += piece;
      continue;
    }
    const decoded = ansiValue(piece);
    if (decoded === null) return null;
    value += decoded;
  }
  return value;
}

// The text of a word and whether it is known. A $'...' escape that does not decode and an expansion (a variable, a substitution)
// make the text unknown; the literal text stands in for it. undecoded marks the $'...' case: the word is then not read at all, so the
// caller refuses the command that holds it.
function valueOf(word, src) {
  let unknown = false;
  let undecoded = false;
  const text = word.parts.map((part) => {
    if (part.kind === 'ansi') {
      const decoded = ansiText(part.text);
      if (decoded === null) {
        unknown = true;
        undecoded = true;
        return '';
      }
      return decoded;
    }
    if (part.kind === 'lit' || part.kind === 'single') return wordValue({ parts: [part] }, src);
    if (part.kind === 'double' && part.parts.every((p) => p.kind === 'lit')) return wordValue({ parts: [part] }, src);
    unknown = true;
    return wordValue({ parts: [part] }, src);
  }).join('');
  return { text, unknown, undecoded };
}

// True for a git global option that names another repository or configuration (`-C dir`, `-c key=value`, `--git-dir=dir`).
function redirectsRepository(flag) {
  return GIT_REDIRECT_OPTIONS.some((option) => flag === option || (option.startsWith('--') && flag.startsWith(`${option}=`)));
}

function branchMoves(args) {
  return args.some((arg) => BRANCH_CHANGE_OPTIONS.has(arg) || arg.startsWith('--set-upstream-to=') || /^-[A-Za-z]*[mMcCdDfu]/.test(arg));
}

// `wrapped`: the git command runs behind a command this guard does not read (scanArgs), so a push of it is refused.
function checkGit(words, ctx, out, wrapped = false) {
  let repoRedirect = false;
  let j = 0;
  while (j < words.length && words[j].text.startsWith('-')) {
    const flag = words[j].text;
    if (redirectsRepository(flag)) repoRedirect = true;
    // A git -c that names a remote, a URL rewrite or an alias changes the command this invocation runs.
    if (flag === '-c' && REMOTE_CONFIG_KEY.test(words[j + 1]?.text ?? '')) out.push(REMOTE);
    j += GIT_VALUE_OPTIONS.has(flag) ? 2 : 1;
  }
  if (j >= words.length) return;
  if (words[j].unknown) {
    out.push(UNREADABLE);
    return;
  }
  const subcommand = words[j].text;
  const args = words.slice(j + 1).map((w) => w.text);
  if (BRANCH_MOVING.has(subcommand) || (subcommand === 'branch' && branchMoves(args))) ctx.scan.branchMoved = true;
  if (subcommand === 'push') {
    if (wrapped) out.push(PUSH_WRAPPED);
    else if (repoRedirect || !pushAllowed(args, ctx)) out.push(PUSH);
    else ctx.scan.allowedPushes += 1;
  }
  // These send commits without the pre-push hook, so no guard behind this one would stop them.
  if (subcommand === 'send-pack' || subcommand === 'http-push') out.push(PUSH);
  // A persistent change of a remote or of a URL rewrite would send a later push elsewhere, so it is refused as a change.
  if (subcommand === 'remote' && REMOTE_SUBCOMMANDS.has(args.find((a) => !a.startsWith('-')))) out.push(REMOTE);
  if (subcommand === 'config') {
    const positional = args.filter((a) => !a.startsWith('-'));
    const writes = positional.length >= 2 || args.some((a) => CONFIG_WRITE_OPTIONS.has(a));
    if (writes && positional.some((a) => PUSH_TAGS_CONFIG_KEY.test(a))) out.push(PUSH_TAGS_CONFIG);
    else if (writes && positional.some((a) => PUSH_SUBMODULE_CONFIG_KEY.test(a))) out.push(PUSH_SUBMODULE_CONFIG);
    else if (writes && positional.some((a) => REMOTE_CONFIG_KEY.test(a))) out.push(REMOTE);
  }
}

// The index of the next word that is not an option, skipping the value word of an option in valueOptions; -1 when there is none.
function nextPositional(words, from, valueOptions) {
  for (let i = from; i < words.length; i += 1) {
    const text = words[i].text;
    if (text === '--') return i + 1 < words.length ? i + 1 : -1;
    if (!text.startsWith('-') || text === '-') return i;
    if (valueOptions.has(text)) i += 1;
  }
  return -1;
}

function checkGh(words, ctx, out) {
  const commandIndex = nextPositional(words, 0, GH_VALUE_OPTIONS);
  if (commandIndex === -1) return;
  if (words[commandIndex].unknown) {
    out.push(UNREADABLE);
    return;
  }
  const command = words[commandIndex].text;
  if (command === 'alias') {
    const subIndex = nextPositional(words, commandIndex + 1, GH_VALUE_OPTIONS);
    if (subIndex === -1) return;
    if (words[subIndex].unknown) out.push(UNREADABLE);
    else if (words[subIndex].text === 'set' || words[subIndex].text === 'import') out.push(GH_ALIAS);
    return;
  }
  if (command === 'pr') {
    // Only the pr subcommand decides merge (and checkout): an option value such as `--base merge` is not a command.
    const subIndex = nextPositional(words, commandIndex + 1, GH_VALUE_OPTIONS);
    if (subIndex === -1) return;
    if (words[subIndex].unknown) {
      out.push(UNREADABLE);
      return;
    }
    const subcommand = words[subIndex].text;
    if (subcommand === 'merge') out.push(MERGE);
    else if (subcommand === 'checkout') ctx.scan.branchMoved = true;
    return;
  }
  // The API that merges is read by its path or mutation; an unreadable argument could be either.
  if (command === 'api') {
    const rest = words.slice(commandIndex + 1);
    if (rest.some((w) => w.unknown)) out.push(UNREADABLE);
    else if (rest.some((w) => /merge/i.test(w.text))) out.push(MERGE);
  }
}

// The command word of a simple command. The words before it are assignments, options, numbers, reserved words and prefix wrappers;
// the value of an option of a wrapper is skipped too. `env -S` carries a whole command line: it is returned as split.
function commandStart(words) {
  let i = 0;
  let wrapper = null;
  while (i < words.length) {
    const text = words[i].text;
    if (wrapper === 'env' && ENV_SPLIT.test(text)) {
      const attached = text.replace(ENV_SPLIT, '');
      if (attached !== '') return { index: words.length, split: { text: attached, unknown: words[i].unknown } };
      return { index: words.length, split: words[i + 1] ?? null };
    }
    if (WRAPPER_VALUE_OPTIONS.get(wrapper)?.has(text)) {
      i += 2;
      continue;
    }
    if (PREFIX_WRAPPERS.has(executableName(text))) {
      wrapper = executableName(text);
      i += 1;
    } else if (ASSIGNMENT.test(text) || text.startsWith('-') || NUMBER.test(text) || RESERVED_BEFORE_COMMAND.has(text)) {
      i += 1;
    } else {
      break;
    }
  }
  return { index: i, split: null };
}

// Checks one simple command: its words in order, from the command word (see commandStart).
function checkWords(tokens, src, ctx, out, depth) {
  ctx.checkTime();
  const words = tokens.map((token) => valueOf(token, src));
  const { index: i, split } = commandStart(words);
  if (split) {
    if (split.unknown) out.push(UNREADABLE);
    else scanText(split.text, ctx, out, depth + 1);
    return;
  }
  if (i >= words.length) return;
  const rest = words.slice(i + 1);
  const command = words[i];
  if (command.unknown) {
    if (rest.some((w) => w.unknown || w.text === 'push' || w.text === 'merge')) out.push(UNREADABLE);
    return;
  }
  const name = executableName(command.text);
  if (DIRECTORY_COMMANDS.has(name) || words.slice(0, i).some((w) => REDIRECT_VARIABLE.test(w.text))
    || (EXPORTERS.has(name) && rest.some((w) => REDIRECT_VARIABLE.test(w.text)))) {
    ctx.scan.redirected = true;
  }
  // git or gh under xargs: the input appends words to the command, so the command is not known.
  if ((name === 'git' || name === 'gh') && words.slice(0, i).some((w) => executableName(w.text) === 'xargs')) {
    out.push(UNREADABLE);
    return;
  }
  // A directory option of a wrapper before git (env -C dir git push) runs the push in another repository: the push is refused as a wrapped push.
  const repoWrapped = words.slice(0, i).some((w) => DIRECTORY_WRAPPER_OPTION.test(w.text));
  if (name === 'git') checkGit(rest, ctx, out, repoWrapped);
  else if (name === 'gh') checkGh(rest, ctx, out);
  else if (name === 'eval') {
    if (rest.some((w) => w.undecoded)) out.push(UNREADABLE);
    else scanText(rest.map((w) => w.text).join(' '), ctx, out, depth + 1);
  } else if (name === 'trap') {
    const action = trapActionIndex(rest.map((w) => w.text));
    if (action !== -1) {
      if (rest[action].undecoded) out.push(UNREADABLE);
      else scanText(rest[action].text, ctx, out, depth + 1);
    }
  } else if (SHELLS.has(name)) {
    const option = rest.findIndex((w) => SHELL_TEXT_OPTION.test(w.text));
    if (option !== -1 && rest[option + 1] !== undefined) {
      if (rest[option + 1].undecoded) out.push(UNREADABLE);
      else scanText(rest[option + 1].text, ctx, out, depth + 1);
    }
  } else scanArgs(rest, ctx, out);
}

// A command this guard does not read runs the git or gh words among its words: a wrapper it does not list (setsid, flock, stdbuf, doas, find -exec)
// or a program it does not know. Each git or gh word starts its command, read as a direct command, but a push behind such a command is refused:
// the wrapper may change what runs. A word that is not known next to push or merge makes the command unreadable.
function scanArgs(rest, ctx, out) {
  if (rest.some((w) => w.unknown) && rest.some((w) => w.text === 'push' || w.text === 'merge')) {
    out.push(UNREADABLE);
    return;
  }
  for (let k = 0; k < rest.length; k += 1) {
    ctx.checkTime();
    if (rest[k].unknown) continue;
    const name = executableName(rest[k].text);
    if (name === 'git') checkGit(rest.slice(k + 1), ctx, out, true);
    else if (name === 'gh') checkGh(rest.slice(k + 1), ctx, out);
  }
}

// Splits a list of tokens into its simple commands (the words between operators). A redirection is not a word of the command, and
// its target is the word after it, unless it is a here-document (whose target is in the token and is not a separate word).
function simpleCommands(tokens) {
  const lists = [];
  let current = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'op') {
      if (current.length) lists.push(current);
      current = [];
    } else if (token.type === 'redir') {
      if (token.target === undefined && tokens[i + 1]?.type === 'word') i += 1;
    } else if (token.type === 'word') {
      current.push(token);
    }
  }
  if (current.length) lists.push(current);
  return lists;
}

function scanText(text, ctx, out, depth) {
  if (depth > MAX_DEPTH) {
    out.push(UNREADABLE);
    return;
  }
  const parsed = tokenizeBash(text);
  const unreadable = parsed.errors.length > 0 || parsed.heredocs.some((h) => !h.terminated);
  if (unreadable) {
    if (/\b(push|merge)\b/.test(text)) out.push(UNREADABLE);
    return;
  }
  for (const list of simpleCommands(parsed.tokens)) checkWords(list, text, ctx, out, depth);
  // Substitutions and process substitutions run their own commands; each of their command lists is checked once here. An unquoted
  // here-document body is expanded, so its substitutions run too.
  const visit = (part) => {
    if ((part.kind === 'cmdsub' || part.kind === 'backtick' || part.kind === 'procsub') && part.tokens) {
      for (const list of simpleCommands(part.tokens)) checkWords(list, text, ctx, out, depth);
    }
  };
  walkBashParts(parsed.tokens, visit);
  for (const doc of parsed.heredocs) if (!doc.quoted && doc.parts) walkParts(doc.parts, visit);
}

// The reason a command is refused under the PR flow, or null when every part of it is allowed. checkTime is called for each command read; it throws when
// the time to read is over.
export function prFlowViolation(command, context, checkTime = () => {}) {
  const ctx = { ...context, checkTime };
  // A first pass finds whether the command changes the directory or the repository anywhere in it: a push after such a change does not
  // run in the hook's directory. The second pass checks the pushes with that known.
  const found = { branchMoved: false, allowedPushes: 0, redirected: false };
  scanText(command, { ...ctx, scan: found }, [], 0);
  const out = [];
  const scan = { branchMoved: false, allowedPushes: 0, redirected: false };
  scanText(command, { ...ctx, scan }, out, 0);
  // The branch is read once from the hook cwd: a push that runs after a command which moved HEAD or a branch would send another branch.
  if (scan.branchMoved && scan.allowedPushes > 0) out.push(PUSH_AFTER_BRANCH);
  if (found.redirected && scan.allowedPushes > 0) out.push(PUSH_AFTER_CHANGE);
  return out[0] ?? null;
}

export function prFlowMessage(reason) {
  return [
    `Git guardrail: blocked "${reason}" under the team PR flow.`,
    'A team worker pushes only its own branch (omc-team/<team>/<worker>) with HEAD or that branch as the refspec,',
    'never merges a pull request, and never pushes to the base branch.',
    'Open the pull request with gh pr create and leave the merge to the leader.',
  ].join('\n');
}
