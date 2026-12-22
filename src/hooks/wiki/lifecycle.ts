/**
 * Wiki lifecycle operations (OMC_WIKI_HISTORY=1).
 *
 *   correct    a new page replaces one page, which becomes superseded
 *   withdraw   a page stops being served; nothing is removed
 *   supersede  one page replaces up to MAX_SUPERSEDED_PAGES pages
 *   merge      a duplicate page moves to archive/ and its links point to the survivor
 *   undo       reverts an earlier operation, restoring the bytes kept in the history
 *
 * Every operation runs under the wiki lock and writes through writePageUnsafe, so each
 * replaced version stays in the history. The receipt, .receipts/<requestId>.json, lists
 * the effects. A repeated request id returns that receipt and changes nothing.
 */

import { existsSync, mkdirSync, readFileSync, renameSync } from 'fs';
import { join } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { assertNotBlacklisted } from '../../lib/memory-guard/blacklist.js';
import { listClaims, readClaim, serializeClaim, writeClaimUnsafe } from './claims.js';
import {
  appendSnapshotUnsafe,
  historyEnabled,
  readHistoryRows,
  readSnapshotBytes,
  recordedSince,
  removeSnapshotUnsafe,
  sha256Hex,
} from './history.js';
import {
  appendLogUnsafe,
  deletePageUnsafe,
  ensureWikiDir,
  extractWikiLinkNames,
  getWikiDir,
  isActivePage,
  readAllPages,
  readPage,
  resolvePageFilename,
  updateIndexUnsafe,
  withWikiLock,
  writePageUnsafe,
} from './storage.js';
import { WIKI_SCHEMA_VERSION, type WikiCategory, type WikiPage } from './types.js';

/** Directory of request receipts under the wiki directory; claim writes share it. */
export const RECEIPTS_DIR = '.receipts';
const ARCHIVE_DIR = 'archive';
/** Most pages one supersede operation may replace. */
export const MAX_SUPERSEDED_PAGES = 25;
/** The shape of a request id; a receipt is stored under it. */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export type WikiLifecycleInput =
  | {
    action: 'correct';
    page: string;
    title: string;
    content: string;
    tags?: string[];
    category?: WikiCategory;
    expectedRevision: number;
    requestId: string;
    reason: string;
  }
  | { action: 'withdraw'; page: string; expectedRevision: number; requestId: string; reason: string }
  | { action: 'supersede'; page: string; replaces: string[]; expectedRevision: number; requestId: string; reason: string }
  | { action: 'merge'; page: string; other: string; expectedRevision?: number; requestId: string; reason: string }
  | { action: 'undo'; target: string; requestId: string; reason: string };

/** What one operation did to the files. */
export type WikiLifecycleEffect =
  | { kind: 'write'; filename: string; revisionBefore: number; revisionAfter: number; sha256After: string }
  | { kind: 'create'; filename: string; sha256After: string }
  | { kind: 'archive'; filename: string; sha256: string; revision?: number }
  /** filename is the merged page the claim named as its subject before the merge */
  | { kind: 'claim'; filename: string; claimId: string; subjectBefore: string; sha256After: string };

export interface WikiLifecycleReceipt {
  requestId: string;
  action: WikiLifecycleInput['action'];
  /** The request with file names, as it was applied; a repeat with the same id must match it */
  request: WikiLifecycleInput;
  recordedAt: string;
  effects: WikiLifecycleEffect[];
  /** For undo: the request id of the operation it reverted */
  target?: string;
  /** For an operation: the request id of the undo that reverted it */
  undoneBy?: string;
}

type WriteEffect = Extract<WikiLifecycleEffect, { kind: 'write' }>;

function toFilename(page: string): string {
  return page.endsWith('.md') ? page : `${page}.md`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}

/** JSON with the keys of every object sorted: equal requests have equal text. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return item;
  });
}

function normalizeRequest(input: WikiLifecycleInput): WikiLifecycleInput {
  if (!REQUEST_ID_PATTERN.test(input.requestId)) {
    throw new Error('requestId: use 1 to 128 letters, digits, dots, dashes or underscores');
  }
  switch (input.action) {
    case 'undo':
      if (!REQUEST_ID_PATTERN.test(input.target)) {
        throw new Error('target: use 1 to 128 letters, digits, dots, dashes or underscores');
      }
      return input;
    case 'supersede':
      return { ...input, page: toFilename(input.page), replaces: input.replaces.map(toFilename) };
    case 'merge':
      return { ...input, page: toFilename(input.page), other: toFilename(input.other) };
    default:
      return { ...input, page: toFilename(input.page) };
  }
}

function receiptPath(root: string, requestId: string): string {
  return join(getWikiDir(root), RECEIPTS_DIR, `${requestId}.json`);
}

function readReceipt(root: string, requestId: string): WikiLifecycleReceipt | null {
  const path = receiptPath(root, requestId);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf-8')) as WikiLifecycleReceipt;
}

function writeReceipt(root: string, receipt: WikiLifecycleReceipt): void {
  mkdirSync(join(getWikiDir(root), RECEIPTS_DIR), { recursive: true });
  atomicWriteFileSync(receiptPath(root, receipt.requestId), `${JSON.stringify(receipt, null, 2)}\n`);
}

function loadPage(root: string, filename: string): WikiPage {
  const page = readPage(root, filename);
  if (!page) throw new Error(`wiki page not found: ${filename}`);
  return page;
}

function requireActive(page: WikiPage): void {
  if (!isActivePage(page)) throw new Error(`${page.filename} is ${page.frontmatter.lifecycle}, not active`);
}

function requireRevision(page: WikiPage, expected: number | undefined): void {
  if (expected === undefined) return;
  const current = page.frontmatter.revision ?? 1;
  if (current !== expected) {
    throw new Error(`revision_mismatch: ${page.filename} is at revision ${current}, expected ${expected}`);
  }
}

function supersededPage(page: WikiPage, by: string, at: string, reason: string): WikiPage {
  return {
    ...page,
    frontmatter: { ...page.frontmatter, lifecycle: 'superseded', superseded_by: by, lifecycle_at: at, lifecycle_reason: reason },
  };
}

/** Write a page and record the revision change and the hash of the new bytes. MUST be called inside withWikiLock. */
function writeTracked(root: string, page: WikiPage, requestId: string, op: string, effects: WikiLifecycleEffect[]): void {
  const revisionBefore = page.frontmatter.revision ?? 1;
  writePageUnsafe(root, page, { op, requestId });
  const effect: WriteEffect = {
    kind: 'write',
    filename: page.filename,
    revisionBefore,
    revisionAfter: page.frontmatter.revision ?? revisionBefore + 1,
    sha256After: sha256Hex(readFileSync(join(getWikiDir(root), page.filename))),
  };
  effects.push(effect);
}

function correct(
  root: string,
  request: Extract<WikiLifecycleInput, { action: 'correct' }>,
  requestId: string,
  effects: WikiLifecycleEffect[],
): void {
  assertNotBlacklisted(root, [request.title, request.content]);
  const original = loadPage(root, request.page);
  requireActive(original);
  requireRevision(original, request.expectedRevision);
  const filename = resolvePageFilename(root, request.title);
  if (filename === original.filename) throw new Error('the replacement needs another title than the page it replaces');
  if (readPage(root, filename)) throw new Error(`a page already exists: ${filename}`);

  const now = nowIso();
  const replacement: WikiPage = {
    filename,
    frontmatter: {
      title: request.title,
      tags: request.tags ?? original.frontmatter.tags,
      created: now,
      updated: now,
      sources: [],
      links: [],
      category: request.category ?? original.frontmatter.category,
      confidence: original.frontmatter.confidence,
      schemaVersion: WIKI_SCHEMA_VERSION,
      supersedes: [original.filename],
    },
    content: `\n# ${request.title}\n\n${request.content}\n`,
  };
  writePageUnsafe(root, replacement, { op: 'correct', requestId });
  effects.push({
    kind: 'create',
    filename,
    sha256After: sha256Hex(readFileSync(join(getWikiDir(root), filename))),
  });
  writeTracked(root, supersededPage(original, filename, now, request.reason), requestId, 'correct', effects);
}

function withdraw(
  root: string,
  request: Extract<WikiLifecycleInput, { action: 'withdraw' }>,
  requestId: string,
  effects: WikiLifecycleEffect[],
): void {
  const page = loadPage(root, request.page);
  requireActive(page);
  requireRevision(page, request.expectedRevision);
  writeTracked(root, {
    ...page,
    frontmatter: {
      ...page.frontmatter,
      lifecycle: 'withdrawn',
      lifecycle_at: nowIso(),
      lifecycle_reason: request.reason,
    },
  }, requestId, 'withdraw', effects);
}

function supersede(
  root: string,
  request: Extract<WikiLifecycleInput, { action: 'supersede' }>,
  requestId: string,
  effects: WikiLifecycleEffect[],
): void {
  if (request.replaces.length === 0 || request.replaces.length > MAX_SUPERSEDED_PAGES) {
    throw new Error(`supersede takes at least one and at most ${MAX_SUPERSEDED_PAGES} replaced pages`);
  }
  const survivor = loadPage(root, request.page);
  requireActive(survivor);
  requireRevision(survivor, request.expectedRevision);
  const replaces = unique(request.replaces);
  if (replaces.includes(survivor.filename)) throw new Error('a page cannot supersede itself');
  // Load and check every replaced page before the first write.
  const replaced = replaces.map(filename => {
    const page = loadPage(root, filename);
    requireActive(page);
    return page;
  });

  const now = nowIso();
  for (const page of replaced) {
    writeTracked(root, supersededPage(page, survivor.filename, now, request.reason), requestId, 'supersede', effects);
  }
  writeTracked(root, {
    ...survivor,
    frontmatter: {
      ...survivor.frontmatter,
      supersedes: unique([...(survivor.frontmatter.supersedes ?? []), ...replaces]),
    },
  }, requestId, 'supersede', effects);
}

/** The page with links to the merged page pointed at the survivor, or null when it links to neither. */
function redirectLinks(root: string, page: WikiPage, other: WikiPage, survivor: WikiPage): WikiPage | null {
  const names = new Set(
    extractWikiLinkNames(page.content).filter(name => resolvePageFilename(root, name) === other.filename),
  );
  const linksToOther = page.frontmatter.links.includes(other.filename);
  if (names.size === 0 && !linksToOther) return null;

  const content = page.content.replace(/\[\[([^\]]+)\]\]/g, (match: string, inner: string) =>
    names.has(inner.trim()) ? `[[${survivor.frontmatter.title}]]` : match);
  const links = unique(page.frontmatter.links.map(link => (link === other.filename ? survivor.filename : link)))
    .filter(link => link !== page.filename);
  return { ...page, content, frontmatter: { ...page.frontmatter, links } };
}

function merge(
  root: string,
  survivorName: string,
  otherName: string,
  expectedRevision: number | undefined,
  requestId: string,
  effects: WikiLifecycleEffect[],
): void {
  if (survivorName === otherName) throw new Error('merge needs two different pages');
  const survivor = loadPage(root, survivorName);
  requireActive(survivor);
  requireRevision(survivor, expectedRevision);
  const other = loadPage(root, otherName);
  requireActive(other);
  assertNotBlacklisted(root, [survivor.content, other.content]);

  // Check everything that can refuse before the first write.
  const wikiDir = ensureWikiDir(root);
  const archiveDir = join(wikiDir, ARCHIVE_DIR);
  const from = join(wikiDir, other.filename);
  const to = join(archiveDir, other.filename);
  if (existsSync(to)) throw new Error(`archive already holds ${other.filename}`);

  for (const page of readAllPages(root)) {
    if (page.filename === other.filename) continue;
    const isSurvivor = page.filename === survivor.filename;
    const redirected = redirectLinks(root, page, other, survivor);
    if (!redirected && !isSurvivor) continue;
    const base = redirected ?? page;
    const updated: WikiPage = isSurvivor
      ? { ...base, frontmatter: { ...base.frontmatter, merged_from: unique([...(base.frontmatter.merged_from ?? []), other.filename]) } }
      : base;
    writeTracked(root, updated, requestId, 'merge', effects);
  }

  // Claims about the archived page name the survivor now: the subject lookup reads the tags of the page the archive removes.
  for (const claim of listClaims(root)) {
    if (claim.frontmatter.subject !== other.filename) continue;
    const moved = { frontmatter: { ...claim.frontmatter, subject: survivor.filename }, text: claim.text };
    writeClaimUnsafe(root, moved);
    effects.push({
      kind: 'claim',
      filename: other.filename,
      claimId: claim.frontmatter.id,
      subjectBefore: other.filename,
      sha256After: sha256Hex(Buffer.from(serializeClaim(moved), 'utf-8')),
    });
  }

  // The archived page keeps its current version in its history, so reads at earlier times still find it.
  mkdirSync(archiveDir, { recursive: true });
  const bytes = readFileSync(from);
  const revision = other.frontmatter.revision ?? 1;
  appendSnapshotUnsafe(wikiDir, other.filename, {
    revision,
    recordedAt: recordedSince(readHistoryRows(wikiDir, other.filename), other.frontmatter.created),
    supersededAt: nowIso(),
    op: 'merge',
    requestId,
    bytes,
  });
  renameSync(from, to);
  effects.push({ kind: 'archive', filename: other.filename, sha256: sha256Hex(bytes), revision });
}

/** Revert the effects of an earlier operation. Refuses when a page changed since that operation. */
function undo(root: string, targetId: string, undoRequestId: string): void {
  const target = readReceipt(root, targetId);
  if (!target) throw new Error(`no receipt for ${targetId}`);
  if (target.action === 'undo') throw new Error('an undo cannot be undone');
  if (target.undoneBy) throw new Error(`${targetId} was already undone by ${target.undoneBy}`);

  // Check every effect before the first change, so a refusal on a later effect leaves the wiki as it was.
  // An I/O error while the steps run is not rolled back.
  const wikiDir = getWikiDir(root);
  // Preflight: a blacklisted text among the restored bytes refuses the undo before any effect is applied.
  for (const effect of target.effects) {
    if (effect.kind === 'archive') {
      const archived = join(wikiDir, ARCHIVE_DIR, effect.filename);
      if (existsSync(archived)) assertNotBlacklisted(root, [readFileSync(archived, 'utf-8')]);
    } else if (effect.kind === 'write') {
      const bytes = readSnapshotBytes(wikiDir, effect.filename, effect.revisionBefore);
      if (bytes) assertNotBlacklisted(root, [bytes.toString('utf-8')]);
    }
  }
  const steps: Array<() => void> = [];
  for (const effect of [...target.effects].reverse()) {
    if (effect.kind === 'claim') {
      const claim = readClaim(root, effect.claimId);
      if (!claim || sha256Hex(Buffer.from(serializeClaim(claim), 'utf-8')) !== effect.sha256After) {
        throw new Error(`claim ${effect.claimId} changed since ${targetId}; undo refused`);
      }
      steps.push(() => {
        writeClaimUnsafe(root, { frontmatter: { ...claim.frontmatter, subject: effect.subjectBefore }, text: claim.text });
      });
      continue;
    }
    if (effect.kind === 'archive') {
      const archived = join(wikiDir, ARCHIVE_DIR, effect.filename);
      const restored = join(wikiDir, effect.filename);
      if (!existsSync(archived) || sha256Hex(readFileSync(archived)) !== effect.sha256) {
        throw new Error(`${effect.filename} in the archive changed since ${targetId}; undo refused`);
      }
      if (existsSync(restored)) throw new Error(`a page named ${effect.filename} exists; undo refused`);
      steps.push(() => {
        renameSync(archived, restored);
        if (effect.revision !== undefined) removeSnapshotUnsafe(wikiDir, effect.filename, effect.revision);
      });
      continue;
    }

    const filename = effect.filename;
    const current = join(wikiDir, filename);
    if (!existsSync(current) || sha256Hex(readFileSync(current)) !== effect.sha256After) {
      throw new Error(`${filename} changed since ${targetId}; undo refused`);
    }
    if (effect.kind === 'create') {
      steps.push(() => {
        deletePageUnsafe(root, filename);
      });
      continue;
    }
    const revisionBefore = effect.revisionBefore;
    const bytes = readSnapshotBytes(wikiDir, filename, revisionBefore);
    if (!bytes) throw new Error(`stored version ${revisionBefore} of ${filename} is gone; undo refused`);
    steps.push(() => {
      atomicWriteFileSync(current, bytes);
      removeSnapshotUnsafe(wikiDir, filename, revisionBefore);
    });
  }
  for (const step of steps) step();
  writeReceipt(root, { ...target, undoneBy: undoRequestId });
}

/**
 * Run one lifecycle operation under the wiki lock and return its receipt.
 * A request id used before returns the stored receipt when the request is the same.
 */
export function runWikiLifecycle(root: string, input: WikiLifecycleInput): WikiLifecycleReceipt {
  if (!historyEnabled()) throw new Error('wiki lifecycle needs OMC_WIKI_HISTORY=1');
  const request = normalizeRequest(input);
  return withWikiLock(root, () => {
    const stored = readReceipt(root, request.requestId);
    if (stored) {
      if (canonical(stored.request) !== canonical(request)) {
        throw new Error(`requestId ${request.requestId} was already used for a different request`);
      }
      return stored;
    }

    const effects: WikiLifecycleEffect[] = [];
    switch (request.action) {
      case 'correct':
        correct(root, request, request.requestId, effects);
        break;
      case 'withdraw':
        withdraw(root, request, request.requestId, effects);
        break;
      case 'supersede':
        supersede(root, request, request.requestId, effects);
        break;
      case 'merge':
        merge(root, request.page, request.other, request.expectedRevision, request.requestId, effects);
        break;
      case 'undo':
        undo(root, request.target, request.requestId);
        break;
    }

    const receipt: WikiLifecycleReceipt = {
      requestId: request.requestId,
      action: request.action,
      request,
      recordedAt: nowIso(),
      effects,
      ...(request.action === 'undo' ? { target: request.target } : {}),
    };
    writeReceipt(root, receipt);
    updateIndexUnsafe(root);
    appendLogUnsafe(root, {
      timestamp: receipt.recordedAt,
      operation: 'lifecycle',
      pagesAffected: unique(effects.map(effect => effect.filename)),
      summary: `${request.action} (${request.requestId}): ${request.reason}`,
    });
    return receipt;
  });
}
