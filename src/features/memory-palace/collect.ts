/**
 * The data of the memory palace page: wiki pages and claims, project memory, the notepad, the inbox candidates, the
 * open conflicts, the utility conclusions and the git history. Read-only; nothing is written here.
 *
 * The git history is read with argument arrays and no shell, with a 10 second timeout and an 8 MiB output limit.
 * Author names are included only when the people graph is asked for; e-mail addresses are never read.
 */

import { execFileSync } from 'node:child_process';
import { formatFullNotepad } from '../../hooks/notepad/index.js';
import { resolveMemoryUtilityRoot } from '../../hooks/project-memory/root.js';
import { loadProjectMemory } from '../../hooks/project-memory/storage.js';
import type { CustomNote, HotPath, UserDirective } from '../../hooks/project-memory/types.js';
import { listClaims } from '../../hooks/wiki/claims.js';
import { hasUnknownLifecycle, readAllPages } from '../../hooks/wiki/storage.js';
import type { WikiPage } from '../../hooks/wiki/types.js';
import { memoryCaptureEnabled } from '../../hooks/memory-capture/capture.js';
import { readInbox } from '../../hooks/memory-capture/inbox.js';
import { openConflicts, type OpenConflict } from '../../lib/memory-guard/open-conflicts.js';
import { loadProjection } from '../../lib/memory-utility/projection.js';
import type { UtilitySubject } from '../../lib/memory-utility/reducer.js';

/** Commits read for the timeline and the people graph. */
const COMMIT_LIMIT = 500;
/** Commits whose patch is read. */
const DIFF_LIMIT = 50;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
/** Commits touching more files than this add no co-change pairs: a bulk change says nothing about coupling. */
const COCHANGE_MAX_FILES = 50;
const TOP_LIST = 50;
const RECORD = '\x1e';
const FIELD = '\x1f';

export interface PalacePage {
  filename: string;
  title: string;
  category: string;
  tags: string[];
  confidence: string;
  lifecycle: string;
  created: string;
  updated: string;
  sources: string[];
  conflict_with: string[];
  content: string;
}

export interface PalaceClaim {
  id: string;
  subject: string;
  claim_kind: string;
  lifecycle: string;
  text: string;
  attribution: string | null;
  evidence: string[];
  recorded_at: string;
}

export interface PalaceCandidate {
  id: string;
  time: string;
  session: string;
  text: string;
  trigger: string;
}

export interface PalaceCommit {
  hash: string;
  date: string;
  subject: string;
  files: string[];
  /** Present only in the people view. */
  author?: string;
}

export interface PalaceDiff {
  hash: string;
  subject: string;
  patch: string;
}

export interface PalaceHistory {
  available: boolean;
  /** False when the patches could not be read: the commits are still listed and `diffs` is empty. */
  patchesAvailable: boolean;
  commits: PalaceCommit[];
  diffs: PalaceDiff[];
}

export interface PalacePerson {
  name: string;
  commits: number;
  files: Array<{ path: string; commits: number }>;
  claims: string[];
  pages: string[];
}

export interface PalaceCochange {
  a: string;
  b: string;
  commits: number;
}

export interface PalaceData {
  generatedAt: string;
  pages: PalacePage[];
  claims: PalaceClaim[];
  projectMemory: { notes: CustomNote[]; directives: UserDirective[]; hotPaths: HotPath[] } | null;
  notepad: string | null;
  /** Null when OMC_MEMORY_CAPTURE is off: the inbox is then not read at all. */
  candidates: PalaceCandidate[] | null;
  conflicts: OpenConflict[];
  utility: UtilitySubject[];
  history: PalaceHistory;
  /** Null unless the people graph was asked for. */
  people: { persons: PalacePerson[]; cochanges: PalaceCochange[] } | null;
}

export interface PalaceOptions {
  people: boolean;
}

function pageOf(page: WikiPage): PalacePage {
  const fm = page.frontmatter;
  return {
    filename: page.filename,
    title: fm.title,
    category: fm.category,
    tags: fm.tags,
    confidence: fm.confidence,
    lifecycle: fm.lifecycle ?? 'active',
    created: fm.created,
    updated: fm.updated,
    sources: fm.sources,
    conflict_with: fm.conflict_with ?? [],
    content: page.content,
  };
}

function git(root: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: root,
    encoding: 'utf-8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    // A missing object is never fetched lazily from a promisor remote of the repository: that would run its uploadpack or ssh command.
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
}

/**
 * The commits and the last patches. Not a repository, or no commits: unavailable, with nothing in it. A failed patch
 * read (a patch above the output limit, or the timeout) keeps the commits and leaves the patches out.
 */
export function readGitHistory(root: string, people: boolean): PalaceHistory {
  let log: string;
  try {
    log = git(root, [
      'log',
      `-n${COMMIT_LIMIT}`,
      '--no-color',
      '--no-show-signature',
      '--name-only',
      '--no-renames',
      '--format=%x1e%H%x1f%aI%x1f%an%x1f%s',
    ]);
  } catch {
    return { available: false, patchesAvailable: false, commits: [], diffs: [] };
  }

  const commits: PalaceCommit[] = [];
  for (const record of log.split(RECORD).slice(1)) {
    const [header = '', ...files] = record.split('\n');
    const [hash = '', date = '', author = '', subject = ''] = header.split(FIELD);
    const commit: PalaceCommit = { hash, date, subject, files: files.filter(file => file !== '') };
    if (people) commit.author = author;
    commits.push(commit);
  }

  let patches: string;
  try {
    // No textconv or external diff program that the repository configures is run. A diff.submodule=diff setting would
    // start a second `git diff` inside each submodule, without these flags, so submodules are shown as commit ids.
    patches = git(root, [
      'log',
      `-n${DIFF_LIMIT}`,
      '--no-color',
      '--no-show-signature',
      '--no-textconv',
      '--no-ext-diff',
      '--submodule=short',
      '-p',
      '--format=%x1e%H%x1f%s',
    ]);
  } catch {
    return { available: true, patchesAvailable: false, commits, diffs: [] };
  }

  const diffs: PalaceDiff[] = [];
  for (const record of patches.split(RECORD).slice(1)) {
    const newline = record.indexOf('\n');
    const header = newline === -1 ? record : record.slice(0, newline);
    const [hash = '', subject = ''] = header.split(FIELD);
    diffs.push({ hash, subject, patch: newline === -1 ? '' : record.slice(newline + 1).trimEnd() });
  }
  return { available: true, patchesAvailable: true, commits, diffs };
}

interface PersonDraft {
  commits: number;
  files: Map<string, number>;
  claims: string[];
  pages: string[];
}

/**
 * The people graph: authors from git, attributions of claims and pages tagged `person`. A file is linked to an
 * author by the commits they touched; two files are linked by the commits that touched both.
 */
function peopleGraph(
  commits: PalaceCommit[],
  claims: PalaceClaim[],
  pages: PalacePage[],
): { persons: PalacePerson[]; cochanges: PalaceCochange[] } {
  const drafts = new Map<string, PersonDraft>();
  const draftOf = (name: string): PersonDraft => {
    let draft = drafts.get(name);
    if (!draft) {
      draft = { commits: 0, files: new Map(), claims: [], pages: [] };
      drafts.set(name, draft);
    }
    return draft;
  };
  const pairs = new Map<string, PalaceCochange>();

  for (const commit of commits) {
    if (commit.author !== undefined) {
      const draft = draftOf(commit.author);
      draft.commits += 1;
      for (const file of commit.files) draft.files.set(file, (draft.files.get(file) ?? 0) + 1);
    }
    if (commit.files.length < 2 || commit.files.length > COCHANGE_MAX_FILES) continue;
    const sorted = [...commit.files].sort();
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const key = JSON.stringify([sorted[i], sorted[j]]);
        const pair = pairs.get(key) ?? { a: sorted[i], b: sorted[j], commits: 0 };
        pair.commits += 1;
        pairs.set(key, pair);
      }
    }
  }

  for (const claim of claims) {
    if (claim.attribution) draftOf(claim.attribution).claims.push(claim.id);
  }
  for (const page of pages) {
    if (page.tags.includes('person')) draftOf(page.title).pages.push(page.filename);
  }

  const persons: PalacePerson[] = [...drafts.entries()]
    .map(([name, draft]) => ({
      name,
      commits: draft.commits,
      files: [...draft.files.entries()]
        .map(([path, count]) => ({ path, commits: count }))
        .sort((x, y) => y.commits - x.commits || (x.path < y.path ? -1 : 1))
        .slice(0, TOP_LIST),
      claims: draft.claims,
      pages: draft.pages,
    }))
    .sort((x, y) => y.commits - x.commits || (x.name < y.name ? -1 : 1))
    .slice(0, TOP_LIST);

  const cochanges = [...pairs.values()]
    .sort((x, y) => y.commits - x.commits || (x.a < y.a ? -1 : x.a > y.a ? 1 : 0))
    .slice(0, TOP_LIST);
  return { persons, cochanges };
}

/** Everything the palace shows, read from the project at `root`. */
export async function collectPalaceData(root: string, options: PalaceOptions): Promise<PalaceData> {
  // A page whose lifecycle this version does not know is left out, as the index and the default search leave it out.
  const pages = readAllPages(root).filter(page => !hasUnknownLifecycle(page)).map(pageOf);
  const claims: PalaceClaim[] = listClaims(root).map(claim => ({
    id: claim.frontmatter.id,
    subject: claim.frontmatter.subject,
    claim_kind: claim.frontmatter.claim_kind,
    lifecycle: claim.frontmatter.lifecycle,
    text: claim.text,
    attribution: claim.frontmatter.attribution ?? null,
    evidence: claim.frontmatter.evidence,
    recorded_at: claim.frontmatter.recorded_at,
  }));

  const memory = await loadProjectMemory(root);
  const history = readGitHistory(root, options.people);

  return {
    generatedAt: new Date().toISOString(),
    pages,
    claims,
    projectMemory: memory
      ? { notes: memory.customNotes, directives: memory.userDirectives, hotPaths: memory.hotPaths }
      : null,
    notepad: formatFullNotepad(root),
    candidates: memoryCaptureEnabled()
      ? readInbox(root).map(row => ({ id: row.id, time: row.time, session: row.session, text: row.text, trigger: row.trigger }))
      : null,
    conflicts: openConflicts(root),
    utility: loadProjection(resolveMemoryUtilityRoot(root))?.subjects ?? [],
    history,
    people: options.people ? peopleGraph(history.commits, claims, pages) : null,
  };
}
