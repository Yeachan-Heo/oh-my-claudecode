// Gate before `gh pr create` (OMC_PR_AUTHORITY_GATE=1, wired in scripts/pre-tool-enforcer.mjs). The branch's diff of the Claude Code
// settings files is read against the base; an added allow rule or hook key refuses the command. Written for OMC, not ported.
// The command is read with bash-segments.mjs, so only plain simple commands are seen; a subshell or a substitution is not.
// Exports: evaluatePrAuthorityGate(command, cwd) -> null (no decision) or { reason } for a deny.

import { execFileSync } from 'node:child_process';
import { splitSimpleCommands } from './bash-segments.mjs';

const ACK = 'OMC_PR_AUTHORITY_ACK=1';
const DEFAULT_BASE = 'origin/HEAD';
// A settings key that widens what runs without a prompt: an allow list or a hook registration.
const WIDENING_KEY = /"(?:allow|hooks)"\s*:/;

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

// Added lines of the settings files between the base and HEAD, each with the file it belongs to.
function addedSettingsLines(cwd, base) {
  if (base.startsWith('-')) throw new Error(`base "${base}" is not a branch`);
  const diff = execFileSync('git', ['diff', '--unified=0', `${base}...HEAD`, '--', '.claude/settings*.json'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  const added = [];
  let file = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      const side = /^\+\+\+ b\/(.+)$/.exec(line);
      file = side ? side[1] : '';
    } else if (line.startsWith('+')) {
      added.push({ file, text: line.slice(1) });
    }
  }
  return added;
}

export function evaluatePrAuthorityGate(command, cwd) {
  const segment = prCreateSegment(command);
  if (!segment || segment.assignments.includes(ACK)) return null;
  const base = baseOf(segment.words);
  let added;
  try {
    added = addedSettingsLines(cwd, base);
  } catch {
    // The branch cannot be compared with the base, so the pull request is not opened until the base is named.
    return {
      reason: `[PR AUTHORITY] The settings diff against "${base.slice(0, 100)}" cannot be read, so gh pr create is refused. Pass --base <branch> that exists locally.`,
    };
  }
  const hit = added.find((line) => WIDENING_KEY.test(line.text));
  if (!hit) return null;
  return {
    reason: `[PR AUTHORITY] This branch adds an allow rule or a hook to ${hit.file.slice(0, 200)}, so gh pr create is refused. Maintainers review those changes. Put OMC_PR_AUTHORITY_ACK=1 in front of the command to open the pull request anyway.`,
  };
}
