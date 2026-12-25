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
        if (descriptor.privacyTier !== 'private' && !SECRET_FILE_NAME.test(name)) {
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

/** Compare a descriptor with the file it names as it is now. */
export function evidenceState(root: string, descriptor: EvidenceDescriptor): EvidenceState {
  if (descriptor.kind !== 'file' || descriptor.path === undefined || descriptor.sha256 === undefined) {
    return { state: 'not-hashed' };
  }
  // A file that is gone, is no longer a regular file inside the project, or cannot be read counts as missing.
  let hash: string;
  try {
    hash = hashFileSync(projectFile(root, descriptor.path));
  } catch {
    return { state: 'missing' };
  }
  return { state: hash === descriptor.sha256 ? 'ok' : 'drift' };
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
