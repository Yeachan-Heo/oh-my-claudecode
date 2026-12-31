/**
 * Git and GitHub CLI output. The list of commands follows the rtk table (Apache-2.0, docs/guide/resources/
 * what-rtk-covers.md); the code is written here. `git stash list` is not filtered: its entries lose about 15% only.
 * A command that reads a file (`git show REV:path`), asks for a machine or fixed format (`--porcelain`, `-s`, `--format`,
 * `--pretty`) or a word diff (`--word-diff`, `--color-words`) gets no filter: its output is read as it is.
 */

import { formatDirectoryGroups, groupByDirectory } from './grouped.mjs';

const SECTION = /^(Changes to be committed|Changes not staged for commit|Untracked files|Unmerged paths|Ignored files):$/;
const SECTION_PREFIX = { 'Changes to be committed': 'staged ', 'Changes not staged for commit': 'unstaged ' };
const SECTION_KIND = { 'Untracked files': 'untracked', 'Unmerged paths': 'unmerged', 'Ignored files': 'ignored' };
// The seven two-letter codes of an unmerged path (git status --short during a merge, rebase or conflicting stash pop).
const UNMERGED_CODES = new Set(['DD', 'AA', 'AU', 'UD', 'UA', 'DU', 'UU']);
const LONG_ENTRY = /^\t([a-z][a-z ]+?):\s+(.+)$/;
const SHORT_ENTRY = /^([ MADRCTU?!]{2}) (.+)$/;
const SHORT_LABEL = { M: 'modified', A: 'new file', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange', U: 'unmerged', '?': 'untracked' };
const COMMIT = /^commit ([0-9a-f]{40})(?: |$)/;
const GIT_STATUS_REFUSE = /\s--(?:porcelain|short)(?:=\S*)?(?=\s|$)|\s-[a-zA-Z]*[sz][a-zA-Z]*(?=\s|$)/;
const GIT_LOG_REFUSE = /\s--(?:format|pretty|word-diff|color-words|color)(?:=\S*)?(?=\s|$)|\s(?!-)\S*:\S/;

// Long and short `git status`. Each state is one line with its directories; the hint lines go, the branch lines and the
// rebase lines stay. A rename, a directory entry and a path with a space are kept whole, since their paths do not group.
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
    if ((section === 'untracked' || section === 'ignored') && line.startsWith('\t')) {
      add(section, line.slice(1));
      continue;
    }
    const long = line.startsWith('\t') ? LONG_ENTRY.exec(line) : null;
    if (long) {
      add(section === 'unmerged' ? 'unmerged' : `${section}${long[1]}`, long[2]);
      continue;
    }
    const short = SHORT_ENTRY.exec(line);
    // A rebase line (`   pick abc1234 ...`) matches the shape with a blank two-letter code: git never writes one for a path.
    if (short && short[1] !== '  ') {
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
    if (line.trim() === '' || line.startsWith('  (')) continue;
    (entries === 0 ? header : footer).push(line);
  }
  if (entries === 0) return null;
  const out = [...header];
  for (const [label, paths] of groups) {
    const whole = (path) => path.includes(' -> ') || path.endsWith('/') || /\s/.test(path);
    out.push(`${label} (${paths.length}):`, ...formatDirectoryGroups(groupByDirectory(paths.filter((path) => !whole(path)))), ...paths.filter(whole));
  }
  return [...out, ...footer].join('\n');
}

// Hash, author, date and message of each commit. The commit line becomes `hash author, date`; the message lines, the blank lines
// inside it and the merge lines stay. Once a line that is not part of the message follows a commit (diff, stat, file names),
// the rest of that commit passes unchanged. Any other output passes unchanged.
function gitLog(text) {
  if (!text.split('\n').some((line) => COMMIT.test(line))) return text;
  const out = [];
  let commit = null;
  let kept = false;
  for (const line of text.split('\n')) {
    const match = COMMIT.exec(line);
    if (match) {
      commit = { hash: match[1].slice(0, 7), author: '', date: '', body: [] };
      out.push(commit);
      kept = false;
      continue;
    }
    if (commit === null || kept) {
      out.push(line);
    } else if (line.startsWith('Author: ')) {
      commit.author = line.slice(8).replace(/\s*<[^>]*>$/, '');
    } else if (line.startsWith('Date:')) {
      commit.date = line.slice(5).trim();
    } else if (line.startsWith('    ') || line.trim() === '' || line.startsWith('Merge: ')) {
      commit.body.push(line);
    } else {
      kept = true;
      out.push(line);
    }
  }
  return out
    .map((item) => {
      if (typeof item === 'string') return item;
      const body = [...item.body];
      while (body.length > 0 && body[0].trim() === '') body.shift();
      while (body.length > 0 && body[body.length - 1].trim() === '') body.pop();
      const head = `${item.hash} ${item.author}${item.date === '' ? '' : `, ${item.date}`}`;
      return [head, ...body].join('\n');
    })
    .join('\n');
}

// Context lines stay only next to a change in a hunk; the index lines of the file headers go. Other lines stay. Only a commit
// with its patch, or a patch, is cut: any other output (a `--stat` table, a file read) passes unchanged.
function gitDiff(text) {
  const first = text.split('\n').find((line) => line.trim() !== '') ?? '';
  if (!COMMIT.test(first) && !first.startsWith('diff ')) return text;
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
    refuse: GIT_STATUS_REFUSE,
    apply: (text) => gitStatus(text) ?? text,
    fixtures: [{ file: 'git-status.txt', command: 'git status' }],
  },
  {
    id: 'git-log',
    match: /^git log(\s|$)/,
    refuse: GIT_LOG_REFUSE,
    apply: gitLog,
    fixtures: [{ file: 'git-log.txt', command: 'git log -5' }],
  },
  {
    id: 'git-diff',
    match: /^git (diff|show)(\s|$)/,
    refuse: GIT_LOG_REFUSE,
    apply: gitDiff,
    fixtures: [{ file: 'git-diff.txt', command: 'git diff HEAD~1' }],
  },
  {
    id: 'gh-pr-checks',
    match: /^gh pr checks(\s|$)/,
    apply: ghPrChecks,
    fixtures: [{ file: 'gh-pr-checks.txt', command: 'gh pr checks 12' }],
  },
];
