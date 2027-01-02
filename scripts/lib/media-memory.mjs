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

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicWriteFileSync, ensureDirSync } from './atomic-write.mjs';
import { offRecordMarkedSync } from './off-record-gate.mjs';
import { stripPrivate } from './private-tags.mjs';
import { packageRootOf, providerLib } from './provider-lib.mjs';
import { loadSecretLiterals, maskStoredSecretsIn } from './secret-literals.mjs';
import { withStateFileLockAtPathSync } from './state-lock.mjs';

// The credential patterns of scripts/provider/lib/redact.cjs (mask) plus the generic long-token pattern, so a commit SHA or a
// long identifier in a stored text is masked as before. Private blocks are removed first. Loaded on first use, as observation-store.mjs does.
let maskCredentials = null;
function sanitizeText(text) {
  if (maskCredentials === null) {
    const redactor = providerLib('redact.cjs');
    if (typeof redactor?.mask !== 'function') throw new Error('redaction library unavailable: scripts/provider/lib/redact.cjs has no mask');
    maskCredentials = redactor.mask;
  }
  return maskCredentials(stripPrivate(String(text ?? '')));
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const INVOCATION_ID = /^[A-Za-z0-9_-]{1,80}$/;
const ENTRIES_FILE = 'entries.json';
const HEAD_BYTES = 65536;
const HASH_CHUNK_BYTES = 1 << 20;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const NO_SIZE = { width: null, height: null };
const TOOL_TIMEOUT_MS = 20_000;
const UNAVAILABLE = Symbol('unavailable');

const sha256Text = (text) => createHash('sha256').update(text).digest('hex');

const mediaRootOf = (omcRoot) => join(omcRoot, 'state', 'media-memory');

/** The store directory of one session under the omc root. The session id is a path part, so it is checked. */
export function mediaStoreDir(omcRoot, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    throw new Error('media memory needs a session id of letters, digits, dot, dash or underscore');
  }
  return join(mediaRootOf(omcRoot), sessionId);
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
    if (existing) {
      // The version is read again, so it is the current one again: its metadata entry takes the next sequence number.
      existing.seq = nextSeq(entries);
      return { value: { entry: existing, created: false }, changed: true };
    }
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
export async function runPolicy({ dir, invocationId, file, outputs, mask = sanitizeText }) {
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
        text: mask(String(produced.text ?? '')),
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
        const index = entries.findIndex((existing) => existing.entryId === entry.entryId);
        // A recorded output stays, except an unavailable one: a tool installed later replaces it, with the next sequence number.
        if (index !== -1) {
          if (entries[index].coverage !== 'unavailable' || entry.coverage !== 'complete') continue;
          entries.splice(index, 1);
        }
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

// Runs one external command with an argv (no shell). A command that is not installed gives UNAVAILABLE; a failure or a
// time limit throws, which fails the policy.
function runTool(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 8 << 20, encoding: 'utf8', windowsHide: true }, (error, stdout) => {
      if (!error) return resolve(stdout);
      if (error.code === 'ENOENT') return resolve(UNAVAILABLE);
      reject(new Error(`${command} ${error.killed ? 'passed the time limit' : 'failed'}`));
    });
  });
}

// The time limit of one tool run: its own, or what is left of the hook's budget when that is less (undefined when neither).
function toolLimitMs(timeoutMs, deadline) {
  if (deadline === undefined) return timeoutMs;
  return Math.min(timeoutMs ?? Infinity, deadline - SIDE_RESERVE_MS - Date.now());
}

/** OCR of an image with tesseract (text on stdout). */
export function ocrOutput({ timeoutMs = TOOL_TIMEOUT_MS, deadline } = {}) {
  return {
    kind: 'ocr',
    producer: 'tesseract',
    async produce(file) {
      const limit = toolLimitMs(timeoutMs, deadline);
      if (limit <= 0) return { text: '', coverage: 'unavailable' };
      const out = await runTool('tesseract', [file.path, 'stdout'], limit);
      return out === UNAVAILABLE ? { text: '', coverage: 'unavailable' } : { text: out.trim(), coverage: 'complete' };
    },
  };
}

function summarizeProbe(json) {
  const parts = [];
  if (json.format?.duration) parts.push(`duration ${Number(json.format.duration).toFixed(2)} s`);
  for (const stream of json.streams ?? []) {
    if (stream.codec_type === 'video') parts.push(`video ${stream.codec_name ?? '?'} ${stream.width ?? '?'}x${stream.height ?? '?'}`);
    else if (stream.codec_type === 'audio') parts.push(`audio ${stream.codec_name ?? '?'}`);
  }
  return parts.join('; ');
}

/** Duration and streams of an audio or video file with ffprobe. */
export function probeOutput({ timeoutMs = TOOL_TIMEOUT_MS, deadline } = {}) {
  return {
    kind: 'probe',
    producer: 'ffprobe',
    async produce(file) {
      const limit = toolLimitMs(timeoutMs, deadline);
      if (limit <= 0) return { text: '', coverage: 'unavailable' };
      const args = ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file.path];
      const out = await runTool('ffprobe', args, limit);
      return out === UNAVAILABLE ? { text: '', coverage: 'unavailable' } : { text: summarizeProbe(JSON.parse(out)), coverage: 'complete' };
    },
  };
}

// The transcript of an audio file, cached by its SHA-256 under the media cache so the same bytes are recognised once.
export function transcriptOutput({ transcribe, cacheDir, timeoutMs, deadline }) {
  return {
    kind: 'transcript',
    producer: 'stt',
    async produce(file) {
      if (!transcribe) return { text: '', coverage: 'unavailable' };
      const cachePath = cacheDir ? join(cacheDir, `${file.sha256}.transcript.json`) : null;
      if (cachePath && existsSync(cachePath)) {
        return { text: String(JSON.parse(readFileSync(cachePath, 'utf8')).text ?? ''), coverage: 'complete' };
      }
      const limit = toolLimitMs(timeoutMs, deadline);
      if (limit <= 0) return { text: '', coverage: 'unavailable' };
      let result;
      try {
        result = await transcribe(file.path, { timeoutMs: limit });
      } catch (error) {
        // Cut off by the hook's budget: the answer goes out without a transcript, and the next Read tries again.
        if (deadline !== undefined && Date.now() >= deadline - SIDE_RESERVE_MS) return { text: '', coverage: 'unavailable' };
        // disableExternalLLM keeps the recording here (src/voice/stt.ts): no transcript, and the other outputs are still published.
        if (error?.code === 'EXTERNAL_LLM_DISABLED') return { text: '', coverage: 'unavailable' };
        throw error;
      }
      const { text } = result;
      if (cachePath) {
        ensureDirSync(cacheDir);
        atomicWriteFileSync(cachePath, JSON.stringify({ text }));
      }
      return { text, coverage: 'complete' };
    },
  };
}

function policyOutputsFor(kind, { omcRoot, deps, deadline }) {
  if (kind === 'image') return [ocrOutput({ deadline })];
  if (kind === 'audio') {
    return [
      probeOutput({ deadline }),
      transcriptOutput({ transcribe: deps.transcribe ?? null, cacheDir: join(omcRoot, 'state', 'media-cache'), deadline }),
    ];
  }
  return [probeOutput({ deadline })];
}

/**
 * The side selection after a new file version (OMC_MEDIA_RECALL=side): the selector picks, from the entries of other files
 * of this session, those that concern the file just read. Only stored entries can come back: the selector rejects the whole
 * answer when it names any other identifier. Without a selector the answer says so.
 */
export async function selectRelated({ dir, file, select, timeoutMs = SELECTOR_TIMEOUT_MS }) {
  if (!select) return { ok: false, reason: 'selector-unavailable' };
  if (timeoutMs < SELECTOR_MIN_MS) return { ok: false, reason: 'no-time-left' };
  const pool = readMediaEntries(dir)
    .filter((entry) => entry.fileId !== file.fileId && entry.coverage === 'complete' && entry.text !== '')
    .map((entry) => ({ id: entry.entryId, title: `${entry.name} ${entry.kind}`, text: entry.text, sha256: entry.sha256 }));
  return select(`Which of the notes below describe the same content as the file ${file.name}?`, pool, { timeoutMs });
}

// The mask of every text one recording stores, or null when nothing of the file may be stored or sent: the session is
// off-record, the secret store cannot be read, or the call is withheld.
function storedTextMask(sessionId, filePath) {
  if (offRecordMarkedSync(sessionId)) return null;
  const secrets = loadSecretLiterals({ file_path: filePath });
  if (secrets.notice !== '' || secrets.withheld) return null;
  return (text) => sanitizeText(maskStoredSecretsIn(text, secrets.literals));
}

/**
 * One media file end to end: FileRecognized, then the policies of its kind. A policy whose output is already recorded with
 * text is not run again for the same bytes. `deps.transcribe` is the speech function for audio, `deps.select` the selector
 * of the side read; each one is null when it is not available. The side read runs only for a new file version.
 */
export async function addMediaFile({ omcRoot, sessionId, filePath, loadDeps = async () => ({}), side = false, deadline }) {
  const rec = recognizeMediaFile(filePath);
  if (!rec) return { recognized: false };
  const mask = storedTextMask(sessionId, filePath);
  if (!mask) return { recognized: false, refused: true };
  rec.name = mask(rec.name);
  const dir = mediaStoreDir(omcRoot, sessionId);
  const { entry, created } = recordFileRecognized(dir, rec);
  const file = { path: rec.canonicalPath, fileId: entry.fileId, fileVersionId: entry.fileVersionId, sha256: rec.sha256, name: rec.name };
  // Speech and the selector are loaded only when this file needs them: audio, or the side read of a new version.
  const loaded = side || rec.kind === 'audio' ? await loadDeps() : {};
  // Speech is masked before transcriptOutput writes it to the cache.
  const { transcribe } = loaded;
  const deps = transcribe
    ? { ...loaded, transcribe: async (path, options) => ({ text: mask((await transcribe(path, options)).text) }) }
    : loaded;
  const done = new Set(readMediaEntries(dir)
    .filter((e) => e.fileVersionId === file.fileVersionId && e.coverage === 'complete')
    .map((e) => e.kind));
  const outputs = policyOutputsFor(rec.kind, { omcRoot, deps, deadline }).filter((output) => !done.has(output.kind));
  const policy = outputs.length > 0
    ? await runPolicy({ dir, invocationId: randomUUID(), file, outputs, mask })
    : { ok: true, published: 0 };
  let related = null;
  if (side && created) {
    // The side read gets what is left of the hook's budget, less a reserve for its answer; the selector's own limit caps it.
    const timeoutMs = deadline === undefined ? SELECTOR_TIMEOUT_MS : Math.min(SELECTOR_TIMEOUT_MS, deadline - Date.now() - SIDE_RESERVE_MS);
    const picked = await selectRelated({ dir, file, select: deps.select ?? null, timeoutMs });
    related = picked.ok ? { ok: true, handles: handlesOf(readMediaEntries(dir), picked.ids) } : picked;
  }
  return { recognized: true, rec, created, entry, policy, related };
}

// The media handles of the files that hold the picked entries, so the model can recall them.
function handlesOf(entries, ids) {
  const handles = ids
    .map((id) => entries.find((entry) => entry.entryId === id))
    .filter(Boolean)
    .map((entry) => `media:${entry.sha256.slice(0, 8)}`);
  return [...new Set(handles)];
}

const SELECTOR_MODEL = 'haiku';
const SELECTOR_TIMEOUT_MS = 30_000;
const SELECTOR_MIN_MS = 1_000;
const SIDE_RESERVE_MS = 2_000;
const SELECTOR_ROLE = 'You select stored notes that answer a question. Reply only with the JSON object that the schema asks for.';
const SELECTOR_SCHEMA = {
  type: 'object',
  properties: { ids: { type: 'array', items: { type: 'string' } } },
  required: ['ids'],
};

// The text of the model's answer, or null: read the same way as the recall worker (scripts/lib/memory-recall-worker.mjs).
function answerText(result) {
  if (!result || result.error || result.timedOut || result.code !== 0) return null;
  const last = String(result.stdout || '').trim().split('\n').pop() ?? '';
  let parsed;
  try {
    parsed = JSON.parse(last);
  } catch {
    return null;
  }
  if (!parsed || parsed.is_error) return null;
  if (parsed.structured_output && typeof parsed.structured_output === 'object') return JSON.stringify(parsed.structured_output);
  return typeof parsed.result === 'string' && parsed.result.trim() !== '' ? parsed.result : null;
}

async function runSelectorModel(prompt, timeoutMs = SELECTOR_TIMEOUT_MS) {
  const { runClaudeChild } = providerLib('claude-child.cjs');
  const result = await runClaudeChild({
    env: process.env,
    role: SELECTOR_ROLE,
    model: SELECTOR_MODEL,
    prompt,
    timeoutMs,
    maxTurns: 1,
    jsonSchema: SELECTOR_SCHEMA,
  });
  return answerText(result);
}

/**
 * The speech function and the selector of the built product (dist/). Speech is available only when the speech recognizer is
 * configured (OMC_VOICE_STT_CMD or OMC_VOICE_STT_URL); each one is null when it cannot be loaded.
 */
export async function loadMediaDeps(env = process.env, moduleDir = dirname(fileURLToPath(import.meta.url)), projectDirs = undefined) {
  // Literal dist paths, checked by scripts/plugin-shipping-surface.mjs.
  let packageRoot;
  try {
    packageRoot = packageRootOf(moduleDir);
  } catch {
    return { transcribe: null, select: null };
  }
  let transcribe = null;
  let select = null;
  if (env.OMC_VOICE_STT_CMD?.trim() || env.OMC_VOICE_STT_URL?.trim()) {
    try {
      const stt = await import(pathToFileURL(join(packageRoot, 'dist', 'voice', 'stt.js')).href);
      transcribe = (audioPath, options) => stt.transcribe(audioPath, { ...options, env, projectDirs });
    } catch {
      transcribe = null;
    }
  }
  try {
    const selector = await import(pathToFileURL(join(packageRoot, 'dist', 'hooks', 'memory-recall', 'selector.js')).href);
    select = (question, pool, { timeoutMs }) => selector.selectWithModel(question, pool, (prompt) => runSelectorModel(prompt, timeoutMs));
  } catch {
    select = null;
  }
  return { transcribe, select };
}

const HANDLE = /^media:([0-9a-f]{8})$/;

/**
 * The recall of one handle (media:<8 hex>) that this session issued: the file it names, its current version, or every
 * version with includeHistory. Copies of one content are all answered; a handle that matches files of different content is refused.
 */
export function recallMedia({ dir, handle, includeHistory = false }) {
  const match = HANDLE.exec(handle);
  if (!match) return { ok: false, error: 'handle must be media:<8 lowercase hex characters>' };
  const entries = readMediaEntries(dir);
  const named = entries.filter((entry) => entry.kind === 'metadata' && entry.sha256.startsWith(match[1]));
  const fileIds = [...new Set(named.map((entry) => entry.fileId))];
  if (fileIds.length === 0) return { ok: false, error: 'no media with this handle in this session' };

  // The current version of a file is the one its latest metadata entry names: a version read again is recognised again.
  const files = fileIds.map((fileId) => {
    const fileEntries = entries.filter((entry) => entry.fileId === fileId).sort((a, b) => a.seq - b.seq);
    const latest = fileEntries.filter((entry) => entry.kind === 'metadata').at(-1);
    return { fileEntries, current: latest.fileVersionId, currentSha: latest.sha256 };
  });
  // A file whose current version still has the handle's hash answers it; a file changed since is left out. Copies of one
  // content share the handle and are all answered, each under its name. Two different full hashes are refused.
  const matching = files.filter((file) => file.currentSha.startsWith(match[1]));
  const answered = matching.length > 0 ? matching : files;
  if (new Set(answered.map((file) => file.currentSha)).size > 1) {
    return { ok: false, error: 'handle matches more than one file in this session' };
  }
  const lines = [];
  for (const { fileEntries, current } of answered) {
    const selected = includeHistory ? fileEntries : fileEntries.filter((entry) => entry.fileVersionId === current);
    for (const versionId of [...new Set(selected.map((entry) => entry.fileVersionId))]) {
      // The metadata line leads each version, whatever order its policy outputs were published in.
      const version = selected
        .filter((entry) => entry.fileVersionId === versionId)
        .sort((a, b) => Number(a.kind !== 'metadata') - Number(b.kind !== 'metadata') || a.seq - b.seq);
      lines.push(`## ${version[0].name} media:${version[0].sha256.slice(0, 8)} ${versionId === current ? 'current' : 'earlier'}`);
      for (const entry of version) lines.push(`${entry.kind} [${entry.coverage}] ${entry.text}`);
    }
  }
  return { ok: true, text: lines.join('\n') };
}

/**
 * The store a recall of one handle goes to: the session the caller names; else the caller's own session when it holds the
 * handle; else the one other session of the project that holds it. Several holders are refused.
 */
export function locateMediaSession({ omcRoot, handle, session, ownSession }) {
  if (session !== undefined) return { dir: mediaStoreDir(omcRoot, session) };
  const prefix = handle.slice('media:'.length);
  const holds = (name) => readMediaEntries(mediaStoreDir(omcRoot, name))
    .some((entry) => entry.kind === 'metadata' && entry.sha256.startsWith(prefix));
  if (ownSession !== undefined && SESSION_ID.test(ownSession) && holds(ownSession)) {
    return { dir: mediaStoreDir(omcRoot, ownSession) };
  }
  let folders = [];
  try {
    folders = readdirSync(mediaRootOf(omcRoot), { withFileTypes: true });
  } catch {
    folders = [];
  }
  const holders = folders
    .filter((item) => item.isDirectory() && SESSION_ID.test(item.name) && item.name !== ownSession)
    .map((item) => item.name)
    .sort()
    .filter((name) => holds(name));
  if (holders.length === 0) return { error: 'no media with this handle in any session of this project' };
  if (holders.length > 1) {
    return { error: `${handle} is held by ${holders.length} sessions (${holders.join(', ')}). Pass session to choose one.` };
  }
  return { dir: mediaStoreDir(omcRoot, holders[0]) };
}
