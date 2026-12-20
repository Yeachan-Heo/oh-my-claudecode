// Gate before `gh pr create` (OMC_PR_AUTHORITY_GATE=1, wired in scripts/pre-tool-enforcer.mjs). The Claude Code settings files are read
// as JSON at the base and at HEAD; an allow entry or a hook that the branch adds refuses the command. Written for OMC, not ported.
// The command is read with bash-segments.mjs, so only plain simple commands are seen; a subshell or a substitution is not.
// Exports: evaluatePrAuthorityGate(command, cwd) -> null (no decision) or { reason } for a deny.

import { execFileSync } from 'node:child_process';
import { splitSimpleCommands } from './bash-segments.mjs';

const ACK = 'OMC_PR_AUTHORITY_ACK=1';
const DEFAULT_BASE = 'origin/HEAD';

function prCreateSegment(command) {
  const parsed = splitSimpleCommands(command);
  if (!parsed.ok) return null;
  return parsed.segments.find((s) => s.words[0] === 'gh' && s.words[1] === 'pr' && s.words[2] === 'create') ?? null;
}

// The base named by --base (or -B), in either spelling; origin/HEAD when none is given.
function baseOf(words) {
  for (let i = 3; i < words.length; i += 1) {
    if ((words[i] === '--base' || words[i] === '-B') && i + 1 < words.length) return words[i + 1];
    if (words[i].startsWith('--base=')) return words[i].slice('--base='.length);
  }
  return DEFAULT_BASE;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

// The parsed settings file at a revision, or null when the file is not there. Invalid JSON throws.
function settingsAt(cwd, rev, file) {
  let text;
  try {
    text = git(cwd, ['show', `${rev}:${file}`]);
  } catch {
    return null;
  }
  return JSON.parse(text);
}

// The settings files changed between the merge base and HEAD, each read at both ends. The pathspec is anchored at the top of the
// repository, so a run from a subdirectory sees the root's files too.
function changedSettings(cwd, base) {
  if (base.startsWith('-')) throw new Error(`base "${base}" is not a branch`);
  const mergeBase = git(cwd, ['merge-base', base, 'HEAD']).trim();
  const files = git(cwd, ['diff', '--name-only', '--no-renames', mergeBase, 'HEAD', '--', ':(top).claude/settings*.json'])
    .split('\n')
    .filter(Boolean);
  return files.map((file) => ({ file, before: settingsAt(cwd, mergeBase, file), after: settingsAt(cwd, 'HEAD', file) }));
}

// What a settings file lets run without a prompt: each allow entry, and each hook of each group under each event.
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
      return [...grants(after)].some((item) => !known.has(item));
    });
  } catch {
    // The branch cannot be compared with the base, so the pull request is not opened until the base is named.
    return {
      reason: `[PR AUTHORITY] The settings diff against "${base.slice(0, 100)}" cannot be read, so gh pr create is refused. Pass --base <branch> that exists locally.`,
    };
  }
  if (!widened) return null;
  return {
    reason: `[PR AUTHORITY] This branch adds an allow rule or a hook to ${widened.file.slice(0, 200)}, so gh pr create is refused. Maintainers review those changes. Put OMC_PR_AUTHORITY_ACK=1 in front of the command to open the pull request anyway.`,
  };
}
