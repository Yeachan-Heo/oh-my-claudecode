/**
 * Session media memory (OMC_MEDIA_MEMORY=1). It stores what the harness learned about a media file: its type, the full
 * SHA-256, its size, and the text of policies that ran on it (OCR, probe, transcript). Entries come only from two harness
 * events: FileRecognized (a Read of a media file, or `omc media-memory add`) and the successful end of a policy. The agent
 * never writes here, and its own answers are never stored.
 *
 * Layout: <omc root>/state/media-memory/<session>/entries.json, with staging/<invocation>/ while a policy runs. A logical
 * file (fileId) has one content version (fileVersionId) per distinct SHA-256; two files with the same bytes stay separate.
 *
 * Design source: qwen-code (Apache-2.0), docs/design/2026-07-29-omni-multimodal-memory.md. Only the two write triggers,
 * the file/version split and the staging of policy outputs are taken from it.
 */

import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { atomicWriteFileSync, ensureDirSync } from './atomic-write.mjs';
import { withStateFileLockAtPathSync } from './state-lock.mjs';

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const INVOCATION_ID = /^[A-Za-z0-9_-]{1,80}$/;
const ENTRIES_FILE = 'entries.json';
const HEAD_BYTES = 65536;
const HASH_CHUNK_BYTES = 1 << 20;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const NO_SIZE = { width: null, height: null };

const sha256Text = (text) => createHash('sha256').update(text).digest('hex');

/** The store directory of one session under the omc root. The session id is a path part, so it is checked. */
export function mediaStoreDir(omcRoot, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    throw new Error('media memory needs a session id of letters, digits, dot, dash or underscore');
  }
  return join(omcRoot, 'state', 'media-memory', sessionId);
}

/** All entries of a session, in the order they were published. A missing store is empty. */
export function readMediaEntries(dir) {
  const path = join(dir, ENTRIES_FILE);
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('media memory entries file does not hold a list');
  return parsed;
}

const nextSeq = (entries) => entries.reduce((highest, entry) => Math.max(highest, entry.seq), 0) + 1;

// Runs one read-modify-write of the entries under a lock. `change` returns the value to hand back and whether it changed
// the list; the file is rewritten atomically only when it did.
function updateEntries(dir, change) {
  ensureDirSync(dir);
  const locked = withStateFileLockAtPathSync(join(dir, 'entries.lock'), () => {
    const entries = readMediaEntries(dir);
    const { value, changed } = change(entries);
    if (changed) atomicWriteFileSync(join(dir, ENTRIES_FILE), `${JSON.stringify(entries, null, 2)}\n`);
    return value;
  });
  if (!locked.acquired) throw new Error('media memory is busy; try again');
  return locked.value;
}

const fileIdOf = (canonicalPath) => `f_${sha256Text(canonicalPath).slice(0, 24)}`;
const fileVersionIdOf = (fileId, sha256) => `${fileId}:${sha256}`;
const entryIdOf = (fileVersionId, kind) => `me_${sha256Text(`${fileVersionId}\n${kind}`).slice(0, 24)}`;

function sha256File(path) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const chunk = Buffer.alloc(HASH_CHUNK_BYTES);
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function readHead(path) {
  const fd = openSync(path, 'r');
  try {
    const head = Buffer.alloc(HEAD_BYTES);
    const read = readSync(fd, head, 0, HEAD_BYTES, 0);
    return head.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

function pngSize(b) {
  if (b.length < 24 || b.toString('latin1', 12, 16) !== 'IHDR') return NO_SIZE;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function gifSize(b) {
  if (b.length < 10) return NO_SIZE;
  return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
}

// Walks the JPEG segments up to the first start-of-frame marker (C0-CF, without C4, C8 and CC).
function jpegSize(b) {
  let i = 2;
  while (i + 3 < b.length) {
    if (b[i] !== 0xff) return NO_SIZE;
    const marker = b[i + 1];
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (i + 9 > b.length) return NO_SIZE;
      return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  return NO_SIZE;
}

function webpSize(b) {
  const chunk = b.toString('latin1', 12, 16);
  if (chunk === 'VP8 ' && b.length >= 30) {
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L' && b.length >= 25) {
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X' && b.length >= 30) {
    return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  }
  return NO_SIZE;
}

function detectImage(b) {
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG_SIGNATURE)) return { mime: 'image/png', ...pngSize(b) };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: 'image/jpeg', ...jpegSize(b) };
  const head6 = b.toString('latin1', 0, 6);
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return { mime: 'image/gif', ...gifSize(b) };
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    return { mime: 'image/webp', ...webpSize(b) };
  }
  return null;
}

function detectAudioVideo(b) {
  const head4 = b.toString('latin1', 0, 4);
  if (b.toString('latin1', 0, 3) === 'ID3') return { kind: 'audio', mime: 'audio/mpeg' };
  if (head4 === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE') return { kind: 'audio', mime: 'audio/wav' };
  if (head4 === 'OggS') return { kind: 'audio', mime: 'audio/ogg' };
  if (head4 === 'fLaC') return { kind: 'audio', mime: 'audio/flac' };
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp') {
    return b.toString('latin1', 8, 12).startsWith('M4A')
      ? { kind: 'audio', mime: 'audio/mp4' }
      : { kind: 'video', mime: 'video/mp4' };
  }
  // EBML magic: WebM or Matroska.
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return { kind: 'video', mime: 'video/webm' };
  }
  return null;
}

/**
 * The media type of a file from its first bytes, with its size when the header gives one, its full SHA-256 and its
 * name. Null for a file that is not media, a missing file, or a directory.
 */
export function recognizeMediaFile(filePath) {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const head = readHead(filePath);
  const image = detectImage(head);
  const media = image ? { kind: 'image', ...image } : detectAudioVideo(head);
  if (!media) return null;
  const { width = null, height = null } = media;
  return {
    kind: media.kind,
    mime: media.mime,
    width,
    height,
    name: basename(filePath),
    canonicalPath: realpathSync(filePath),
    sha256: sha256File(filePath),
    bytes: stat.size,
  };
}

const describeMetadata = (rec) => {
  const size = rec.width && rec.height ? `${rec.width}x${rec.height}` : 'size unknown';
  return `${rec.name} ${rec.mime}, ${size}, ${rec.bytes} bytes`;
};

/**
 * FileRecognized: one metadata entry per file version. Repeating the same bytes adds nothing; new bytes at the same
 * path add a new version of the same file.
 */
export function recordFileRecognized(dir, rec) {
  const fileId = fileIdOf(rec.canonicalPath);
  const fileVersionId = fileVersionIdOf(fileId, rec.sha256);
  const entryId = entryIdOf(fileVersionId, 'metadata');
  return updateEntries(dir, (entries) => {
    const existing = entries.find((entry) => entry.entryId === entryId);
    if (existing) return { value: { entry: existing, created: false }, changed: false };
    const entry = {
      entryId,
      seq: nextSeq(entries),
      fileId,
      fileVersionId,
      sha256: rec.sha256,
      kind: 'metadata',
      text: describeMetadata(rec),
      coverage: 'complete',
      producer: 'recognizer',
      name: rec.name,
      metadata: { mediaKind: rec.kind, mime: rec.mime, width: rec.width, height: rec.height, bytes: rec.bytes },
    };
    entries.push(entry);
    return { value: { entry, created: true }, changed: true };
  });
}

/**
 * Runs the outputs of one policy. Each output is written to staging/<invocation>/ first. Only when every output succeeded
 * are they published, in one atomic write. A failing output publishes nothing. The staging directory is always removed.
 * `file` is { path, fileId, fileVersionId, sha256, name }; an output is { kind, producer, produce(file) }, where produce
 * returns { text, coverage } with coverage `complete` or `unavailable`.
 */
export async function runPolicy({ dir, invocationId, file, outputs }) {
  if (!INVOCATION_ID.test(invocationId)) throw new Error('invalid policy invocation id');
  const staging = join(dir, 'staging', invocationId);
  mkdirSync(staging, { recursive: true });
  try {
    const staged = [];
    for (const [index, output] of outputs.entries()) {
      const produced = await output.produce(file);
      if (produced.coverage !== 'complete' && produced.coverage !== 'unavailable') {
        throw new Error(`policy output ${output.kind} returned coverage ${String(produced.coverage)}`);
      }
      const entry = {
        entryId: entryIdOf(file.fileVersionId, output.kind),
        fileId: file.fileId,
        fileVersionId: file.fileVersionId,
        sha256: file.sha256,
        kind: output.kind,
        text: String(produced.text ?? ''),
        coverage: produced.coverage,
        producer: output.producer,
        name: file.name,
      };
      atomicWriteFileSync(join(staging, `${index}.json`), JSON.stringify(entry));
      staged.push(JSON.parse(readFileSync(join(staging, `${index}.json`), 'utf8')));
    }
    updateEntries(dir, (entries) => {
      let changed = false;
      for (const entry of staged) {
        if (entries.some((existing) => existing.entryId === entry.entryId)) continue;
        entries.push({ ...entry, seq: nextSeq(entries) });
        changed = true;
      }
      return { value: undefined, changed };
    });
    return { ok: true, published: staged.length };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
