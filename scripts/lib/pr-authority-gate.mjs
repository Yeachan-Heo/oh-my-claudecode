// Gate before `gh pr create` (OMC_PR_AUTHORITY_GATE=1, wired in scripts/pre-tool-enforcer.mjs). The Claude Code settings files are read
// as JSON at the base and at HEAD; a change that adds an allow entry, a hook or a key that runs code or widens access, or that removes
// a deny or ask rule, refuses the command. Written for OMC, not ported.
// The command is read with bash-segments.mjs, so only plain simple commands are seen; a subshell or a substitution is not.
// Exports: evaluatePrAuthorityGate(command, cwd) -> null (no decision) or { reason } for a deny.

import { execFileSync } from 'node:child_process';
import { splitSimpleCommands } from './bash-segments.mjs';

const ACK = 'OMC_PR_AUTHORITY_ACK=1';
const DEFAULT_BASE = 'origin/HEAD';
// A hung git (a fsmonitor, a slow mount) must not stall the hook that waits for this gate. The timeout is a read failure, so the call is denied.
const GIT_TIMEOUT_MS = 5000;
// Words that run the word after them: env, command and sudo, with their own options and NAME=value arguments.
const WRAPPERS = new Set(['env', 'command', 'sudo']);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;

// The words from gh on, when the words of a segment run `gh pr create`; otherwise null. Before gh, a wrapper, a NAME=value argument
// and an option are skipped. A path such as /usr/bin/gh counts as gh, and gh's own -R or --repo option may come before pr.
function ghCallWords(words) {
  let start = 0;
  while (start < words.length && (WRAPPERS.has(words[start]) || ASSIGNMENT.test(words[start]) || words[start].startsWith('-'))) {
    start += 1;
  }
  if (start >= words.length || words[start].slice(words[start].lastIndexOf('/') + 1) !== 'gh') return null;
  let next = start + 1;
  while (next < words.length && (words[next] === '-R' || words[next] === '--repo' || words[next].startsWith('--repo='))) {
    next += words[next] === '-R' || words[next] === '--repo' ? 2 : 1;
  }
  return words[next] === 'pr' && words[next + 1] === 'create' ? words.slice(start) : null;
}

function prCreateSegment(command) {
  const parsed = splitSimpleCommands(command);
  if (!parsed.ok) return null;
  for (const segment of parsed.segments) {
    const words = ghCallWords(segment.words);
    if (words) return { ...segment, words };
  }
  return null;
}

// The base named by --base (or -B), in either spelling; origin/HEAD when none is given.
function baseOf(words) {
  for (let i = 0; i < words.length; i += 1) {
    if ((words[i] === '--base' || words[i] === '-B') && i + 1 < words.length) return words[i + 1];
    if (words[i].startsWith('--base=')) return words[i].slice('--base='.length);
  }
  return DEFAULT_BASE;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS });
}

// A settings file that exists but is not valid JSON. The gate cannot compare it, so the call is refused with a reason that names it.
class InvalidSettingsError extends Error {}

// The parsed settings file at a revision, or null when the file is not there. A byte order mark is skipped.
// cat-file reads the blob as stored, so no textconv filter of the repository can change the text that is parsed.
function settingsAt(cwd, rev, file, label) {
  let text;
  try {
    text = git(cwd, ['cat-file', 'blob', `${rev}:${file}`]);
  } catch {
    return null;
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new InvalidSettingsError(`The settings file ${file.slice(0, 200)} at ${label} is not valid JSON`);
  }
}

// The settings files changed between the merge base and HEAD, each read at both ends. The pathspec is anchored at the top of the
// repository, so a run from a subdirectory sees the root's files too.
function changedSettings(cwd, base) {
  if (base.startsWith('-')) throw new Error(`base "${base}" is not a branch`);
  const mergeBase = git(cwd, ['merge-base', base, 'HEAD']).trim();
  const files = git(cwd, ['diff', '--name-only', '--no-renames', mergeBase, 'HEAD', '--', ':(top).claude/settings*.json'])
    .split('\n')
    .filter(Boolean);
  return files.map((file) => ({
    file,
    before: settingsAt(cwd, mergeBase, file, 'the base'),
    after: settingsAt(cwd, 'HEAD', file, 'HEAD'),
  }));
}

// Settings that run code or widen access without a prompt. Every leaf under these paths is a grant, so an added or changed value widens.
const PRIVILEGE_PATHS = [
  ['permissions', 'defaultMode'],
  ['permissions', 'additionalDirectories'],
  ['statusLine'],
  ['apiKeyHelper'],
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

export function evaluatePrAuthorityGate(command, cwd) {
  const segment = prCreateSegment(command);
  if (!segment || segment.assignments.includes(ACK)) return null;
  const base = baseOf(segment.words);
  let widened;
  try {
    widened = changedSettings(cwd, base).find(({ before, after }) => {
      const known = grants(before);
      const kept = restrictions(after);
      return [...grants(after)].some((item) => !known.has(item)) || [...restrictions(before)].some((item) => !kept.has(item));
    });
  } catch (error) {
    if (error instanceof InvalidSettingsError) {
      return {
        reason: `[PR AUTHORITY] ${error.message}, so the gate cannot compare it and gh pr create is refused. Fix the JSON, or put OMC_PR_AUTHORITY_ACK=1 in front of the command to open the pull request anyway.`,
      };
    }
    // The branch cannot be compared with the base, so the pull request is not opened until the base is named.
    return {
      reason: `[PR AUTHORITY] The settings diff against "${base.slice(0, 100)}" cannot be read, so gh pr create is refused. Pass --base <branch> that exists locally.`,
    };
  }
  if (!widened) return null;
  return {
    reason: `[PR AUTHORITY] This branch adds an allow rule or a hook to ${widened.file.slice(0, 200)}, or sets a key that runs code or widens access, or removes a deny or ask rule from it, so gh pr create is refused. Maintainers review those changes. Put OMC_PR_AUTHORITY_ACK=1 in front of the command to open the pull request anyway.`,
  };
}
