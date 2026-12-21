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

/** The file part of a frame line: `src/upload/client.py:10` and `at run (src/upload/client.py:10:3)` both give the path. */
export function framePath(frame: string): string | undefined {
  return /[\w.@-]+(?:\/[\w.@-]+)*\.\w+/.exec(frame)?.[0];
}

/** Issue and pull request numbers referenced as `#N` in a text. */
export function referencedNumbers(text: string): number[] {
  return [...text.matchAll(/(?:^|[^\w&/])#(\d{1,7})\b/g)].map((match) => Number(match[1]));
}

function errorCodes(text: string): Set<string> {
  return new Set(text.match(/\b(?:E[A-Z]{3,}|ERR_[A-Z0-9_]+)\b/g) ?? []);
}

function versions(text: string): Set<string> {
  return new Set(text.match(/\b\d+\.\d+\.\d+\b/g) ?? []);
}

function paths(text: string): string[] {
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
  for (const path of paths(draft.body)) {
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

  const frameWeights = framePaths.map((path, position) => {
    const withPath = issues.filter((issue) => issueText(issue).includes(path)).length;
    return idfOf(issues.length, withPath) / (position + 1);
  });
  const totalFrameWeight = frameWeights.reduce((sum, weight) => sum + weight, 0);

  const scored = issues.map((issue, i): Scored => {
    const text = issueText(issue);
    const frameHits = framePaths.filter((path) => text.includes(path));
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
