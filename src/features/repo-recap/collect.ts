/**
 * Repository recap facts for `omc repo-recap collect` and the repo-recap skill.
 *
 * Reads open PRs, open issues, recent releases and recently merged PRs through
 * the gh CLI (read-only) and classifies open PRs. Rendering to Markdown is the
 * skill's job; this module reports facts and classes only.
 *
 * Size bands, the review and problem thresholds, the 50% file-overlap rule and
 * the three-PR cluster rule are ported from rtk's repo-recap skill
 * (`.claude/skills/repo-recap/SKILL.md`, Apache-2.0).
 */

import { spawnSync } from 'child_process';

const OPEN_PR_LIMIT = 50;
const MERGED_PR_LIMIT = 10;
const ISSUE_LIMIT = 50;
const RELEASE_LIMIT = 5;
const GH_TIMEOUT_MS = 60_000;
const GH_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

const LARGE_ADDITIONS = 1000;
const MAX_CHANGED_FILES = 10;
const OVERLAP_SHARE = 0.5;
const CLUSTER_MIN_PRS = 3;

export interface GhExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `gh` with the given arguments. Injected so tests can stand in for gh. */
export type GhRunner = (args: string[], cwd: string) => GhExecResult;

export const defaultGhRunner: GhRunner = (args, cwd) => {
  const result = spawnSync('gh', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: GH_TIMEOUT_MS,
    maxBuffer: GH_MAX_BUFFER_BYTES,
  });
  return {
    status: result.status ?? null,
    stdout: result.stdout ?? '',
    stderr: result.error ? result.error.message : (result.stderr ?? ''),
  };
};

export type PrSize = 'XS' | 'S' | 'M' | 'L' | 'XL';

/** XS <50, S 50-199, M 200-499, L 500-1000, XL >1000 additions. */
export function prSizeLabel(additions: number): PrSize {
  if (additions < 50) return 'XS';
  if (additions < 200) return 'S';
  if (additions < 500) return 'M';
  if (additions <= LARGE_ADDITIONS) return 'L';
  return 'XL';
}

export interface OpenPr {
  number: number;
  title: string;
  author: string;
  createdAt: string;
  url: string;
  additions: number;
  changedFiles: number;
  reviewDecision: string | null;
  isDraft: boolean;
  /** Changed file paths, used only for the overlap rule. */
  files: string[];
}

export type PrCategory = 'own' | 'reviewable' | 'problematic';

export interface ClassifiedPr extends Omit<OpenPr, 'files'> {
  size: PrSize;
  category: PrCategory;
  problems: string[];
  /** Numbers of open PRs sharing more than half of the smaller PR's files. */
  overlaps: number[];
}

export interface ClusterEntry {
  author: string;
  count: number;
  /** PR numbers, smallest additions first (suggested review order). */
  numbers: number[];
}

export interface PrClassification {
  prs: ClassifiedPr[];
  clusters: ClusterEntry[];
}

/**
 * Classifies open PRs. `own` PRs are those by an own author; every other PR is
 * `problematic` when it breaks a limit, requests changes or overlaps another
 * open PR, and `reviewable` otherwise. Input order is kept.
 */
export function classifyPrs(prs: OpenPr[], ownAuthors: ReadonlySet<string>): PrClassification {
  const fileSets = prs.map((pr) => new Set(pr.files));
  const overlaps: number[][] = prs.map(() => []);
  for (let i = 0; i < prs.length; i++) {
    for (let j = i + 1; j < prs.length; j++) {
      const smaller = Math.min(fileSets[i].size, fileSets[j].size);
      if (smaller === 0) continue;
      let common = 0;
      for (const file of fileSets[i]) if (fileSets[j].has(file)) common++;
      if (common / smaller > OVERLAP_SHARE) {
        overlaps[i].push(prs[j].number);
        overlaps[j].push(prs[i].number);
      }
    }
  }

  const classified: ClassifiedPr[] = prs.map((pr, i) => {
    const problems: string[] = [];
    if (pr.additions > LARGE_ADDITIONS) problems.push(`too large (+${pr.additions})`);
    if (pr.changedFiles > MAX_CHANGED_FILES) problems.push(`too many files (${pr.changedFiles})`);
    if (pr.reviewDecision === 'CHANGES_REQUESTED') problems.push('changes requested');
    if (overlaps[i].length > 0) problems.push(`overlaps ${overlaps[i].map((n) => `#${n}`).join(', ')}`);

    const category: PrCategory = ownAuthors.has(pr.author)
      ? 'own'
      : problems.length > 0 ? 'problematic' : 'reviewable';

    const { files: _files, ...rest } = pr;
    return { ...rest, size: prSizeLabel(pr.additions), category, problems, overlaps: overlaps[i] };
  });

  const byAuthor = new Map<string, ClassifiedPr[]>();
  for (const pr of classified) {
    const list = byAuthor.get(pr.author) ?? [];
    list.push(pr);
    byAuthor.set(pr.author, list);
  }
  const clusters: ClusterEntry[] = [...byAuthor.entries()]
    .filter(([, list]) => list.length >= CLUSTER_MIN_PRS)
    .map(([author, list]) => ({
      author,
      count: list.length,
      numbers: [...list].sort((a, b) => a.additions - b.additions).map((p) => p.number),
    }))
    .sort((a, b) => b.count - a.count || a.author.localeCompare(b.author));

  return { prs: classified, clusters };
}
