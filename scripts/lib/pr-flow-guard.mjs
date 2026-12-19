// Enforcement of the team worker PR flow (OMC_TEAM_PR_FLOW=1 with OMC_TEAM_WORKER set), used by scripts/git-guardrails.mjs.
// A worker may push only its own branch omc-team/<team>/<worker>, with HEAD or that branch as the refspec. It may not
// merge a pull request (gh pr merge) and may not push to any other branch. Pushes into another repository (git -C,
// --git-dir, --work-tree) are refused. A command this reader cannot read is refused when it may run push or merge.

import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { ansiValue, tokenizeBash, walkBashParts, wordValue } from './shell-parse.mjs';

const UNREADABLE = 'command that cannot be read';
const MERGE = 'gh pr merge';
const PUSH = 'git push outside the worker branch';
const MAX_DEPTH = 8;
// Git global options that take a value in the next word (the `=` forms carry it inline).
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
// Git global options that change which repository is pushed: a push with one of them is refused.
const GIT_REPO_OPTIONS = new Set(['-C', '--git-dir', '--work-tree']);
// Push options that take a value in the next word.
const PUSH_VALUE_OPTIONS = new Set(['--repo', '--push-option', '-o', '--receive-pack', '--exec']);
// Push options that can rewrite or delete a remote branch, or send more than the worker branch.
const PUSH_REFUSED_OPTIONS = new Set(['--force', '--mirror', '--delete', '--all', '--tags', '--prune']);
const PUSH_REFUSED_PREFIXES = ['--force-with-lease', '--force-if-includes'];
const SHELLS = new Set(['sh', 'bash', 'dash', 'ash', 'ksh', 'zsh', 'mksh', 'rbash', 'yash', 'fish', 'csh', 'tcsh']);
// Words that may stand before the command without being it.
const PREFIX_WRAPPERS = new Set(['env', 'command', 'exec', 'nohup', 'time', 'nice', 'timeout', 'sudo', 'xargs']);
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

// The PR flow context of one hook call, or null when the flow is off (or the process is not a team worker).
export function prFlowContext(env, cwd) {
  if (env.OMC_TEAM_PR_FLOW !== '1') return null;
  const worker = env.OMC_TEAM_WORKER;
  if (typeof worker !== 'string' || !worker.includes('/')) return null;
  return { ownBranch: `omc-team/${worker}`, current: currentBranch(cwd) };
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

// True when a git push with these arguments (the words after `push`) sends only the worker branch from the worker branch.
export function pushAllowed(args, ctx) {
  if (!ctx || !ctx.ownBranch || ctx.current !== ctx.ownBranch) return false;
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (PUSH_REFUSED_OPTIONS.has(arg) || PUSH_REFUSED_PREFIXES.some((p) => arg.startsWith(p))) return false;
    if (/^-[^-]+$/.test(arg) && /[fd]/.test(arg.slice(1))) return false;
    if (PUSH_VALUE_OPTIONS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    positional.push(arg);
  }
  // positional[0] is the remote; the rest are refspecs. No refspec pushes the current branch, which is the worker branch.
  return positional.slice(1).every((refspec) => refspecTargetsOwn(refspec, ctx.ownBranch));
}

// The text of a word and whether it is known. A $'...' escape that does not decode and an expansion (a variable, a substitution)
// make the text unknown; the literal text stands in for it.
function valueOf(word, src) {
  let unknown = false;
  const text = word.parts.map((part) => {
    if (part.kind === 'ansi') {
      const decoded = ansiValue(part.text);
      if (decoded === null) {
        unknown = true;
        return '';
      }
      return decoded;
    }
    if (part.kind === 'lit' || part.kind === 'single') return wordValue({ parts: [part] }, src);
    if (part.kind === 'double' && part.parts.every((p) => p.kind === 'lit')) return wordValue({ parts: [part] }, src);
    unknown = true;
    return wordValue({ parts: [part] }, src);
  }).join('');
  return { text, unknown };
}

function checkGit(words, ctx, out) {
  let repoRedirect = false;
  let j = 0;
  while (j < words.length && words[j].text.startsWith('-')) {
    const flag = words[j].text;
    if (GIT_REPO_OPTIONS.has(flag) || flag.startsWith('--git-dir=') || flag.startsWith('--work-tree=')) repoRedirect = true;
    j += GIT_VALUE_OPTIONS.has(flag) ? 2 : 1;
  }
  if (j >= words.length) return;
  if (words[j].unknown) {
    out.push(UNREADABLE);
    return;
  }
  if (words[j].text === 'push') {
    const args = words.slice(j + 1).map((w) => w.text);
    if (repoRedirect || !pushAllowed(args, ctx)) out.push(PUSH);
  }
}

function checkGh(words, out) {
  // The first two words that are not options name the command: a variable there is not known.
  const positional = words.filter((w) => !w.text.startsWith('-')).slice(0, 2);
  if (positional.some((w) => w.unknown)) {
    out.push(UNREADABLE);
    return;
  }
  const texts = words.map((w) => w.text);
  for (let k = 0; k + 1 < texts.length; k += 1) {
    if (texts[k] === 'pr' && texts[k + 1] === 'merge') {
      out.push(MERGE);
      return;
    }
  }
}

// Checks one simple command: its words in order. Prefix assignments, options, numbers and wrappers are skipped to reach the command.
function checkWords(tokens, src, ctx, out, depth) {
  const words = tokens.map((token) => valueOf(token, src));
  let i = 0;
  while (i < words.length && (ASSIGNMENT.test(words[i].text) || words[i].text.startsWith('-') || NUMBER.test(words[i].text) || PREFIX_WRAPPERS.has(basename(words[i].text)))) i += 1;
  if (i >= words.length) return;
  const rest = words.slice(i + 1);
  const command = words[i];
  if (command.unknown) {
    if (rest.some((w) => w.unknown || w.text === 'push' || w.text === 'merge')) out.push(UNREADABLE);
    return;
  }
  const name = basename(command.text);
  if (name === 'git') checkGit(rest, ctx, out);
  else if (name === 'gh') checkGh(rest, out);
  else if (name === 'eval') scanText(rest.map((w) => w.text).join(' '), ctx, out, depth + 1);
  else if (SHELLS.has(name)) {
    const option = rest.findIndex((w) => SHELL_TEXT_OPTION.test(w.text));
    if (option !== -1 && rest[option + 1] !== undefined) scanText(rest[option + 1].text, ctx, out, depth + 1);
  }
}

// Splits a list of tokens into its simple commands (the words between operators).
function simpleCommands(tokens) {
  const lists = [];
  let current = [];
  for (const token of tokens) {
    if (token.type === 'op') {
      if (current.length) lists.push(current);
      current = [];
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
  // Substitutions and process substitutions run their own commands; each of their command lists is checked once here.
  walkBashParts(parsed.tokens, (part) => {
    if ((part.kind === 'cmdsub' || part.kind === 'backtick' || part.kind === 'procsub') && part.tokens) {
      for (const list of simpleCommands(part.tokens)) checkWords(list, text, ctx, out, depth);
    }
  });
}

// The reason a command is refused under the PR flow, or null when every part of it is allowed.
export function prFlowViolation(command, ctx) {
  const out = [];
  scanText(command, ctx, out, 0);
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
