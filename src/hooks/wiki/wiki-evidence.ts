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
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, rmSync, statSync } from 'fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { assertNotBlacklisted } from '../../lib/memory-guard/blacklist.js';
import { CLAIM_ID_PATTERN, type ClaimConfidence } from './claims.js';
import { sha256Hex } from './history.js';
import { getWikiDir, withWikiLock } from './storage.js';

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
  if (!rel || isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw new Error(invalid);
  const abs = resolve(root, rel);
  if (!abs.startsWith(resolve(root) + sep) || !existsSync(abs) || !statSync(abs).isFile()) throw new Error(invalid);
  // A symlink inside the project may point outside it: the real paths decide, and the real file is the one read.
  const real = realpathSync(abs);
  if (!real.startsWith(realpathSync(root) + sep) || !statSync(real).isFile()) throw new Error(invalid);
  return real;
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
        if (descriptor.privacyTier !== 'private' && !SECRET_FILE_NAME.test(name)) {
          atomicWriteFileSync(join(evidenceDir(root), FILES_DIR, id, name), bytes);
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

/**
 * List the file evidence that drifted or went missing. Without dryRun the stored hash of a drifted file is
 * replaced by the current one, and its copy is refreshed (or removed when the file is now over MAX_COPY_BYTES).
 */
export function reconcileEvidence(root: string, dryRun: boolean): EvidenceReconcileEntry[] {
  return withWikiLock(root, () => {
    const entries: EvidenceReconcileEntry[] = [];
    for (const descriptor of listEvidence(root)) {
      const { state } = evidenceState(root, descriptor);
      if ((state !== 'drift' && state !== 'missing') || descriptor.path === undefined) continue;
      if (dryRun || state === 'missing') {
        entries.push({ id: descriptor.id, path: descriptor.path, state, updated: false });
        continue;
      }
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
        if (bytes && bytes.length <= MAX_COPY_BYTES) {
          mkdirSync(dirname(copyPath), { recursive: true });
          atomicWriteFileSync(copyPath, bytes);
        } else {
          rmSync(copyPath, { force: true });
          delete next.copied;
        }
      }
      writeDescriptorUnsafe(root, next);
      entries.push({ id: descriptor.id, path: descriptor.path, state, updated: true });
    }
    return entries;
  });
}

// File sources of a wiki page. A page keeps them in its sources as `file:<path>#sha256:<hex>`; the hash is taken
// from the file with CRLF read as LF, so a line-ending change alone is not a change. No copy of the file is made.

const FILE_SOURCE = 'file:';
const SOURCE_HASH = '#sha256:';
const CR = 0x0d;
const LF = 0x0a;

interface FileSource {
  path: string;
  /** The hash stored with the source; absent for a `file:<path>` source that was never hashed */
  sha256?: string;
}

function parseFileSource(source: string): FileSource | null {
  if (!source.startsWith(FILE_SOURCE)) return null;
  const mark = source.lastIndexOf(SOURCE_HASH);
  const hash = mark === -1 ? '' : source.slice(mark + SOURCE_HASH.length);
  return /^[0-9a-f]{64}$/.test(hash)
    ? { path: source.slice(FILE_SOURCE.length, mark), sha256: hash }
    : { path: source.slice(FILE_SOURCE.length) };
}

/** sha256 of a file with CRLF read as LF, streamed in chunks. A CR at the end of a chunk waits for the next byte. */
function hashFileTextSync(abs: string): string {
  const hash = createHash('sha256');
  const fd = openSync(abs, 'r');
  try {
    const input = Buffer.alloc(64 * 1024);
    const output = Buffer.alloc(input.length + 1);
    let heldCr = false;
    for (let n = readSync(fd, input, 0, input.length, null); n > 0; n = readSync(fd, input, 0, input.length, null)) {
      let len = 0;
      if (heldCr) {
        heldCr = false;
        if (input[0] !== LF) output[len++] = CR;
      }
      for (let i = 0; i < n; i++) {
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
      hash.update(output.subarray(0, len));
    }
    if (heldCr) hash.update(Buffer.from([CR]));
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * The sources as a page stores them: each file source gets the current hash of its file. A file that cannot be read
 * (missing, outside the project) is stored without a hash, so nothing is checked for it later.
 */
export function recordFileSources(root: string, sources: readonly string[]): string[] {
  return sources.map(source => {
    const file = parseFileSource(source);
    if (!file) return source;
    try {
      return `${FILE_SOURCE}${file.path}${SOURCE_HASH}${hashFileTextSync(projectFile(root, file.path))}`;
    } catch {
      return `${FILE_SOURCE}${file.path}`;
    }
  });
}

/** The path of a file source that has a stored hash, or undefined for any other source. */
export function hashedFilePath(source: string): string | undefined {
  const file = parseFileSource(source);
  return file?.sha256 === undefined ? undefined : file.path;
}

/**
 * One line per file source of a page whose file changed or is gone. A source without a stored hash gives no line,
 * so older pages read as they did before.
 */
export function staleSourceLines(root: string, sources: readonly string[]): string[] {
  const lines: string[] = [];
  for (const source of sources) {
    const file = parseFileSource(source);
    if (file?.sha256 === undefined) continue;
    const state = compareFile(root, file.path, file.sha256, hashFileTextSync);
    if (state === 'drift') lines.push(`${file.path} changed since this note was written; check the note against it`);
    if (state === 'missing') lines.push(`${file.path} is missing (moved, deleted or outside the project); check the note against it`);
  }
  return lines;
}
