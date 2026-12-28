// Gate before `gh pr create` (OMC_PR_AUTHORITY_GATE=1, wired in scripts/pre-tool-enforcer.mjs). The Claude Code settings files are read
// as JSON at the base and at HEAD; a change that adds an allow entry, a hook or a key that runs code or widens access, or that removes a
// deny or ask rule, refuses the command. Written for OMC, not ported.
// The command is read with its line continuations joined and the bodies of quoted here-documents removed, then split by bash-segments.mjs.
// A simple command that is a gh pr create, and a bash, sh, zsh, eval or xargs command whose words hold the text of one, is checked: a cd,
// a git step that moves HEAD or the index, and a gh pr checkout before it are followed, and the --base and --head of a gh pr create are
// compared when they are literal branch names (origin/HEAD and HEAD by default). Any other command is not checked.
// A command that cannot be split is searched for the text of gh pr create. With exactly one such create, its literal --base and --head (long
// form) on the same line are compared; otherwise only the current branch is compared, and the refusal asks for a separate call or the ACK.
// Exports: evaluatePrAuthorityGate(command, cwd, tool) -> null (no decision) or { reason } for a deny; tool is Bash (default) or PowerShell.
// evaluatePrCreateAfterOtherCommand(command) -> the same shape, for a bash command of a sandbox_batch that follows another command of the batch.

import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { splitSimpleCommands } from './bash-segments.mjs';
import { decodedWordValue, tokenizeBash } from './shell-parse.mjs';

const ACK = 'OMC_PR_AUTHORITY_ACK=1';
// PowerShell has no ACK=1 assignment: the ACK is $env:OMC_PR_AUTHORITY_ACK=1 on the line directly before one gh pr create, in the same call.
// Spaces may stand around the =, and gh may take -R or --repo before pr.
const POWERSHELL_ACK = /\$env:OMC_PR_AUTHORITY_ACK[ \t]*=[ \t]*(["']?)1\1[ \t]*(?:;|\r?\n)[ \t]*(?:&[ \t]+)?(?=(?:"(?:[^"\r\n]*[\\/])?gh(?:\.exe)?"|'(?:[^'\r\n]*[\\/])?gh(?:\.exe)?'|(?:\S*[\\/])?gh(?:\.exe)?)(?:[ \t]+(?:-R|--repo)(?:[ \t]+|=)\S+)*[ \t]+pr[ \t]+(?:create|new)\b)/gi;
// A gh pr create whose command word is a Windows path. Bash reads \ as an escape, so the path is written with / before the splitter sees it:
// unquoted (C:\tools\gh.exe) here, quoted ("C:\tools\gh.exe") in POWERSHELL_QUOTED_GH_PATH. Only the word before gh pr create is changed.
const POWERSHELL_GH_PATH = /(^|[\s;&|(])((?:[^\s;&|()"'`\\]*\\)+)(gh(?:\.exe)?)(?=[ \t]+(?:(?:-R|--repo)(?:[ \t]+|=)\S+[ \t]+)*pr[ \t]+(?:create|new)\b)/gi;
const POWERSHELL_QUOTED_GH_PATH = /(["'])([^"'\r\n]*\\[^"'\r\n]*)\1(?=[ \t]+(?:(?:-R|--repo)(?:[ \t]+|=)\S+[ \t]+)*pr[ \t]+(?:create|new)\b)/gi;
// PowerShell's call operator before a gh command word, unquoted or in quotes: & "C:\Program Files\GitHub CLI\gh.exe" pr create. Bash reads &
// as a separator, so the operator is dropped where a statement starts and the command reads as a plain gh pr create.
const POWERSHELL_CALL_OPERATOR = /(^|[;|(\r\n])[ \t]*&[ \t]+(?=(?:"(?:[^"\r\n]*[\\/])?gh(?:\.exe)?"|'(?:[^'\r\n]*[\\/])?gh(?:\.exe)?'|(?:\S*[\\/])?gh(?:\.exe)?)(?:[ \t]+(?:-R|--repo)(?:[ \t]+|=)\S+)*[ \t]+pr[ \t]+(?:create|new)\b)/gi;
const DEFAULT_BASE = 'origin/HEAD';
// A hung git (a fsmonitor, a slow mount) must not stall the hook that waits for this gate. The timeout is a read failure, so the call is denied.
const GIT_TIMEOUT_MS = 5000;
const SETTINGS_PATHSPEC = ':(top,glob)**/.claude/settings*.json';
// Words that run the word after them: env, command, sudo, nohup, time, exec and nice, with their own options and NAME=value arguments.
const WRAPPERS = new Set(['env', 'command', 'sudo', 'nohup', 'time', 'exec', 'nice']);
// The options of a wrapper that take their value in the next word: nice -n N and exec -a NAME. The value is skipped with the option.
const WRAPPER_VALUE_OPTIONS = new Map([
  ['nice', new Set(['-n', '--adjustment'])],
  ['exec', new Set(['-a'])],
]);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
// The duration word of timeout(1), skipped so that the command after it is read.
const DURATION = /^\d+(\.\d+)?[smhd]?$/;
// A word the shell may expand before git or cd sees it.
const EXPANDED = /[$`~*?[]/;
const LOCATION_VARIABLE = /^GIT_(DIR|WORK_TREE|INDEX_FILE)=/;
// git subcommands that move HEAD or change the index: a later commit in the same repository can carry a settings change from them.
const HEAD_OR_INDEX_STEPS = new Set([
  'add', 'am', 'apply', 'cherry-pick', 'checkout', 'commit', 'merge', 'mv', 'pull', 'rebase', 'read-tree', 'reset', 'restore', 'revert', 'rm',
  'stash', 'switch', 'update-ref',
]);
// git commit options that take a value, so the word after one is not a pathspec.
const COMMIT_VALUE_OPTIONS = new Set([
  '-m', '-F', '-c', '-C', '-t', '--message', '--file', '--reuse-message', '--reedit-message', '--fixup', '--squash', '--author', '--date',
  '--template', '--cleanup', '--trailer',
]);
const PR_CREATE = new Set(['create', 'new']);
const PR_CHECKOUT = new Set(['checkout', 'co']);
// The commands that run the text of their words as a command (a shell with -c, eval) or as arguments (xargs).
const TEXT_RUNNERS = new Set(['bash', 'sh', 'zsh', 'eval', 'xargs']);
const SEPARATE_CALL = 'Run gh pr create in a separate call.';
// gh pr create or gh pr new in a text, also inside quotes or a command substitution. The match stops at a separator, so it is one command.
const PR_CREATE_TEXT = /\bgh\b[^;&|()\n`]*?\bpr\s+(?:create|new)\b/g;
const ISSUE_CREATE_START = /^(?:\S*\/)?gh\s+issue\s+create\b/;
// A word that may write a settings file: the .claude directory or a path inside it.
const SETTINGS_WORD = /(?:^|[\s/])\.claude(?:\/|\s|$)/;
// A value of --base or --head that is a literal branch name. Only such a value is compared; any other value is not read, and the default is compared.
const LITERAL_BRANCH = /^[\w.\/@:+-]+$/;
// A quoted here-document inside a double-quoted command substitution, "$(cat <<'DELIM' ... DELIM)". The body is text, not a command, so the
// whole form is replaced by one plain word before the command is read. The delimiter line must be followed at once by the closing ")".
const HEREDOC_IN_QUOTES = /"\$\(cat <<(['"])(\w+)\1\n(?:(?!\2\n)[^\n]*\n)*?\2\n\)"/g;
// Any other quoted here-document: its operator, the rest of its line, its body and its delimiter line. Only the operator and the body are removed.
const HEREDOC_QUOTED = /<<-?(['"])(\w+)\1([^\n]*)\n(?:(?!\t*\2(?:\n|$))[^\n]*\n)*?\t*\2(\n|$)/g;
// A here-document whose line runs text: an eval, source, shell, interpreter, xargs or ssh name as any word of the line, a . as a command
// word, a command substitution, a process substitution, or a backtick. Its body is kept, so the command is read with it.
const EXEC_COMMAND = /(?:^|[\s/;&|(`])(?:eval|source|bash|sh|zsh|dash|ksh|xargs|python3?|perl|ruby|node|ssh)(?=[\s;&|)`]|$)|(?:^\s*|[;&|(`]\s*|\b(?:then|do|else)\s+)(?:(?:[A-Za-z_]\w*=\S*|env|command|nohup|sudo|time)\s+)*\.(?=[\s;&|)`]|$)/;
const EXEC_SUBSTITUTION = /\$\(|`|<\(/;

// Whether the line of a here-document runs its body. Quoted text is removed before the command word is looked for, so a name in quotes is text.
function runsCommand(line) {
  return EXEC_COMMAND.test(line.replace(/"[^"]*"|'[^']*'/g, '_')) || EXEC_SUBSTITUTION.test(line);
}
// The text before a "$(cat <<'DELIM' form: eval, source or bash -c runs its output, and so does the start of a command.
const EXEC_BEFORE =
  /(?:\beval|\bsource|(?:^|\s)-[A-Za-z]*c)\s+$|(?:^|[;&|(\n]|\b(?:then|do|else)\b)\s*(?:(?:[A-Za-z_]\w*=\S*|env|command|nohup|sudo|time|timeout\s+\S+)\s+)*$/;

// A refusal of the gate. Its message is the reason shown to the agent.
class Refusal extends Error {}

function refuse(message) {
  throw new Refusal(message);
}

// A settings file that exists but is not valid JSON. The gate cannot compare it, so the call is refused with a reason that names it.
class InvalidSettingsError extends Error {}

// The ACK as the tool reads it: PowerShell takes the $env: form written directly before gh pr create.
function ackPhrase(tool) {
  return tool === 'PowerShell'
    ? '$env:OMC_PR_AUTHORITY_ACK=1; directly before gh pr create in the same call'
    : 'OMC_PR_AUTHORITY_ACK=1 in front of the command';
}

function widenedReason(file, tool) {
  return `This branch adds an allow rule or a hook to ${file.slice(0, 200)}, or sets a key that runs code or widens access, or removes a deny or ask rule from it, so gh pr create is refused. Maintainers review those changes. Put ${ackPhrase(tool)} to open the pull request anyway.`;
}

function baseName(word) {
  return word.slice(word.lastIndexOf('/') + 1);
}

// gh as the command word: gh, or gh.exe as Windows names it. The case of the name is not compared.
function isGhName(word) {
  return /^gh(?:\.exe)?$/i.test(baseName(word));
}

// The index of the command word of a segment, past wrappers, NAME=value words, options and the duration of timeout; -1 when there is none.
function commandIndex(words) {
  let start = 0;
  while (start < words.length) {
    const word = words[start];
    if (start > 0 && WRAPPER_VALUE_OPTIONS.get(words[start - 1])?.has(word)) {
      start += 2;
    } else if (WRAPPERS.has(word) || ASSIGNMENT.test(word) || word.startsWith('-')) {
      start += 1;
    } else if (word === 'timeout') {
      start += 1;
      if (start < words.length && DURATION.test(words[start])) start += 1;
    } else {
      break;
    }
  }
  return start < words.length ? start : -1;
}

// The name of the command a segment runs (its base name), or '' when it has none.
function commandName(words) {
  const start = commandIndex(words);
  return start < 0 ? '' : baseName(words[start]);
}

// The words of a segment from gh on, and the action after pr (create, new, checkout, ...); null when the segment does not run gh pr.
// A path such as /usr/bin/gh or gh.exe counts as gh, and gh's own -R or --repo option may come before pr.
function ghPr(words) {
  const start = commandIndex(words);
  if (start < 0 || !isGhName(words[start])) return null;
  let next = start + 1;
  while (next < words.length) {
    const word = words[next];
    if (word === '-R' || word === '--repo') next += 2;
    else if (word.startsWith('--repo=') || (word.startsWith('-R') && !word.startsWith('--'))) next += 1;
    else break;
  }
  if (words[next] !== 'pr') return null;
  return { words: words.slice(start), action: words[next + 1] ?? '' };
}

// The value of a gh option, given as --name value, --name=value, -X value, -Xvalue or -X=value. The last one wins; undefined when absent.
function optionValue(words, long, short) {
  let value;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (word === long || word === short) {
      value = i + 1 < words.length ? words[i + 1] : '';
      i += 1;
    } else if (word.startsWith(`${long}=`)) {
      value = word.slice(long.length + 1);
    } else if (!word.startsWith('--') && word.startsWith(short) && word.length > short.length) {
      value = word.slice(short.length).replace(/^=/, '');
    }
  }
  return value;
}

// The branch a --base or --head names when its value is a literal branch name; otherwise the fallback (the default comparison).
function branchOption(words, long, short, fallback) {
  const value = optionValue(words, long, short);
  return value !== undefined && LITERAL_BRANCH.test(value) ? value : fallback;
}

function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS });
}

// The commit a revision names, or null when it names none.
function commitOf(cwd, rev) {
  try {
    return git(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]).trim();
  } catch {
    return null;
  }
}

// A branch named by --base or --head. gh opens the pull request against the remote branch, so origin/<name> is read before the local name.
function resolveBranch(cwd, name) {
  if (name === '' || name.startsWith('-')) return null;
  if (name === 'HEAD') return commitOf(cwd, 'HEAD');
  return commitOf(cwd, `origin/${name}`) ?? commitOf(cwd, name);
}

// The heads of --head: HEAD when it is absent, and for a branch name the commits of origin/<branch> and of the local <branch>, each that
// exists. A fork's branch (owner:branch) is read by its name, so both commits are compared; the pull request may open either.
function headCommits(cwd, name) {
  if (name === undefined || name === 'HEAD') return [commitOf(cwd, 'HEAD')];
  const branch = name.slice(name.indexOf(':') + 1);
  if (branch === '' || branch.startsWith('-')) return [null];
  return [commitOf(cwd, `origin/${branch}`), commitOf(cwd, branch)];
}

function topOf(cwd) {
  return git(cwd, ['rev-parse', '--show-toplevel']).trim();
}

// Whether a settings file of the repository is modified, staged or untracked. A commit or an add can then carry it into HEAD.
function settingsDirty(cwd) {
  return git(cwd, ['--no-optional-locks', 'status', '--porcelain=v1', '-uall', '--', SETTINGS_PATHSPEC]).trim() !== '';
}

// The parsed settings file at a revision, or null when the tree does not hold the file. A byte order mark is skipped.
// cat-file reads the blob as stored, so no textconv filter of the repository can change the text that is parsed.
// The path is relative to the top of the repository, as git diff prints it, so the reads run there.
function settingsAt(top, rev, file, label) {
  let text;
  try {
    text = git(top, ['cat-file', 'blob', `${rev}:${file}`]);
  } catch (error) {
    // A file the tree does not hold is absent. A blob that cannot be read is an error, never an empty file.
    if (git(top, ['ls-tree', '-z', rev, '--', file]) === '') return null;
    throw error;
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new InvalidSettingsError(`The settings file ${file.slice(0, 200)} at ${label} is not valid JSON`);
  }
}

// The settings files changed between the merge base and the head, each read at both ends.
function changedSettings(cwd, baseSha, headSha) {
  const top = topOf(cwd);
  const mergeBase = git(cwd, ['merge-base', baseSha, headSha]).trim();
  const files = git(cwd, ['diff', '--name-only', '--no-renames', mergeBase, headSha, '--', SETTINGS_PATHSPEC])
    .split('\n')
    .filter(Boolean);
  return files.map((file) => ({
    file,
    before: settingsAt(top, mergeBase, file, 'the base'),
    after: settingsAt(top, headSha, file, 'HEAD'),
  }));
}

// Settings that run code or widen access without a prompt. Every leaf under these paths is a grant, so an added or changed value widens.
const PRIVILEGE_PATHS = [
  ['permissions', 'defaultMode'],
  ['permissions', 'additionalDirectories'],
  ['statusLine'],
  ['apiKeyHelper'],
  ['awsAuthRefresh'],
  ['awsCredentialExport'],
  ['otelHeadersHelper'],
  ['env'],
  ['mcpServers'],
  ['enableAllProjectMcpServers'],
  ['enabledPlugins'],
];

// Each leaf of a value as one item: an array entry, a scalar, or the key path of an object's member.
function addLeaves(items, path, value) {
  if (Array.isArray(value)) {
    for (const entry of value) items.add(`${path} ${JSON.stringify(entry)}`);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) addLeaves(items, `${path}.${key}`, inner);
  } else {
    items.add(`${path} ${JSON.stringify(value)}`);
  }
  return items;
}

// What a settings file lets run without a prompt: each allow entry, each hook of each group under each event, and each leaf under PRIVILEGE_PATHS.
function grants(settings) {
  const items = new Set();
  const allow = settings?.permissions?.allow;
  if (Array.isArray(allow)) for (const rule of allow) items.add(`allow ${JSON.stringify(rule)}`);
  for (const [event, groups] of Object.entries(settings?.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      for (const hook of group?.hooks ?? []) items.add(`hook ${event} ${JSON.stringify(group.matcher ?? '')} ${JSON.stringify(hook)}`);
    }
  }
  for (const path of PRIVILEGE_PATHS) {
    const value = path.reduce((node, key) => node?.[key], settings);
    if (value !== undefined) addLeaves(items, path.join('.'), value);
  }
  // sandbox.enabled true is a restriction (see restrictions); enabled false turns the sandbox off, and the other sandbox keys let commands run outside it.
  const { sandbox, disableAllHooks } = settings ?? {};
  if (sandbox !== null && typeof sandbox === 'object' && !Array.isArray(sandbox)) {
    for (const [key, value] of Object.entries(sandbox)) {
      if (key !== 'enabled') addLeaves(items, `sandbox.${key}`, value);
      else if (value === false) items.add('sandbox.enabled false');
    }
  } else if (sandbox !== undefined) {
    addLeaves(items, 'sandbox', sandbox);
  }
  // disableAllHooks: true turns every hook off, so it is a grant; false changes nothing.
  if (disableAllHooks === true) items.add('disableAllHooks true');
  return items;
}

// The deny and ask rules of a settings file: removing one of them widens what runs without a prompt.
function restrictions(settings) {
  const items = new Set();
  for (const kind of ['deny', 'ask']) {
    const rules = settings?.permissions?.[kind];
    if (Array.isArray(rules)) for (const rule of rules) items.add(`${kind} ${JSON.stringify(rule)}`);
  }
  // Turning sandbox.enabled off, or removing it, removes this restriction.
  if (settings?.sandbox?.enabled === true) items.add('sandbox.enabled true');
  return items;
}

// The first settings file that the head widens against the base, or undefined. A base or a head that names no commit is a read failure.
function widenedFile(cwd, base, head) {
  const baseSha = resolveBranch(cwd, base);
  const headShas = headCommits(cwd, head).filter(Boolean);
  if (!baseSha || headShas.length === 0) {
    refuse(`The settings diff against "${base.slice(0, 100)}" cannot be read, so gh pr create is refused. Pass --base and --head naming a branch that exists locally or as origin/<branch>.`);
  }
  for (const headSha of headShas) {
    const widened = changedSettings(cwd, baseSha, headSha).find(({ before, after }) => {
      const known = grants(before);
      const kept = restrictions(after);
      return [...grants(after)].some((item) => !known.has(item)) || [...restrictions(before)].some((item) => !kept.has(item));
    });
    if (widened) return widened;
  }
  return undefined;
}

// The directory a cd or a git -C names, resolved against the directory before it. A word the shell may expand cannot be read exactly.
// A leading ~ is the home directory only where the shell expands it; a quoted ~ (quotedTilde) is text, so it cannot be read exactly.
function plainPath(word, from, quotedTilde) {
  const tilde = word === '~' || (word?.startsWith('~/') ?? false);
  if (word === undefined || word === '' || (tilde && quotedTilde) || EXPANDED.test(tilde ? word.slice(1) : word)) {
    refuse(`The directory "${(word ?? '').slice(0, 100)}" before gh pr create cannot be read exactly, so gh pr create is refused. ${SEPARATE_CALL}`);
  }
  return resolve(from, tilde ? homedir() + word.slice(1) : word);
}

// The directory gh runs in, and the steps before it that move HEAD or the index, each with the directory it runs in. A cd moves the
// directory, unless it is in a pipeline, where it runs in a subshell. A git -C names the directory of its own step. A settings write is a
// redirect target of any command, or a word of a command other than git (the arguments of a git step are not writes: its message may name .claude).
function followChain(segments, end, cwd, quotedTilde) {
  let dir = cwd;
  const steps = [];
  let namesSettings = false;
  for (let i = 0; i < end; i += 1) {
    const { words, assignments, operatorBefore, redirects } = segments[i];
    const start = commandIndex(words);
    const name = start < 0 ? '' : baseName(words[start]);
    const writes = redirects.some((redirect) => SETTINGS_WORD.test(redirect.target));
    if (writes || (name !== 'git' && words.some((word) => SETTINGS_WORD.test(word)))) namesSettings = true;
    if (assignments.some((assignment) => LOCATION_VARIABLE.test(assignment))) {
      refuse(`The command sets GIT_DIR, GIT_WORK_TREE or GIT_INDEX_FILE before gh pr create, so the repository it reads cannot be checked. ${SEPARATE_CALL}`);
    }
    if (start < 0) continue;
    const following = segments[i + 1].operatorBefore;
    const piped = operatorBefore === '|' || operatorBefore === '|&' || following === '|' || following === '|&';
    if (name === 'pushd' || name === 'popd') {
      refuse(`The command changes the directory with ${name} before gh pr create, so it cannot be checked. ${SEPARATE_CALL}`);
    } else if (name === 'cd') {
      const target = words.slice(start + 1).find((word) => !word.startsWith('-'));
      const moved = plainPath(target, dir, quotedTilde);
      if (!piped) dir = moved;
    } else if (name === 'git') {
      let gitDir = dir;
      let j = start + 1;
      while (j < words.length && words[j].startsWith('-')) {
        if (words[j] === '-C') {
          gitDir = plainPath(words[j + 1], gitDir, quotedTilde);
          j += 2;
        } else if (words[j] === '-c') {
          j += 2;
        } else if (words[j].startsWith('--git-dir') || words[j].startsWith('--work-tree')) {
          refuse(`The command names ${words[j].slice(0, 100)} before gh pr create, so the repository it reads cannot be checked. ${SEPARATE_CALL}`);
        } else {
          j += 1;
        }
      }
      if (HEAD_OR_INDEX_STEPS.has(words[j])) steps.push({ dir: gitDir, sub: words[j], args: words.slice(j + 1) });
    } else {
      const pr = ghPr(words);
      if (pr && PR_CHECKOUT.has(pr.action)) steps.push({ dir, sub: 'gh pr checkout', args: [] });
    }
  }
  return { dir, steps, namesSettings };
}

// A short option cluster that ends in an option taking a value (-m, -am, -sm, -F, -C, -c): the word after it is that value.
const VALUE_SHORT_OPTION = /^-[A-Za-z]*[mFCc]$/;

// git commit with only options (and the values of the options that take one) commits the index as it is; a pathspec commits a file of the worktree.
function commitTakesOnlyIndex(args) {
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i];
    if (word === '--') return false;
    if (COMMIT_VALUE_OPTIONS.has(word) || VALUE_SHORT_OPTION.test(word)) i += 1;
    else if (!word.startsWith('-')) return false;
  }
  return true;
}

// A step that cannot bring a settings change into HEAD: a commit of the index without a pathspec, or an add without --force.
function stepIsHarmless(step) {
  if (step.sub === 'commit') return commitTakesOnlyIndex(step.args);
  if (step.sub === 'add') return !step.args.some((word) => word === '--force' || /^-[A-Za-z]*f[A-Za-z]*$/.test(word));
  return false;
}

// Refuses when a step of the same repository as gh may change HEAD or the index with a settings change. The steps of another repository
// do not touch the branch gh opens, and a harmless step is allowed only while no settings file of the repository is modified.
function checkSteps(cwd, steps) {
  if (steps.length === 0) return;
  const top = topOf(cwd);
  const dirty = settingsDirty(cwd);
  for (const step of steps) {
    if (topOf(step.dir) !== top) continue;
    if (dirty || !stepIsHarmless(step)) {
      refuse(`The command changes HEAD or the index before gh pr create (${step.sub}) in this repository, and the settings files may change with it, so gh pr create is refused. ${SEPARATE_CALL}`);
    }
  }
}

// Removes the bodies of quoted here-documents, except those that a command runs. The operator and the body go; a command in the same line
// that follows the operator stays, and the line break after the delimiter becomes a list separator, so the commands after it are read too.
function stripHeredocBodies(command) {
  return command
    .replace(HEREDOC_IN_QUOTES, (match, ...groups) => {
      // The replacer receives the offset and the whole text after the groups.
      const [offset, whole] = groups.slice(-2);
      return EXEC_BEFORE.test(whole.slice(0, offset)) ? match : '"HEREDOC"';
    })
    .replace(HEREDOC_QUOTED, (match, quote, delimiter, rest, end, offset, whole) => {
      const line = whole.slice(whole.lastIndexOf('\n', offset - 1) + 1, offset) + rest;
      if (runsCommand(line)) return match;
      return end === '\n' ? `${rest}\n` : rest;
    });
}

// The text as the splitter reads it: line continuations joined, then the bodies of quoted here-documents removed.
function readableText(command) {
  return stripHeredocBodies(command.replace(/\\\n/g, ' '));
}

// Whether a text holds gh pr create or gh pr new outside a gh issue command.
function hasPrCreateText(text) {
  return [...text.matchAll(PR_CREATE_TEXT)].some((match) => !ISSUE_CREATE_START.test(match[0]));
}

// Whether the text before a match, since the last ;, &, | or newline, holds the ACK as a word: the ACK is then in front of gh pr create.
function ackBefore(text, index) {
  const tail = text.slice(0, index).match(/[^;&|\n]*$/)[0];
  return tail.split(/\s+/).includes(ACK);
}

// The check of the current branch alone: HEAD against origin/HEAD, as a plain pull request is compared.
function checkCurrentBranch(cwd, tool) {
  const widened = widenedFile(cwd, DEFAULT_BASE, undefined);
  if (widened) refuse(widenedReason(widened.file, tool));
}

// Whether an index lies inside a backtick command substitution: an odd number of unescaped backticks come before it.
function insideBackticks(command, index) {
  return (command.slice(0, index).match(/(?<!\\)`/g) ?? []).length % 2 === 1;
}

// The words of an unreadable command from its gh pr create up to the next operator, read by the tokenizer: a quoted title or body is one
// word, and its quotes are removed. An expansion stays as written, so it is no literal branch. Inside backticks the text ends at the closing
// backtick. An error that starts after the first operator lies in text past the end of the command (the ')' or quote that closes a
// substitution), so it does not hide the words before it. Any other error gives no words: the default base and the current branch are compared.
function unreadableWords(command, index) {
  let text = command.slice(index);
  if (insideBackticks(command, index)) {
    const close = text.indexOf('`');
    if (close >= 0) text = text.slice(0, close);
  }
  const { tokens, errors } = tokenizeBash(text);
  const stop = tokens.find((token) => token.type === 'op')?.start ?? text.length;
  if (errors.some((error) => error.start < stop)) return [];
  const words = [];
  for (const token of tokens) {
    if (token.type === 'op') break;
    if (token.type === 'word') words.push(decodedWordValue(token, text) ?? '');
  }
  return words;
}

function unreadableMessage(tool) {
  return `The command cannot be read exactly, so gh pr create is refused. Run gh pr create in a separate call without substitutions, or put ${ackPhrase(tool)}.`;
}

// The matches of gh pr create or gh pr new in a text the splitter cannot read: not a gh issue create, and without the ACK in front of it.
function unreadableCreates(command) {
  return [...command.matchAll(PR_CREATE_TEXT)].filter(
    (match) => !ISSUE_CREATE_START.test(match[0]) && !ackBefore(command, match.index),
  );
}

// A command the splitter cannot read. Its text is searched for gh pr create; a match in a gh issue create, or with the ACK in front of it, is not
// checked. With exactly one such create, its literal --base and --head are compared; otherwise the default base and the current branch are
// compared. A base or head that does not resolve is refused with the reason for an unreadable command.
function checkUnreadable(command, cwd, tool) {
  const creates = unreadableCreates(command);
  if (creates.length === 0) return;
  const words = creates.length === 1 ? unreadableWords(command, creates[0].index) : [];
  let widened;
  try {
    widened = widenedFile(
      cwd,
      branchOption(words, '--base', '-B', DEFAULT_BASE),
      branchOption(words, '--head', '-H', undefined),
    );
  } catch (error) {
    if (error instanceof Refusal) refuse(unreadableMessage(tool));
    throw error;
  }
  if (widened) refuse(widenedReason(widened.file, tool));
}

// The segments of a parsed command that run gh pr create or gh pr new, and the text runners (bash, sh, zsh, eval, xargs) whose words hold that
// text. Each is { end, pr }: the index of the segment, and the words of its gh command, or null for a text runner. A segment with the ACK in
// front of it is skipped. The gate of one command and the batch check both read the command this way.
function prCreateSegments(segments) {
  const found = [];
  segments.forEach(({ words, assignments }, end) => {
    if (assignments.includes(ACK)) return;
    const pr = ghPr(words);
    if (pr !== null && PR_CREATE.has(pr.action)) {
      found.push({ end, pr });
    } else if (TEXT_RUNNERS.has(commandName(words)) && hasPrCreateText(words.join(' '))) {
      // A text runner whose words hold the text of gh pr create runs it: it is checked like an unreadable command, with the current branch.
      found.push({ end, pr: null });
    }
  });
  return found;
}

function checkPrCreate(command, cwd, tool) {
  const parsed = splitSimpleCommands(command, { newlineSeparates: true });
  if (!parsed.ok) {
    checkUnreadable(command, cwd, tool);
    return;
  }
  const quotedTilde = /["']~/.test(command);
  for (const { end, pr } of prCreateSegments(parsed.segments)) {
    const { dir, steps, namesSettings } = followChain(parsed.segments, end, cwd, quotedTilde);
    // A commit or an add may carry a file that an earlier word of the command named and wrote; that is not followed, so it refuses.
    if (namesSettings && steps.length > 0) {
      refuse(`The command names a .claude path before a git step that may commit it, so gh pr create is refused. ${SEPARATE_CALL}`);
    }
    checkSteps(dir, steps);
    if (pr === null) {
      checkCurrentBranch(dir, tool);
      continue;
    }
    const widened = widenedFile(
      dir,
      branchOption(pr.words, '--base', '-B', DEFAULT_BASE),
      branchOption(pr.words, '--head', '-H', undefined),
    );
    if (widened) refuse(widenedReason(widened.file, tool));
  }
}

// PowerShell reads $env:OMC_PR_AUTHORITY_ACK=1 as a command word, which the splitter refuses. Directly before gh pr create it becomes the
// bash form, so the same check reads it; anywhere else the text stays as written and the command is unreadable.
function powerShellAck(command) {
  return command.replace(POWERSHELL_ACK, 'OMC_PR_AUTHORITY_ACK=1 ');
}

// The backslashes of a gh command word written as a Windows path become /, so the tokenizer keeps them and baseName names gh.
function powerShellPaths(command) {
  return command
    .replace(POWERSHELL_CALL_OPERATOR, '$1')
    .replace(POWERSHELL_GH_PATH, (match, before, dir, name) => `${before}${dir.replace(/\\/g, '/')}${name}`)
    .replace(POWERSHELL_QUOTED_GH_PATH, (match, quote, inner) =>
      /(?:^|[\\/])gh(?:\.exe)?$/i.test(inner) ? `${quote}${inner.replace(/\\/g, '/')}${quote}` : match);
}

// A bash command of a sandbox_batch after the first one. The batch runs its commands in order and the gate reads each command alone, so a settings
// change made by an earlier command is not seen by the check of a gh pr create after it. A gh pr create segment of such a command is refused, as
// checkPrCreate reads it, except one with the ACK in front of it: the ACK confirms its own command only. A command the splitter cannot read is
// refused when its text holds gh pr create, as checkUnreadable reads it. The pull request then goes in a separate call.
export function evaluatePrCreateAfterOtherCommand(command) {
  const text = readableText(command);
  const parsed = splitSimpleCommands(text, { newlineSeparates: true });
  const found = parsed.ok ? prCreateSegments(parsed.segments).length > 0 : unreadableCreates(text).length > 0;
  if (!found) return null;
  return { reason: `[PR AUTHORITY] gh pr create comes after another command of this sandbox_batch, and that command may change the settings files before it, so gh pr create is refused. ${SEPARATE_CALL}` };
}

export function evaluatePrAuthorityGate(command, cwd, tool = 'Bash') {
  try {
    checkPrCreate(readableText(tool === 'PowerShell' ? powerShellPaths(powerShellAck(command)) : command), cwd, tool);
    return null;
  } catch (error) {
    if (error instanceof Refusal) return { reason: `[PR AUTHORITY] ${error.message}` };
    if (error instanceof InvalidSettingsError) {
      return {
        reason: `[PR AUTHORITY] ${error.message}, so the gate cannot compare it and gh pr create is refused. Fix the JSON, or put ${ackPhrase(tool)} to open the pull request anyway.`,
      };
    }
    // The git state cannot be read (no repository, a timeout, a missing commit), so the pull request is not opened.
    return {
      reason: '[PR AUTHORITY] The git state for gh pr create cannot be read, so gh pr create is refused. Pass --base and --head naming a branch that exists locally or as origin/<branch>.',
    };
  }
}
