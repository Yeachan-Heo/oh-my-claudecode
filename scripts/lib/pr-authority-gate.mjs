// Gate before `gh pr create` (OMC_PR_AUTHORITY_GATE=1, wired in scripts/pre-tool-enforcer.mjs). The Claude Code settings files are read
// as JSON at the base and at the head of the pull request; a change that adds an allow entry, a hook or a key that runs code or widens
// access, or that removes a deny or ask rule, refuses the command. Written for OMC, not ported.
// The command is read with bash-segments.mjs. Before a gh pr create that is read, a cd, a git step that moves HEAD or the index, and a
// gh pr checkout are followed: a step that may bring a settings change into the branch refuses the call. A command that cannot be read
// is compared with the default base, and refused when its text shows such a step.
// Exports: evaluatePrAuthorityGate(command, cwd) -> null (no decision) or { reason } for a deny.

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { splitSimpleCommands } from './bash-segments.mjs';

const ACK = 'OMC_PR_AUTHORITY_ACK=1';
const DEFAULT_BASE = 'origin/HEAD';
// A hung git (a fsmonitor, a slow mount) must not stall the hook that waits for this gate. The timeout is a read failure, so the call is denied.
const GIT_TIMEOUT_MS = 5000;
const SETTINGS_PATHSPEC = ':(top,glob)**/.claude/settings*.json';
// Words that run the word after them: env, command, sudo and nohup, with their own options and NAME=value arguments.
const WRAPPERS = new Set(['env', 'command', 'sudo', 'nohup']);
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
const SEPARATE_CALL = 'Run gh pr create in a separate call.';
const ACK_BEFORE_GH = new RegExp(`${ACK}\\s+gh\\s`);
const PR_CREATE_TEXT = /\bgh\b[\s\S]*?\bpr\s+(?:create|new)\b/;
const CHAIN_CD = /(?:^|[;&|(\n])\s*(?:cd|pushd|popd)\s/;
const CHAIN_GIT = new RegExp(`(?:^|[;&|(\\n])\\s*git\\b[^;&|()\\n]*\\b(?:${[...HEAD_OR_INDEX_STEPS].join('|')})\\b`);
const CHAIN_GH_CHECKOUT = /(?:^|[;&|(\n])\s*gh\b[^;&|()\n]*\bpr\s+(?:checkout|co)\b/;

// A refusal of the gate. Its message is the reason shown to the agent.
class Refusal extends Error {}

function refuse(message) {
  throw new Refusal(message);
}

// A settings file that exists but is not valid JSON. The gate cannot compare it, so the call is refused with a reason that names it.
class InvalidSettingsError extends Error {}

function widenedReason(file) {
  return `This branch adds an allow rule or a hook to ${file.slice(0, 200)}, or sets a key that runs code or widens access, or removes a deny or ask rule from it, so gh pr create is refused. Maintainers review those changes. Put OMC_PR_AUTHORITY_ACK=1 in front of the command to open the pull request anyway.`;
}

function baseName(word) {
  return word.slice(word.lastIndexOf('/') + 1);
}

// The index of the command word of a segment, past wrappers, NAME=value words, options and the duration of timeout; -1 when there is none.
function commandIndex(words) {
  let start = 0;
  while (start < words.length) {
    const word = words[start];
    if (WRAPPERS.has(word) || ASSIGNMENT.test(word) || word.startsWith('-')) {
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

// The words of a segment from gh on, and the action after pr (create, new, checkout, ...); null when the segment does not run gh pr.
// A path such as /usr/bin/gh counts as gh, and gh's own -R or --repo option may come before pr.
function ghPr(words) {
  const start = commandIndex(words);
  if (start < 0 || baseName(words[start]) !== 'gh') return null;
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

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS });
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

// The head of --head: a branch of this repository. A fork (owner:branch) names no commit here.
function resolveHead(cwd, name) {
  return name.includes(':') ? null : resolveBranch(cwd, name);
}

function topOf(cwd) {
  return git(cwd, ['rev-parse', '--show-toplevel']).trim();
}

// Whether a settings file of the repository is modified, staged or untracked. A commit or an add can then carry it into HEAD.
function settingsDirty(cwd) {
  return git(cwd, ['status', '--porcelain=v1', '-uall', '--', SETTINGS_PATHSPEC]).trim() !== '';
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
  ['disableAllHooks'],
  ['sandbox'],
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
  return items;
}

// The deny and ask rules of a settings file: removing one of them widens what runs without a prompt.
function restrictions(settings) {
  const items = new Set();
  for (const kind of ['deny', 'ask']) {
    const rules = settings?.permissions?.[kind];
    if (Array.isArray(rules)) for (const rule of rules) items.add(`${kind} ${JSON.stringify(rule)}`);
  }
  return items;
}

// The first settings file that the head widens against the base, or undefined. A base or a head that names no commit is a read failure.
function widenedFile(cwd, base, head) {
  const baseSha = resolveBranch(cwd, base);
  const headSha = head === undefined ? commitOf(cwd, 'HEAD') : resolveHead(cwd, head);
  if (!baseSha || !headSha) {
    refuse(`The settings diff against "${base.slice(0, 100)}" cannot be read, so gh pr create is refused. Pass --base and --head naming a branch that exists locally or as origin/<branch>.`);
  }
  return changedSettings(cwd, baseSha, headSha).find(({ before, after }) => {
    const known = grants(before);
    const kept = restrictions(after);
    return [...grants(after)].some((item) => !known.has(item)) || [...restrictions(before)].some((item) => !kept.has(item));
  });
}

// The directory a cd or a git -C names, resolved against the directory before it. A word the shell may expand cannot be read exactly.
function plainPath(word, from) {
  if (word === undefined || word === '' || EXPANDED.test(word)) {
    refuse(`The directory "${(word ?? '').slice(0, 100)}" before gh pr create cannot be read exactly, so gh pr create is refused. ${SEPARATE_CALL}`);
  }
  return resolve(from, word);
}

// The directory gh runs in, and the steps before it that move HEAD or the index, each with the directory it runs in. A cd moves the
// directory, unless it is in a pipeline, where it runs in a subshell. A git -C names the directory of its own step.
function followChain(segments, end, cwd) {
  let dir = cwd;
  const steps = [];
  for (let i = 0; i < end; i += 1) {
    const { words, assignments, operatorBefore } = segments[i];
    if (assignments.some((assignment) => LOCATION_VARIABLE.test(assignment))) {
      refuse(`The command sets GIT_DIR, GIT_WORK_TREE or GIT_INDEX_FILE before gh pr create, so the repository it reads cannot be checked. ${SEPARATE_CALL}`);
    }
    const start = commandIndex(words);
    if (start < 0) continue;
    const following = segments[i + 1].operatorBefore;
    const piped = operatorBefore === '|' || operatorBefore === '|&' || following === '|' || following === '|&';
    const name = baseName(words[start]);
    if (name === 'pushd' || name === 'popd') {
      refuse(`The command changes the directory with ${name} before gh pr create, so it cannot be checked. ${SEPARATE_CALL}`);
    } else if (name === 'cd') {
      const target = words.slice(start + 1).find((word) => !word.startsWith('-'));
      const moved = plainPath(target, dir);
      if (!piped) dir = moved;
    } else if (name === 'git') {
      let gitDir = dir;
      let j = start + 1;
      while (j < words.length && words[j].startsWith('-')) {
        if (words[j] === '-C') {
          gitDir = plainPath(words[j + 1], gitDir);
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
  return { dir, steps };
}

// git commit with only options (and the values of the options that take one) commits the index as it is; a pathspec commits a file of the worktree.
function commitTakesOnlyIndex(args) {
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i];
    if (word === '--') return false;
    if (COMMIT_VALUE_OPTIONS.has(word)) i += 1;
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

// A command the splitter cannot read. Its steps are not followed, so a cd, a git step or a gh pr checkout in its text refuses the call;
// otherwise the branch is compared with the default base in the given directory.
function checkUnreadable(command, cwd) {
  if (!PR_CREATE_TEXT.test(command) || ACK_BEFORE_GH.test(command)) return;
  if (CHAIN_CD.test(command) || CHAIN_GIT.test(command) || CHAIN_GH_CHECKOUT.test(command)) {
    refuse(`The command cannot be split into simple commands, and it may change the directory or HEAD before gh pr create, so gh pr create is refused. ${SEPARATE_CALL}`);
  }
  const widened = widenedFile(cwd, DEFAULT_BASE, undefined);
  if (widened) refuse(widenedReason(widened.file));
}

function checkPrCreate(command, cwd) {
  const parsed = splitSimpleCommands(command);
  if (!parsed.ok) {
    checkUnreadable(command, cwd);
    return;
  }
  for (let end = 0; end < parsed.segments.length; end += 1) {
    const { words, assignments } = parsed.segments[end];
    const pr = ghPr(words);
    if (!pr || !PR_CREATE.has(pr.action) || assignments.includes(ACK)) continue;
    const { dir, steps } = followChain(parsed.segments, end, cwd);
    checkSteps(dir, steps);
    const widened = widenedFile(dir, optionValue(pr.words, '--base', '-B') ?? DEFAULT_BASE, optionValue(pr.words, '--head', '-H'));
    if (widened) refuse(widenedReason(widened.file));
  }
}

export function evaluatePrAuthorityGate(command, cwd) {
  try {
    checkPrCreate(command, cwd);
    return null;
  } catch (error) {
    if (error instanceof Refusal) return { reason: `[PR AUTHORITY] ${error.message}` };
    if (error instanceof InvalidSettingsError) {
      return {
        reason: `[PR AUTHORITY] ${error.message}, so the gate cannot compare it and gh pr create is refused. Fix the JSON, or put OMC_PR_AUTHORITY_ACK=1 in front of the command to open the pull request anyway.`,
      };
    }
    // The git state cannot be read (no repository, a timeout, a missing commit), so the pull request is not opened.
    return {
      reason: '[PR AUTHORITY] The git state for gh pr create cannot be read, so gh pr create is refused. Pass --base and --head naming a branch that exists locally or as origin/<branch>.',
    };
  }
}
