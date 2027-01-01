/**
 * Evidence descriptors (OMC_WIKI_CLAIMS=1): what a claim rests on, one JSON file each under .omc/wiki/evidence/.
 *
 * A file descriptor stores the sha256 of the file. A read compares it with the file as it is now, so a changed
 * file shows as drift. A file of up to 1 MiB is also copied to evidence/files/<id>/, so the bytes that were
 * checked stay on disk, except a file with a secret-looking name (.env, *.pem, *.key, credentials, ...) and any
 * file whose privacyTier is private: those are hashed but not copied. Only file evidence is hashed: no text is
 * extracted from it, and no OCR is run. The lines and quote of a descriptor are free text, stored as given:
 * they are not checked against the file, and the drift check hashes the whole file.
 */

import { createHash, randomUUID } from 'crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, rmSync, statSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { assertNotBlacklisted } from '../../lib/memory-guard/blacklist.js';
import { pointerSecretPath } from '../../../scripts/lib/jev-pointer-secret-path.mjs';
import { CLAIM_ID_PATTERN, type ClaimConfidence } from './claims.js';
import { sha256Hex } from './history.js';
import { getWikiDir, readPage, withWikiLock } from './storage.js';
import type { WikiPage } from './types.js';

const EVIDENCE_DIR = 'evidence';
const FILES_DIR = 'files';
/** Files up to this size are copied next to their descriptor; larger ones keep only the descriptor. */
export const MAX_COPY_BYTES = 1024 * 1024;

export const EVIDENCE_KINDS = ['file', 'url', 'session', 'command', 'page'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
export const PRIVACY_TIERS = ['public', 'internal', 'private'] as const;
export type PrivacyTier = (typeof PRIVACY_TIERS)[number];

export interface EvidenceLines {
  from: number;
  to: number;
}

export interface EvidenceDescriptor {
  id: string;
  kind: EvidenceKind;
  /** file: the path relative to the project root */
  path?: string;
  /** url, session, command, page: what the evidence refers to */
  ref?: string;
  /** file: sha256 of the file bytes when the evidence was attached or last reconciled */
  sha256?: string;
  attribution?: string;
  lines?: EvidenceLines;
  /** Quote from the source that the claim relies on */
  quote?: string;
  weight?: number;
  confidence?: ClaimConfidence;
  privacyTier: PrivacyTier;
  /** Copy of the file, relative to the evidence directory: files/<id>/<name> */
  copied?: string;
  attachedAt: string;
  reconciledAt?: string;
}

export interface EvidenceAttachInput {
  kind: EvidenceKind;
  path?: string;
  ref?: string;
  attribution?: string;
  lines?: EvidenceLines;
  quote?: string;
  weight?: number;
  confidence?: ClaimConfidence;
  privacyTier?: PrivacyTier;
}

/** The check of one descriptor against the file it names. not-hashed: the kind has no file to compare. */
export interface EvidenceState {
  state: 'ok' | 'drift' | 'missing' | 'not-hashed';
}

export interface EvidenceReconcileEntry {
  id: string;
  path: string;
  state: 'drift' | 'missing';
  /** True when the stored hash was replaced by the current one (never on a dry run) */
  updated: boolean;
}

function evidenceDir(root: string): string {
  return join(getWikiDir(root), EVIDENCE_DIR);
}

function descriptorPath(root: string, id: string): string {
  return join(evidenceDir(root), `${id}.json`);
}

/** The absolute path of a project file. Throws unless the path is relative, inside the project and an existing file. */
function projectFile(root: string, rel: string | undefined): string {
  const invalid = `evidence path must be a project file, relative and inside the project: ${rel ?? ''}`;
  if (!rel || isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw new PathRefusedError(invalid);
  const abs = resolve(root, rel);
  if (!abs.startsWith(resolve(root) + sep) || !existsSync(abs) || !statSync(abs).isFile()) throw new PathRefusedError(invalid);
  // A symlink inside the project may point outside it: the real paths decide, and the real file is the one read.
  const real = realpathSync(abs);
  if (!real.startsWith(realpathSync(root) + sep) || !statSync(real).isFile()) throw new PathRefusedError(invalid);
  return real;
}

/** The first path that exists as an entry (a link counts), from the given path upwards. */
function existingAncestor(path: string): string {
  for (let probe = path; ; probe = dirname(probe)) {
    try {
      lstatSync(probe);
      return probe;
    } catch (error) {
      if (dirname(probe) === probe) throw error;
    }
  }
}

/** A path refused for lying outside the project or the wiki folder. reconcileEvidence catches this one and nothing else. */
class PathRefusedError extends Error {}

/** The real copy folder must lie inside the real wiki folder. Checked before any copy is written or removed; a folder outside throws. */
function assertCopyFolderInWiki(root: string, folder: string): void {
  mkdirSync(getWikiDir(root), { recursive: true });
  const wiki = realpathSync(getWikiDir(root));
  const real = realpathSync(existingAncestor(folder));
  if (real !== wiki && !real.startsWith(wiki + sep)) {
    throw new PathRefusedError(`evidence copy folder lies outside the wiki folder: ${folder}`);
  }
}

/** A stored copy must be files/<id>/<name> with one plain name, so a descriptor cannot point outside the evidence folder. */
function copyInsideEvidence(id: string, copied: string | undefined): boolean {
  if (copied === undefined) return true;
  if (typeof copied !== 'string') return false;
  const prefix = `${FILES_DIR}/${id}/`;
  if (!copied.startsWith(prefix)) return false;
  const name = copied.slice(prefix.length);
  return name !== '' && name !== '.' && name !== '..' && !/[\\/]/.test(name);
}

/** Names that look like credentials: such a file is hashed but never copied into the wiki. */
const SECRET_FILE_NAME = /^\.env(\..*)?$|secret|credential|\.(pem|key|p12|pfx)$|^id_(rsa|ed25519|ecdsa)$/i;

/** sha256 of a file, read in chunks so the whole file is not held in memory. */
function hashFileSync(abs: string): string {
  const hash = createHash('sha256');
  const fd = openSync(abs, 'r');
  try {
    const chunk = Buffer.alloc(64 * 1024);
    for (let n = readSync(fd, chunk, 0, chunk.length, null); n > 0; n = readSync(fd, chunk, 0, chunk.length, null)) {
      hash.update(chunk.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function writeDescriptorUnsafe(root: string, descriptor: EvidenceDescriptor): void {
  mkdirSync(evidenceDir(root), { recursive: true });
  atomicWriteFileSync(descriptorPath(root, descriptor.id), `${JSON.stringify(descriptor, null, 2)}\n`);
}

/** Attach a piece of evidence. A file is hashed and, up to MAX_COPY_BYTES, copied. */
export function attachEvidence(root: string, input: EvidenceAttachInput): EvidenceDescriptor {
  return withWikiLock(root, () => {
    // The quote and the reference are stored text: with the guard on, a blacklisted one is refused.
    assertNotBlacklisted(root, [input.quote, input.ref].filter((text): text is string => typeof text === 'string'));
    const id = `ev-${randomUUID()}`;
    const descriptor: EvidenceDescriptor = {
      id,
      kind: input.kind,
      privacyTier: input.privacyTier ?? 'internal',
      attachedAt: new Date().toISOString(),
    };
    if (input.attribution !== undefined) descriptor.attribution = input.attribution;
    if (input.lines !== undefined) descriptor.lines = input.lines;
    if (input.quote !== undefined) descriptor.quote = input.quote;
    if (input.weight !== undefined) descriptor.weight = input.weight;
    if (input.confidence !== undefined) descriptor.confidence = input.confidence;

    if (input.kind === 'file') {
      const abs = projectFile(root, input.path);
      const name = basename(abs);
      descriptor.path = input.path;
      if (statSync(abs).size <= MAX_COPY_BYTES) {
        const bytes = readFileSync(abs);
        descriptor.sha256 = sha256Hex(bytes);
        // pointerSecretPath needs the full path: prod.env is refused only with a separator before it.
        if (descriptor.privacyTier !== 'private' && !SECRET_FILE_NAME.test(name) && !pointerSecretPath(abs)) {
          const copyFolder = join(evidenceDir(root), FILES_DIR, id);
          assertCopyFolderInWiki(root, copyFolder);
          atomicWriteFileSync(join(copyFolder, name), bytes);
          descriptor.copied = `${FILES_DIR}/${id}/${name}`;
        }
      } else {
        descriptor.sha256 = hashFileSync(abs);
      }
    } else {
      if (!input.ref) throw new Error(`${input.kind} evidence needs ref`);
      descriptor.ref = input.ref;
    }

    writeDescriptorUnsafe(root, descriptor);
    return descriptor;
  });
}

/** Read one descriptor by id. Null when it does not exist or cannot be parsed. */
export function readEvidence(root: string, id: string): EvidenceDescriptor | null {
  if (!CLAIM_ID_PATTERN.test(id)) return null;
  const path = descriptorPath(root, id);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as EvidenceDescriptor;
    return parsed.id === id && copyInsideEvidence(id, parsed.copied) ? parsed : null;
  } catch {
    return null;
  }
}

/** Every readable descriptor of a wiki root, sorted by id. */
export function listEvidence(root: string): EvidenceDescriptor[] {
  const dir = evidenceDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(name => name.endsWith('.json'))
    .sort()
    .flatMap(name => {
      const descriptor = readEvidence(root, name.slice(0, -'.json'.length));
      return descriptor ? [descriptor] : [];
    });
}

/** Compare a project file with a stored sha256 computed by `hash`. A file that is gone, is no longer a regular file inside the project, or cannot be read counts as missing. */
function compareFile(root: string, path: string, sha256: string, hash: (abs: string) => string): 'ok' | 'drift' | 'missing' {
  let current: string;
  try {
    current = hash(projectFile(root, path));
  } catch {
    return 'missing';
  }
  return current === sha256 ? 'ok' : 'drift';
}

/** Compare a descriptor with the file it names as it is now. */
export function evidenceState(root: string, descriptor: EvidenceDescriptor): EvidenceState {
  if (descriptor.kind !== 'file' || descriptor.path === undefined || descriptor.sha256 === undefined) {
    return { state: 'not-hashed' };
  }
  return { state: compareFile(root, descriptor.path, descriptor.sha256, hashFileSync) };
}

/** Re-hash one drifted file and refresh its copy. Throws when the file or the copy folder resolves outside the wiki. */
function refreshEvidence(root: string, descriptor: EvidenceDescriptor): void {
  const file = projectFile(root, descriptor.path);
  // Only a file that keeps a copy is read into memory, and only within the copy cap; any other file is hashed in chunks.
  const bytes = descriptor.copied !== undefined && statSync(file).size <= MAX_COPY_BYTES ? readFileSync(file) : null;
  const next: EvidenceDescriptor = {
    ...descriptor,
    sha256: bytes ? sha256Hex(bytes) : hashFileSync(file),
    reconciledAt: new Date().toISOString(),
  };
  if (descriptor.copied !== undefined) {
    const copyPath = join(evidenceDir(root), descriptor.copied);
    assertCopyFolderInWiki(root, dirname(copyPath));
    if (bytes && bytes.length <= MAX_COPY_BYTES) {
      mkdirSync(dirname(copyPath), { recursive: true });
      atomicWriteFileSync(copyPath, bytes);
    } else {
      rmSync(copyPath, { force: true });
      delete next.copied;
    }
  }
  writeDescriptorUnsafe(root, next);
}

/**
 * List the file evidence that drifted or went missing. Without dryRun the stored hash of a drifted file is
 * replaced by the current one, and its copy is refreshed (or removed when the file is now over MAX_COPY_BYTES).
 */
export function reconcileEvidence(root: string, dryRun: boolean): EvidenceReconcileEntry[] {
  return withWikiLock(root, () => {
    const entries: EvidenceReconcileEntry[] = [];
    for (const descriptor of listEvidence(root)) {
      if (descriptor.path === undefined) continue;
      // A descriptor whose path is refused (a file outside the project, or a copy folder outside the wiki) fails alone: it is listed as not updated and the rest still reconcile. Other errors, such as ENOSPC, propagate.
      let state: EvidenceReconcileEntry['state'] = 'drift';
      try {
        const current = evidenceState(root, descriptor).state;
        if (current !== 'drift' && current !== 'missing') continue;
        state = current;
        if (dryRun || state === 'missing') {
          entries.push({ id: descriptor.id, path: descriptor.path, state, updated: false });
          continue;
        }
        refreshEvidence(root, descriptor);
      } catch (error) {
        if (!(error instanceof PathRefusedError)) throw error;
        entries.push({ id: descriptor.id, path: descriptor.path, state, updated: false });
        continue;
      }
      entries.push({ id: descriptor.id, path: descriptor.path, state, updated: true });
    }
    return entries;
  });
}

// File sources of a wiki page. A page keeps them in its sources as `file:<path>#sha256:<hex>`; the hash is taken
// from the file with CRLF read as LF, so a line-ending change alone is not a change. No copy of the file is made.

const FILE_SOURCE = 'file:';
/** The prefix is matched without regard to case: `File:src/a.ts` is the same source as `file:src/a.ts`. */
const FILE_PREFIX = /^file:/i;
const SOURCE_HASH = '#sha256:';
const CR = 0x0d;
const LF = 0x0a;
const UTF8_BOM = [0xef, 0xbb, 0xbf];
/** A line range or line anchor after a path: `:12`, `:1-2`, `#L1`, `#L1-L2` */
const LINE_SUFFIX = /(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/;
/** Control characters and the Unicode line separators: a path with one would break the line that names it */
const CONTROL_CHARS = /[\p{Cc}\u2028\u2029]/gu;

interface FileSource {
  path: string;
  /** The hash stored with the source; absent for a `file:<path>` source that was never hashed */
  sha256?: string;
}

function parseFileSource(source: string): FileSource | null {
  if (!FILE_PREFIX.test(source)) return null;
  const mark = source.lastIndexOf(SOURCE_HASH);
  const hash = mark === -1 ? '' : source.slice(mark + SOURCE_HASH.length);
  return /^[0-9a-f]{64}$/.test(hash)
    ? { path: source.slice(FILE_SOURCE.length, mark), sha256: hash }
    : { path: source.slice(FILE_SOURCE.length) };
}

/** The file a source names, hashed or not; undefined for any other source. */
export function fileSourcePath(source: string): string | undefined {
  return parseFileSource(source)?.path;
}

/**
 * The path of a file source in the form it is stored: `/` separators, no line range, no control characters, relative to
 * the project root when it is inside the project. A path outside the project keeps its cleaned form.
 */
export function normalizeFileSourcePath(root: string, raw: string): string {
  const cleaned = raw.replace(CONTROL_CHARS, '').trim().replace(/\\/g, '/').replace(LINE_SUFFIX, '').trim();
  const rel = relative(resolve(root), resolve(root, cleaned));
  const parts = rel.split(/[\\/]/);
  if (cleaned === '' || rel === '' || isAbsolute(rel) || parts[0] === '..') return cleaned;
  return parts.join('/');
}

/** Whether a file source names a regular file inside the project now. Only the path is checked, not the content. */
export function isProjectFile(root: string, path: string): boolean {
  try {
    projectFile(root, path);
    return true;
  } catch {
    return false;
  }
}

/** A path for display: control characters removed, so a name cannot start a new line. */
function displayPath(path: string): string {
  return path.replace(CONTROL_CHARS, '');
}

/**
 * sha256 of a file that is a source. A text file is hashed with CRLF read as LF and a leading UTF-8 byte order mark
 * left out, so a line-ending or BOM change alone is no change. A file with a NUL byte is binary: it is hashed as it is,
 * read again from its start. Streamed in chunks.
 */
function hashSourceFile(abs: string): string {
  const text = createHash('sha256');
  let binary = false;
  const fd = openSync(abs, 'r');
  try {
    const input = Buffer.alloc(64 * 1024);
    const output = Buffer.alloc(input.length + 1);
    let heldCr = false;
    let first = true;
    for (let n = readSync(fd, input, 0, input.length, null); n > 0; n = readSync(fd, input, 0, input.length, null)) {
      const chunk = input.subarray(0, n);
      if (chunk.includes(0)) {
        binary = true;
        break;
      }
      const start = first && n >= UTF8_BOM.length && UTF8_BOM.every((byte, i) => input[i] === byte) ? UTF8_BOM.length : 0;
      first = false;
      if (heldCr) {
        heldCr = false;
        if (input[0] !== LF) text.update(Buffer.from([CR]));
      }
      if (chunk.indexOf(CR) === -1) {
        // No CR in the chunk: its bytes are hashed as they are, without the byte loop.
        text.update(chunk.subarray(start));
        continue;
      }
      let len = 0;
      for (let i = start; i < n; i++) {
        const byte = input[i];
        if (byte === CR) {
          if (i + 1 === n) {
            heldCr = true;
            continue;
          }
          if (input[i + 1] === LF) continue;
        }
        output[len++] = byte;
      }
      text.update(output.subarray(0, len));
    }
    if (heldCr && !binary) text.update(Buffer.from([CR]));
  } finally {
    closeSync(fd);
  }
  return binary ? hashFileSync(abs) : text.digest('hex');
}

/** The digest of a file source's file, or undefined when it is not a readable file inside the project. */
function digestOfSource(root: string, path: string): string | undefined {
  try {
    return hashSourceFile(projectFile(root, path));
  } catch {
    return undefined;
  }
}

/** The stored form of a file source: the normalized path, then the hash when there is one. */
function fileForm(path: string, sha256?: string): string {
  return `${FILE_SOURCE}${path}${sha256 === undefined ? '' : `${SOURCE_HASH}${sha256}`}`;
}

/** The identity of a source: a file source is its normalized path, any other source is itself. */
export function sourceKey(root: string, source: string): string {
  const file = parseFileSource(source);
  return file ? fileForm(normalizeFileSourcePath(root, file.path)) : source;
}

/**
 * The sources a page keeps after a merge. Existing entries are kept (a file source in its normalized form, with its stored
 * hash), so an entry does not disappear because its file is gone. Only a source named in `removeSources` is taken off.
 * An incoming file source with a hash replaces the stored one for the same file; an incoming one without a hash does not
 * replace a stored hash. `removed` lists the sources taken off; `missing` lists the kept file sources whose file is not a
 * project file now.
 */
export function mergeStoredSources(
  root: string,
  existing: readonly string[],
  incoming: readonly string[],
  removeSources: readonly string[],
): { sources: string[]; removed: string[]; missing: string[] } {
  const removeKeys = new Set(removeSources.map(source => sourceKey(root, source)));
  const stored = new Map<string, string>();
  const removed: string[] = [];
  for (const source of existing) {
    const key = sourceKey(root, source);
    if (key === FILE_SOURCE) continue;
    if (removeKeys.has(key)) {
      removed.push(keyLabel(key));
      continue;
    }
    const file = parseFileSource(source);
    const value = file ? fileForm(keyLabel(key), file.sha256) : source;
    // Of two stored entries for one file, the one with a hash is kept
    const old = stored.get(key);
    if (old === undefined || (parseFileSource(old)?.sha256 === undefined && file?.sha256 !== undefined)) {
      stored.set(key, value);
    }
  }
  for (const source of incoming) {
    const key = sourceKey(root, source);
    const file = parseFileSource(source);
    if (file && file.sha256 === undefined && stored.has(key)) continue;
    stored.set(key, source);
  }
  const missing: string[] = [];
  for (const key of stored.keys()) {
    if (key.startsWith(FILE_SOURCE) && !isProjectFile(root, keyLabel(key))) missing.push(keyLabel(key));
  }
  return { sources: [...stored.values()], removed: [...new Set(removed)], missing };
}

/** The paths of the file sources in `sources` that are stored without a hash. */
export function unhashedFilePaths(sources: readonly string[]): string[] {
  return sources.flatMap(source => {
    const file = parseFileSource(source);
    return file && file.sha256 === undefined ? [file.path] : [];
  });
}

/** The path part of a file source key (for a key that is not a file source, the key itself). */
function keyLabel(key: string): string {
  return key.startsWith(FILE_SOURCE) ? key.slice(FILE_SOURCE.length) : key;
}

/**
 * The file sources as a page stores them: each names its file by the normalized path and carries the current hash of that
 * file. A file that cannot be read (missing, outside the project, not a regular file) is stored without a hash and listed
 * in `unhashed`, so nothing is checked for it later. A source with an empty path is dropped; one file gives one entry.
 */
export function recordFileSources(root: string, sources: readonly string[]): { sources: string[]; unhashed: string[] } {
  const recorded: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const file = parseFileSource(source);
    if (!file) {
      recorded.push(source);
      continue;
    }
    const path = normalizeFileSourcePath(root, file.path);
    if (path === '' || seen.has(path)) continue;
    seen.add(path);
    const digest = digestOfSource(root, path);
    recorded.push(digest === undefined ? `${FILE_SOURCE}${path}` : `${FILE_SOURCE}${path}${SOURCE_HASH}${digest}`);
  }
  const unhashed = recorded.flatMap(source => {
    const file = parseFileSource(source);
    return file && file.sha256 === undefined ? [file.path] : [];
  });
  return { sources: recorded, unhashed };
}

/** Checks the file sources of the pages one tool call reads. Each line names a source whose file changed or is gone. */
export type SourceCheck = (sources: readonly string[]) => string[];

/**
 * A checker for the file sources of the pages a tool call reads. A source without a stored hash gives no line, so older
 * pages read as they did before. A file is hashed once per checker, however many pages name it.
 */
export function staleSourceChecker(root: string): SourceCheck {
  const digests = new Map<string, string>();
  return sources => {
    const lines: string[] = [];
    for (const source of sources) {
      const file = parseFileSource(source);
      if (file?.sha256 === undefined) continue;
      const shown = displayPath(file.path);
      let abs: string;
      try {
        abs = projectFile(root, file.path);
      } catch {
        lines.push(missingLine(shown));
        continue;
      }
      let digest = digests.get(abs);
      if (digest === undefined) {
        try {
          digest = hashSourceFile(abs);
        } catch {
          lines.push(missingLine(shown));
          continue;
        }
        digests.set(abs, digest);
      }
      if (digest !== file.sha256) lines.push(`${shown} changed since this note was written; check the note against it`);
    }
    return lines;
  };
}

function missingLine(path: string): string {
  return `${path} is missing (moved, deleted or outside the project); check the note against it`;
}

/** The check lines of a page. A withdrawn page gives none, because it is not served as current. */
export function pageStaleLines(page: WikiPage, check: SourceCheck): string[] {
  return page.frontmatter.lifecycle === 'withdrawn' ? [] : check(page.frontmatter.sources);
}

/**
 * The check lines of a wiki page read as a file. Only a page file in the wiki directory of `root` gives lines (the directory
 * follows OMC_STATE_DIR); any other path gives none.
 */
export function staleLinesForPageFile(root: string, pageFile: string): string[] {
  if (realPath(dirname(pageFile)) !== realPath(getWikiDir(root))) return [];
  const page = readPage(root, basename(pageFile));
  return page ? pageStaleLines(page, staleSourceChecker(root)) : [];
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
