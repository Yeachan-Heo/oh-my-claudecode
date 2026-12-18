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

const REVISION_NAME = /-design-\d{8}-\d{6}(?:-(\d+))?\.md$/;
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
// designs folder counts as a revision only when its frontmatter names a branch; other files there are not registers.
export function listDesignRevisions(omcRoot) {
  let names;
  try {
    names = readdirSync(designsRoot(omcRoot));
  } catch {
    return [];
  }
  const revisions = [];
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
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
