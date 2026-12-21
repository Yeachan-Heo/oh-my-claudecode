/**
 * Git and GitHub CLI output. The list of commands follows the rtk table (Apache-2.0, docs/guide/resources/
 * what-rtk-covers.md); the code is written here. `git stash list` is not filtered: its entries lose about 15% only.
 */

import { formatDirectoryGroups, groupByDirectory } from './grouped.mjs';

const SECTION = /^(Changes to be committed|Changes not staged for commit|Untracked files|Unmerged paths|Ignored files):$/;
const SECTION_PREFIX = { 'Changes to be committed': 'staged ', 'Changes not staged for commit': 'unstaged ' };
const SECTION_KIND = { 'Untracked files': 'untracked', 'Unmerged paths': 'unmerged' };
// The seven two-letter codes of an unmerged path (git status --short during a merge, rebase or conflicting stash pop).
const UNMERGED_CODES = new Set(['DD', 'AA', 'AU', 'UD', 'UA', 'DU', 'UU']);
const LONG_ENTRY = /^\t([a-z][a-z ]+?):\s+(.+)$/;
const SHORT_ENTRY = /^([ MADRCTU?!]{2}) (.+)$/;
const SHORT_LABEL = { M: 'modified', A: 'new file', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange', U: 'unmerged', '?': 'untracked' };
const COMMIT = /^commit ([0-9a-f]{40})(?: |$)/;
const DECORATION = /^([-=_*~─━═])\1{4,}$/;

// Long and short `git status`. Each state is one line with its directories; the hint lines and the branch lines stay.
// A change keeps its side in the label (`staged modified`, `unstaged modified`); untracked and unmerged paths have their own.
function gitStatus(text) {
  const header = [];
  const footer = [];
  const groups = new Map();
  let section = '';
  let entries = 0;
  const add = (label, path) => {
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(path);
    entries++;
  };
  for (const line of text.split('\n')) {
    const heading = SECTION.exec(line);
    if (heading) {
      section = SECTION_KIND[heading[1]] ?? SECTION_PREFIX[heading[1]] ?? '';
      continue;
    }
    if (section === 'untracked' && line.startsWith('\t')) {
      add('untracked', line.slice(1));
      continue;
    }
    const long = line.startsWith('\t') ? LONG_ENTRY.exec(line) : null;
    if (long) {
      add(section === 'unmerged' ? 'unmerged' : `${section}${long[1]}`, long[2]);
      continue;
    }
    const short = SHORT_ENTRY.exec(line);
    if (short) {
      const code = short[1];
      const [staged, worktree] = code;
      if (code === '??') add('untracked', short[2]);
      else if (code === '!!') add(code, short[2]);
      else if (UNMERGED_CODES.has(code)) add('unmerged', short[2]);
      else {
        if (staged !== ' ') add(`staged ${SHORT_LABEL[staged] ?? staged}`, short[2]);
        if (worktree !== ' ') add(`unstaged ${SHORT_LABEL[worktree] ?? worktree}`, short[2]);
      }
      continue;
    }
    if (line.trim() === '' || line.startsWith(' ') || line.startsWith('\t')) continue;
    (entries === 0 ? header : footer).push(line);
  }
  if (entries === 0) return null;
  const out = [...header];
  for (const [label, paths] of groups) {
    out.push(`${label} (${paths.length}):`, ...formatDirectoryGroups(groupByDirectory(paths)));
  }
  return [...out, ...footer].join('\n');
}

// Hash, author and subject of each commit. The body and the merge lines go. Once a line that is not part of the
// message follows a commit (diff, stat, file names), the rest of that commit passes unchanged. Any other output passes unchanged.
function gitLog(text) {
  if (!text.split('\n').some((line) => COMMIT.test(line))) return text;
  const out = [];
  let commit = null;
  let kept = false;
  for (const line of text.split('\n')) {
    const match = COMMIT.exec(line);
    if (match) {
      commit = { hash: match[1].slice(0, 7), author: '', subject: null, dated: false };
      out.push(commit);
      kept = false;
      continue;
    }
    if (commit === null || kept) {
      out.push(line);
    } else if (line.startsWith('Author: ')) {
      commit.author = line.slice(8).replace(/\s*<[^>]*>$/, '');
    } else if (line.startsWith('Date:')) {
      commit.dated = true;
    } else if (commit.dated && commit.subject === null && line.startsWith('    ') && line.trim() !== '') {
      commit.subject = line.trim();
    } else if (line.trim() !== '' && !line.startsWith('    ') && !line.startsWith('Merge: ')) {
      kept = true;
      out.push(line);
    }
  }
  return out
    .map((item) => (typeof item === 'string' ? item : `${item.hash} ${item.author}${item.subject === null ? '' : `: ${item.subject}`}`))
    .join('\n');
}

// Context lines stay only next to a change in a hunk; the index lines of the file headers go. Other lines stay.
function gitDiff(text) {
  const lines = text.split('\n');
  const inHunk = [];
  let hunk = false;
  for (const line of lines) {
    if (line.startsWith('@@ ')) hunk = true;
    else if (line.startsWith('diff --git ') || line.startsWith('diff --cc ') || line.startsWith('@@@ ') || COMMIT.test(line)) hunk = false;
    inHunk.push(hunk);
  }
  const changed = (i) => i >= 0 && i < lines.length && inHunk[i] && (lines[i].startsWith('+') || lines[i].startsWith('-'));
  const out = [];
  let omitted = 0;
  lines.forEach((line, i) => {
    if (!inHunk[i] && line.startsWith('index ')) return;
    if (inHunk[i] && line.startsWith(' ') && !changed(i - 1) && !changed(i + 1)) {
      omitted++;
      return;
    }
    if (omitted > 0) {
      out.push(`[... ${omitted} context lines omitted]`);
      omitted = 0;
    }
    out.push(line);
  });
  if (omitted > 0) out.push(`[... ${omitted} context lines omitted]`);
  return out.join('\n');
}

// Blank runs shrink to one line; the lines of ASCII decoration go.
function ghPrView(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (DECORATION.test(line)) continue;
    if (line.trim() === '' && out.length > 0 && out[out.length - 1].trim() === '') continue;
    out.push(line);
  }
  return out.join('\n');
}

// Passing checks become one line of names; every other check line stays as it is.
function ghPrChecks(text) {
  const out = [];
  const passed = [];
  let at = -1;
  for (const line of text.split('\n')) {
    const cells = line.split('\t');
    if (cells.length >= 4 && cells[1] === 'pass') {
      passed.push(cells[0]);
      if (at < 0) {
        at = out.length;
        out.push('');
      }
      continue;
    }
    out.push(line);
  }
  if (at >= 0) out[at] = `passed (${passed.length}): ${passed.join(', ')}`;
  return out.join('\n');
}

export const GIT_FILTERS = [
  {
    id: 'git-status',
    match: /^git status(\s|$)/,
    apply: (text) => gitStatus(text) ?? text,
    fixtures: [{ file: 'git-status.txt', command: 'git status' }],
  },
  {
    id: 'git-log',
    match: /^git log(\s|$)/,
    apply: gitLog,
    fixtures: [{ file: 'git-log.txt', command: 'git log -5' }],
  },
  {
    id: 'git-diff',
    match: /^git (diff|show)(\s|$)/,
    apply: gitDiff,
    fixtures: [{ file: 'git-diff.txt', command: 'git diff HEAD~1' }],
  },
  {
    id: 'gh-pr-view',
    match: /^gh pr view(\s|$)/,
    apply: ghPrView,
    fixtures: [{ file: 'gh-pr-view.txt', command: 'gh pr view 12' }],
  },
  {
    id: 'gh-pr-checks',
    match: /^gh pr checks(\s|$)/,
    apply: ghPrChecks,
    fixtures: [{ file: 'gh-pr-checks.txt', command: 'gh pr checks 12' }],
  },
];
