/**
 * Git and GitHub CLI output. The list of commands follows the rtk table (Apache-2.0, docs/guide/resources/
 * what-rtk-covers.md); the code is written here. `git stash list` is not filtered: its entries lose about 15% only.
 */

import { formatDirectoryGroups, groupByDirectory } from './grouped.mjs';

const SECTION = /^(Changes to be committed|Changes not staged for commit|Untracked files|Unmerged paths|Ignored files):$/;
const LONG_ENTRY = /^\t([a-z][a-z ]+?):\s+(.+)$/;
const SHORT_ENTRY = /^([ MADRCTU?!]{2}) (.+)$/;
const SHORT_LABEL = { M: 'modified', A: 'new file', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange', U: 'unmerged', '?': 'untracked' };
const COMMIT = /^commit ([0-9a-f]{40})(?: |$)/;
const DECORATION = /^([-=_*~─━═])\1{4,}$/;

// Long and short `git status`. Each state is one line with its directories; the hint lines and the branch lines stay.
function gitStatus(text) {
  const header = [];
  const footer = [];
  const groups = new Map();
  let untracked = false;
  let entries = 0;
  const add = (label, path) => {
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(path);
    entries++;
  };
  for (const line of text.split('\n')) {
    const section = SECTION.exec(line);
    if (section) {
      untracked = section[1] === 'Untracked files';
      continue;
    }
    if (untracked && line.startsWith('\t')) {
      add('untracked', line.slice(1));
      continue;
    }
    const long = line.startsWith('\t') ? LONG_ENTRY.exec(line) : null;
    if (long) {
      add(long[1], long[2]);
      continue;
    }
    const short = SHORT_ENTRY.exec(line);
    if (short) {
      const code = short[1];
      const letter = code[0] === ' ' ? code[1] : code[0];
      add(SHORT_LABEL[letter] ?? code, short[2]);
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

// Hash, author and subject of each commit. The body and the merge lines go. Any other output passes unchanged.
function gitLog(text) {
  if (!text.split('\n').some((line) => COMMIT.test(line))) return text;
  const out = [];
  let commit = null;
  for (const line of text.split('\n')) {
    const match = COMMIT.exec(line);
    if (match) {
      commit = { hash: match[1].slice(0, 7), author: '', subject: null, dated: false };
      out.push(commit);
      continue;
    }
    if (commit === null) {
      out.push(line);
    } else if (line.startsWith('Author: ')) {
      commit.author = line.slice(8).replace(/\s*<[^>]*>$/, '');
    } else if (line.startsWith('Date:')) {
      commit.dated = true;
    } else if (commit.dated && commit.subject === null && line.startsWith('    ') && line.trim() !== '') {
      commit.subject = line.trim();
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
    if (line.startsWith('diff --git ')) hunk = false;
    else if (line.startsWith('@@ ')) hunk = true;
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
