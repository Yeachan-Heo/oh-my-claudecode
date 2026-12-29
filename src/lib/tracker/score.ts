/**
 * Scores a draft against issues: BM25 over the title (weight 3) and the body, a weighted title overlap, frame overlap
 * with inverse-document-frequency weights that fall with the position of the frame, and matches for component,
 * version and error code. The scores are heuristics; dupcheck.ts turns them into a verdict.
 */

import type { IssueRecord } from './gh.js';

export interface Draft {
  title: string;
  body: string;
  /** Frame lines (for example `src/upload/client.py:10`), most important first. Paths in the body are added after them. */
  frames: string[];
  component?: string;
}

export interface Scored {
  issue: IssueRecord;
  bm25: number;
  titleSim: number;
  frameScore: number;
  frameHits: string[];
  component: boolean;
  version: boolean;
  errorCode: boolean;
  referenced: boolean;
  score: number;
}

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'can', 'do', 'does', 'for', 'from', 'has', 'have', 'if', 'in',
  'is', 'it', 'its', 'no', 'not', 'of', 'on', 'or', 'so', 'that', 'the', 'this', 'to', 'was', 'when', 'with',
]);
const K1 = 1.2;
const BETA = 0.75;
const TITLE_WEIGHT = 3;
const FRAME_WEIGHT = 0.5;
const BONUS_WEIGHT = 0.1;
const REFERENCED_WEIGHT = 0.2;

export function tokenize(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [];
  return words.filter((word) => !STOPWORDS.has(word));
}

const FRAME_PATH = /(?:^|[\s(\["'])((?:\.{1,2}\/|\/)?[\w@+.-]+(?:\/[\w@+.-]+)*\.[A-Za-z]\w*)(?=:\d|[)\]"',]|$)/;

/**
 * The file part of a frame line: `src/upload/client.py:10`, `at run (src/upload/client.ts:10:3)`,
 * `at com.acme.Upload.send(Upload.java:10)` and `File "/srv/app/x.py", line 10` all give the path. A method name is
 * followed by a space or `(`, never by `:line`, so it is not taken for a file. Undefined when no file is named.
 */
export function framePath(frame: string): string | undefined {
  return FRAME_PATH.exec(plainFrame(frame))?.[1].replace(/^\.\//, '');
}

/** A `file://` URL in a frame reads as its path: the scheme goes and %XX escapes are decoded. */
function plainFrame(frame: string): string {
  return frame.replace(/file:\/\/(\S+)/g, (_match, url: string) => decodeEscapes(url));
}

function decodeEscapes(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (escapes) => {
    try {
      return decodeURIComponent(escapes);
    } catch {
      return escapes;
    }
  });
}

/** Files a text names: the paths with a directory, and the file of each frame line, which may have no directory. */
function namedFiles(text: string): string[] {
  const files = new Set(filePaths(text));
  for (const line of text.split('\n')) {
    const file = framePath(line);
    if (file !== undefined) files.add(file);
  }
  return [...files];
}

/**
 * True when two paths name the same file: they are equal, or one is the other with leading directories, as
 * `/srv/app/src/x.ts` is `src/x.ts`. Whole path segments only: `reindex.js` is not `index.js`.
 */
export function samePath(a: string, b: string): boolean {
  if (a === b) return true;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return longer.endsWith(`/${shorter}`);
}

/** Issue and pull request numbers referenced as `#N` in a text. Code blocks and backtrace lines are not prose. */
export function referencedNumbers(text: string): number[] {
  const prose = text
    .replace(/```[\s\S]*?```/g, '')
    .split('\n')
    .filter((line) => !/^\s*#\d+\s/.test(line))
    .join('\n');
  return [...prose.matchAll(/(?:^|[^\w&/])#(\d{1,7})\b/g)].map((match) => Number(match[1]));
}

/** Errno names (POSIX and Node DNS) and Node `ERR_*` codes. A generic upper-case word such as ERROR is not a code. */
const ERROR_CODE = new RegExp(
  `\\b(?:${[
    'EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EAGAIN', 'EAI_AGAIN', 'EBADF', 'EBUSY', 'ECANCELED', 'ECONNABORTED',
    'ECONNREFUSED', 'ECONNRESET', 'EEXIST', 'EFBIG', 'EHOSTUNREACH', 'EINTR', 'EINVAL', 'EIO', 'EISDIR', 'ELOOP', 'EMFILE',
    'ENAMETOOLONG', 'ENETDOWN', 'ENETUNREACH', 'ENFILE', 'ENOBUFS', 'ENODEV', 'ENOENT', 'ENOMEM', 'ENOSPC', 'ENOSYS',
    'ENOTCONN', 'ENOTDIR', 'ENOTEMPTY', 'ENOTFOUND', 'ENOTSUP', 'EOVERFLOW', 'EPERM', 'EPIPE', 'ERANGE', 'EROFS', 'ESRCH',
    'ETIMEDOUT', 'ETXTBSY', 'EXDEV',
  ].join('|')}|ERR_[A-Z0-9_]+)\\b`,
  'g',
);

export function errorCodes(text: string): Set<string> {
  return new Set(text.match(ERROR_CODE) ?? []);
}

function versions(text: string): Set<string> {
  return new Set(text.match(/\b\d+\.\d+\.\d+\b/g) ?? []);
}

/** File paths with at least one directory in any text: `src/upload/client.py:10` gives `src/upload/client.py`. */
export function filePaths(text: string): string[] {
  return text.match(/[\w.@-]+(?:\/[\w.@-]+)+\.\w+/g) ?? [];
}

function idfOf(docs: number, withTerm: number): number {
  return Math.log(1 + (docs - withTerm + 0.5) / (withTerm + 0.5));
}

interface Index {
  docs: number;
  avgLength: number;
  df: Map<string, number>;
}

function buildIndex(docs: string[][]): Index {
  const df = new Map<string, number>();
  let total = 0;
  for (const doc of docs) {
    total += doc.length;
    for (const term of new Set(doc)) df.set(term, (df.get(term) ?? 0) + 1);
  }
  return { docs: docs.length, avgLength: docs.length > 0 ? total / docs.length : 0, df };
}

function termIdf(index: Index, term: string): number {
  return idfOf(index.docs, index.df.get(term) ?? 0);
}

/** BM25 of the query terms in one document, divided by its upper bound so the result lies in [0, 1). */
function bm25(query: Set<string>, doc: string[], index: Index): number {
  const frequency = new Map<string, number>();
  for (const term of doc) frequency.set(term, (frequency.get(term) ?? 0) + 1);
  const lengthNorm = 1 - BETA + BETA * (index.avgLength > 0 ? doc.length / index.avgLength : 0);
  let score = 0;
  let bound = 0;
  for (const term of query) {
    const idf = termIdf(index, term);
    bound += idf * (K1 + 1);
    const tf = frequency.get(term) ?? 0;
    if (tf > 0) score += (idf * tf * (K1 + 1)) / (tf + K1 * lengthNorm);
  }
  return bound > 0 ? score / bound : 0;
}

/** Overlap of two titles, weighted by inverse document frequency: 1 for identical titles, 0 for no shared word. */
function titleOverlap(draftTitle: string[], issueTitle: string[], index: Index): number {
  const left = new Set(draftTitle);
  const right = new Set(issueTitle);
  let shared = 0;
  let union = 0;
  for (const term of new Set([...left, ...right])) {
    const idf = termIdf(index, term);
    union += idf;
    if (left.has(term) && right.has(term)) shared += idf;
  }
  return union > 0 ? shared / union : 0;
}

function issueText(issue: IssueRecord): string {
  return `${issue.title}\n${issue.body}`;
}

/** Frame paths in position order: the frame file first, then the paths named in the draft body. */
function draftFramePaths(draft: Draft): string[] {
  const ordered: string[] = [];
  for (const frame of draft.frames) {
    const path = framePath(frame);
    if (path !== undefined && !ordered.includes(path)) ordered.push(path);
  }
  for (const path of namedFiles(draft.body)) {
    if (!ordered.includes(path)) ordered.push(path);
  }
  return ordered;
}

/**
 * Scores every issue against the draft, highest score first. Issues with no shared evidence keep score 0 and stay in
 * the list, so the caller can tell "no match" from "not searched".
 */
export function scoreIssues(draft: Draft, issues: IssueRecord[], referenced: ReadonlySet<number>): Scored[] {
  if (issues.length === 0) return [];
  const docs = issues.map((issue) => {
    const title = tokenize(issue.title);
    const weighted: string[] = [];
    for (let copy = 0; copy < TITLE_WEIGHT; copy++) weighted.push(...title);
    return [...weighted, ...tokenize(issue.body)];
  });
  const index = buildIndex(docs);
  const query = new Set(tokenize(`${draft.title}\n${draft.body}`));
  const draftTitle = tokenize(draft.title);
  const draftVersions = versions(`${draft.title}\n${draft.body}`);
  const draftCodes = errorCodes(`${draft.title}\n${draft.body}`);
  const framePaths = draftFramePaths(draft);
  const component = draft.component?.toLowerCase();

  const issueFiles = issues.map((issue) => namedFiles(issueText(issue)));
  const frameWeights = framePaths.map((path, position) => {
    const withPath = issueFiles.filter((files) => files.some((file) => samePath(path, file))).length;
    return idfOf(issues.length, withPath) / (position + 1);
  });
  const totalFrameWeight = frameWeights.reduce((sum, weight) => sum + weight, 0);

  const scored = issues.map((issue, i): Scored => {
    const text = issueText(issue);
    const frameHits = framePaths.filter((path) => issueFiles[i].some((file) => samePath(path, file)));
    const hitWeight = framePaths.reduce((sum, path, position) => (frameHits.includes(path) ? sum + frameWeights[position] : sum), 0);
    const frameScore = totalFrameWeight > 0 ? hitWeight / totalFrameWeight : 0;
    const issueVersions = versions(text);
    const version = [...draftVersions].some((value) => issueVersions.has(value));
    const codes = errorCodes(text);
    const errorCode = [...draftCodes].some((value) => codes.has(value));
    const hasComponent = component !== undefined && (issue.labels.some((label) => label.toLowerCase() === component) || tokenize(text).includes(component));
    const isReferenced = referenced.has(issue.number);
    const bm = bm25(query, docs[i], index);
    const titleSim = titleOverlap(draftTitle, tokenize(issue.title), index);
    const score =
      bm +
      FRAME_WEIGHT * frameScore +
      BONUS_WEIGHT * (Number(hasComponent) + Number(version) + Number(errorCode)) +
      (isReferenced ? REFERENCED_WEIGHT : 0);
    return {
      issue,
      bm25: bm,
      titleSim,
      frameScore,
      frameHits,
      component: hasComponent,
      version,
      errorCode,
      referenced: isReferenced,
      score,
    };
  });
  return scored.sort((a, b) => b.score - a.score);
}

/** The feature vector the logistic model of calibrate.ts reads; its order is the order of FEATURE_NAMES there. */
export function featureVector(scored: Scored): number[] {
  return [scored.bm25, scored.titleSim, scored.frameScore, Number(scored.component), Number(scored.version), Number(scored.errorCode)];
}
