// Durable project registers under the OMC state root: design revisions in <omcRoot>/designs/ and the open-issue register in
// <omcRoot>/ISSUES.md. Used by the design-lineage and issues skill helpers and by the SessionStart indicator.
//
// Adapted from claude-octopus (MIT): portable-skills/skill-issues/SKILL.md (ID format, pattern warning) and
// .claude/skills/skill-design-lineage/SKILL.md (file name, frontmatter fields, chain rules). The storage location,
// the limits and the start indicator are OMC's own.

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

export const DESIGNS_DIR = 'designs';
export const NO_BRANCH = 'no-branch';

// The writer makes `<user>-<branch>-design-<stamp>[-N].md` with user and branch slugs of [A-Za-z0-9._-], so only such a name is a
// revision. Any other name is not written into the context, whatever the text cleaning switch says.
const REVISION_NAME = /^[A-Za-z0-9._-]+-design-\d{8}-\d{6}(?:-(\d+))?\.md$/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;
const FIELD = /^([a-z_]+):\s*(.*)$/;

// The branch HEAD names; `no-branch` when HEAD names no branch (no commit yet, or detached).
export function currentBranch(directory) {
  try {
    const name = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    return name && name !== 'HEAD' ? name : NO_BRANCH;
  } catch {
    return NO_BRANCH;
  }
}

// Branch name for a file name: every character outside [A-Za-z0-9._-] becomes `-`, so `feature/auth` gives `feature-auth`.
export function branchSlug(branch) {
  return branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || NO_BRANCH;
}

export function currentUserSlug() {
  try {
    return userInfo().username.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'user';
  } catch {
    return 'user';
  }
}

// Local time as the file-name stamp (YYYYMMDD-HHmmss) and as the frontmatter `created` value (ISO, no offset).
export function localTimestamp(date) {
  const pad = (value) => String(value).padStart(2, '0');
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  const iso = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return { stamp: `${day}-${time}`, created: iso };
}

// Frontmatter values are written as JSON strings, so any branch name survives the round trip.
export function quoteValue(value) {
  return JSON.stringify(String(value));
}

function unquoteValue(value) {
  if (!value.startsWith('"')) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function parseFrontmatter(text) {
  const match = FRONTMATTER.exec(text);
  if (!match) return {};
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = FIELD.exec(line);
    if (field) fields[field[1]] = unquoteValue(field[2].trim());
  }
  return fields;
}

export function designsRoot(omcRoot) {
  return join(omcRoot, DESIGNS_DIR);
}

// Design revisions oldest first: by `created`, then by the -N suffix that a same-second revision gets. A file in the
// designs folder counts as a revision only when its name is a revision name and its frontmatter names a branch; other
// files there are not registers.
export function listDesignRevisions(omcRoot) {
  let names;
  try {
    names = readdirSync(designsRoot(omcRoot));
  } catch {
    return [];
  }
  const revisions = [];
  for (const name of names) {
    if (!REVISION_NAME.test(name)) continue;
    let fields;
    try {
      fields = parseFrontmatter(readFileSync(join(designsRoot(omcRoot), name), 'utf8'));
    } catch {
      continue;
    }
    if (typeof fields.branch !== 'string') continue;
    const suffix = REVISION_NAME.exec(name);
    revisions.push({
      name,
      branch: fields.branch,
      created: typeof fields.created === 'string' ? fields.created : '',
      supersedes: typeof fields.supersedes === 'string' ? fields.supersedes : '',
      seq: suffix && suffix[1] ? Number(suffix[1]) : 1,
    });
  }
  return revisions.sort((a, b) => (
    a.created.localeCompare(b.created) || a.seq - b.seq || a.name.localeCompare(b.name)
  ));
}

export const ISSUES_FILE = 'ISSUES.md';
export const ISSUE_SEVERITIES = ['critical', 'high', 'medium', 'low'];
export const ISSUE_ID = /^ISS-\d{8}-\d{3}$/;
export const ISSUE_CATEGORY = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const PATTERN_THRESHOLD = 3;
const OPEN_COLUMNS = ['ID', 'Added', 'Severity', 'Category', 'Phase', 'Description'];
const RESOLVED_COLUMNS = ['ID', 'Added', 'Resolved', 'Severity', 'Category', 'Phase', 'Description', 'Note'];

export function issuesPath(omcRoot) {
  return join(omcRoot, ISSUES_FILE);
}

// Open and resolved rows of ISSUES.md in file order. The writer re-renders the whole file, so a line it would not write
// back must refuse the read rather than be dropped: prose, a heading other than the two sections, and a table row that is
// not an issue row of its section all throw. Blank lines, the title, the section headings, and each table's header and
// separator rows are layout and are skipped.
export function parseIssues(text) {
  const register = { open: [], resolved: [] };
  let section = null;
  text.split(/\r?\n/).forEach((line, index) => {
    const refuse = (reason) => {
      throw new Error(`${ISSUES_FILE} line ${index + 1} ${reason}; nothing is written, so the file is kept as it is`);
    };
    if (line.trim() === '' || line === '# Issues') return;
    if (line.startsWith('## ')) {
      section = line.slice(3).trim();
      if (section !== 'Open' && section !== 'Resolved') refuse(`starts an unknown section "${section}"`);
      return;
    }
    if (!line.startsWith('|')) refuse('is text outside the register layout');
    if (section === null) refuse('is a table outside the Open and Resolved sections');
    const columns = section === 'Open' ? OPEN_COLUMNS : RESOLVED_COLUMNS;
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    if (JSON.stringify(cells) === JSON.stringify(columns)) return;
    if (cells.every((cell) => /^-+$/.test(cell))) return;
    if (!ISSUE_ID.test(cells[0] ?? '') || cells.length !== columns.length) refuse('is a table row that is not a valid issue row');
    if (section === 'Open') {
      const [id, added, severity, category, phase, description] = cells;
      register.open.push({ id, added, severity, category, phase, description });
    } else {
      const [id, added, resolved, severity, category, phase, description, note] = cells;
      register.resolved.push({ id, added, resolved, severity, category, phase, description, note });
    }
  });
  return register;
}

// A missing ISSUES.md is an empty register. Any other read error is thrown, so a write never replaces a file it could not read.
export function readIssues(omcRoot) {
  let text;
  try {
    text = readFileSync(issuesPath(omcRoot), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { open: [], resolved: [] };
    throw error;
  }
  return parseIssues(text);
}

export function renderIssues(register) {
  const row = (cells) => `| ${cells.join(' | ')} |`;
  return [
    '# Issues',
    '',
    '## Open',
    '',
    row(OPEN_COLUMNS),
    row(OPEN_COLUMNS.map(() => '---')),
    ...register.open.map((issue) => row([issue.id, issue.added, issue.severity, issue.category, issue.phase, issue.description])),
    '',
    '## Resolved',
    '',
    row(RESOLVED_COLUMNS),
    row(RESOLVED_COLUMNS.map(() => '---')),
    ...register.resolved.map((issue) => row([
      issue.id, issue.added, issue.resolved, issue.severity, issue.category, issue.phase, issue.description, issue.note,
    ])),
    '',
  ].join('\n');
}

// The next ID of the day: one above the highest number already used that day, so IDs stay unique after a resolve.
export function nextIssueId(register, day) {
  const prefix = `ISS-${day}-`;
  const numbers = [...register.open, ...register.resolved]
    .filter((issue) => issue.id.startsWith(prefix))
    .map((issue) => Number(issue.id.slice(prefix.length)));
  return `${prefix}${String(Math.max(0, ...numbers) + 1).padStart(3, '0')}`;
}

// The phase from <omcRoot>/STATE.md when that file has a `phase:` line, otherwise `-`.
export function currentPhase(omcRoot) {
  let text;
  try {
    text = readFileSync(join(omcRoot, 'STATE.md'), 'utf8');
  } catch {
    return '-';
  }
  const match = /^\s*(?:current_)?phase\s*[:=]\s*(.+?)\s*$/im.exec(text);
  return match ? cellValue(match[1]) : '-';
}

// A table cell holds one line without the column separator.
export function cellValue(value) {
  return value.replace(/[|\r\n]/g, '/').trim().slice(0, 40) || '-';
}

// One warning line per category that has PATTERN_THRESHOLD or more open issues.
export function categoryPatterns(open) {
  const counts = new Map();
  for (const issue of open) counts.set(issue.category, (counts.get(issue.category) ?? 0) + 1);
  return [...counts]
    .filter(([, count]) => count >= PATTERN_THRESHOLD)
    .map(([category, count]) => `Pattern detected: ${count} open issues in category "${category}"`);
}

export const START_LINES_BYTES = 440;

// The SessionStart block for the registers: the design revisions of `branch` and the open-issue counts. The two lines
// stay within START_LINES_BYTES; when they do not, the designs line is dropped and the counts remain. Null when there is
// nothing to show. `short` keeps only the counts, for the budget's short form. `writers` (optional) is the text-cleaning
// module: with it the branch is cleaned as host text and the file name is written as an identifier.
export function projectRegistersStartBlock(omcRoot, branch, writers) {
  const revisions = listDesignRevisions(omcRoot).filter((revision) => revision.branch === branch);
  // With the text cleaning on (`writers`), the branch is host text and the file name is an identifier the model may open.
  const branchText = writers ? writers.cleanHostText(branch, 200) : branch;
  const latestName = revisions.length > 0 ? revisions[revisions.length - 1].name : '';
  const latest = writers ? writers.escapeIdentifier(latestName, 200) : latestName;
  const designsLine = revisions.length > 0
    ? `Designs on branch ${branchText}: ${revisions.length} revision${revisions.length === 1 ? '' : 's'}, latest ${latest}`
    : null;
  // A register that cannot be read leaves its counts out of the start block; the issues command reports the error.
  let open = [];
  try {
    open = readIssues(omcRoot).open;
  } catch {
    open = [];
  }
  const count = (severity) => open.filter((issue) => issue.severity === severity).length;
  const issuesLine = open.length > 0
    ? `Open issues: ${open.length} (${count('critical')} critical, ${count('high')} high)`
    : null;
  const fits = (lines) => Buffer.byteLength(lines.join('\n')) <= START_LINES_BYTES;
  let lines = [designsLine, issuesLine].filter(Boolean);
  if (!fits(lines) && designsLine) lines = [issuesLine].filter(Boolean);
  if (lines.length === 0 || !fits(lines)) return null;
  const wrap = (texts) => `<project-registers>\n${texts.join('\n')}\n</project-registers>\n\n---\n`;
  return {
    id: 'project-registers',
    full: wrap(lines),
    short: issuesLine && lines.length > 1 ? wrap([issuesLine]) : undefined,
  };
}
