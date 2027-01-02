/* global process, Buffer */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import {
  addMediaFile,
  loadMediaDeps,
  mediaStoreDir,
  readMediaEntries,
  recallMedia,
  recognizeMediaFile,
  recordFileRecognized,
  runPolicy,
  selectRelated,
} from '../../scripts/lib/media-memory.mjs';
import { offRecordMarkerPath } from '../../scripts/lib/off-record-gate.mjs';
import { selectWithModel } from '../hooks/memory-recall/selector.ts';
import { buildAllTools } from '../mcp/tool-registry.js';
import { registerMediaMemoryCommand } from '../cli/commands/media-memory.ts';
import { getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = join(REPO_ROOT, 'scripts', 'project-memory-posttool.mjs');
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const SESSION = 'sess-media-1';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sha8 = (bytes) => sha256(bytes).slice(0, 8);

// Sets environment values (undefined removes a value) and returns the function that puts the old values back.
function withEnv(values) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  const put = (table) => {
    for (const [key, value] of Object.entries(table)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  put(values);
  return () => put(saved);
}

let base;
let stateBase;
let work;
let savedStateDir;
let savedPath;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'media-memory-'));
  stateBase = join(base, 'state-root');
  work = join(base, 'work');
  mkdirSync(work, { recursive: true });
  savedStateDir = process.env.OMC_STATE_DIR;
  savedPath = process.env.PATH;
  process.env.OMC_STATE_DIR = stateBase;
});

afterEach(() => {
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  process.env.PATH = savedPath;
  rmSync(base, { recursive: true, force: true });
});

// A directory holding executables only, used as PATH: tesseract and ffprobe are found only when the test puts them here.
function binDir(scripts = {}) {
  const dir = join(base, `bin-${Object.keys(scripts).join('-') || 'empty'}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(scripts)) {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  }
  return dir;
}

// Absolute path of git as the test process finds it. A PATH holding only a wrapper around it lets the hook and the CLI ask
// git for the project identity, as they do in a session, without any other tool on PATH.
const GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

function gitBinDir() {
  return binDir({ git: `exec "${GIT}" "$@"` });
}

function withPath(dir, run) {
  process.env.PATH = dir;
  return Promise.resolve().then(run).finally(() => {
    process.env.PATH = savedPath;
  });
}

function writeFile(name, bytes) {
  const path = join(work, name);
  writeFileSync(path, bytes);
  return path;
}

// The additional context the PostToolUse hook answered, or null when it answered none.
function contextOf(stdout) {
  return JSON.parse(stdout.trim()).hookSpecificOutput?.additionalContext ?? null;
}

function hookRun(payload, env = {}) {
  const result = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { PATH: binDir(), HOME: base, OMC_STATE_DIR: stateBase, ...env },
    timeout: 20000,
  });
  return result;
}

const readPayload = (filePath, extra = {}) => ({
  hook_event_name: 'PostToolUse',
  tool_name: 'Read',
  tool_input: { file_path: filePath },
  tool_response: { type: 'image' },
  session_id: SESSION,
  cwd: work,
  ...extra,
});

describe('recognizer', () => {
  it('reads the MIME type, the full SHA-256 and the size of a PNG', () => {
    const path = writeFile('one.png', PNG_1X1);
    const rec = recognizeMediaFile(path);
    expect(rec).toMatchObject({ kind: 'image', mime: 'image/png', width: 1, height: 1, sha256: sha256(PNG_1X1) });
  });

  it('reads JPEG, GIF and WebP sizes from their headers', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x02, 0x00, 0x03, 0x01]);
    const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([0x05, 0x00, 0x04, 0x00])]);
    const webp = Buffer.concat([
      Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8X'),
      Buffer.from([10, 0, 0, 0]), Buffer.from([0, 0, 0, 0]), Buffer.from([6, 0, 0]), Buffer.from([8, 0, 0]),
    ]);
    expect(recognizeMediaFile(writeFile('a.jpg', jpeg))).toMatchObject({ mime: 'image/jpeg', width: 3, height: 2 });
    expect(recognizeMediaFile(writeFile('a.gif', gif))).toMatchObject({ mime: 'image/gif', width: 5, height: 4 });
    expect(recognizeMediaFile(writeFile('a.webp', webp))).toMatchObject({ mime: 'image/webp', width: 7, height: 9 });
  });

  it('recognizes audio and video by their signatures and gives no size for them', () => {
    const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(16)]);
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(8)]);
    const m4a = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A '), Buffer.alloc(8)]);
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(8)]);
    expect(recognizeMediaFile(writeFile('a.mp3', mp3))).toMatchObject({ kind: 'audio', mime: 'audio/mpeg', width: null });
    expect(recognizeMediaFile(writeFile('v.mp4', mp4))).toMatchObject({ kind: 'video', mime: 'video/mp4' });
    expect(recognizeMediaFile(writeFile('a.m4a', m4a))).toMatchObject({ kind: 'audio', mime: 'audio/mp4' });
    expect(recognizeMediaFile(writeFile('a.wav', wav))).toMatchObject({ kind: 'audio', mime: 'audio/wav' });
  });

  it('returns null for a file that is not media and for a missing path', () => {
    expect(recognizeMediaFile(writeFile('notes.txt', 'plain text'))).toBeNull();
    expect(recognizeMediaFile(join(work, 'missing.png'))).toBeNull();
  });
});

describe('store', () => {
  it('records a file once and a changed file as a new version of the same file', () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    const path = writeFile('shot.png', PNG_1X1);
    const first = recordFileRecognized(dir, recognizeMediaFile(path));
    expect(first.created).toBe(true);
    expect(recordFileRecognized(dir, recognizeMediaFile(path)).created).toBe(false);
    expect(readMediaEntries(dir).filter((e) => e.kind === 'metadata')).toHaveLength(1);

    const changed = Buffer.concat([PNG_1X1, Buffer.from([0])]);
    writeFileSync(path, changed);
    const second = recordFileRecognized(dir, recognizeMediaFile(path));
    expect(second.created).toBe(true);
    expect(second.entry.fileId).toBe(first.entry.fileId);
    expect(second.entry.fileVersionId).not.toBe(first.entry.fileVersionId);
    expect(second.entry.sha256).toBe(sha256(changed));
  });

  it('keeps two files with the same bytes apart: their file ids differ and nothing merges', () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    const a = writeFile('a.png', PNG_1X1);
    const b = join(work, 'copy-of-a.png');
    copyFileSync(a, b);
    const first = recordFileRecognized(dir, recognizeMediaFile(a)).entry;
    const second = recordFileRecognized(dir, recognizeMediaFile(b)).entry;
    expect(first.sha256).toBe(second.sha256);
    expect(first.fileId).not.toBe(second.fileId);
    expect(readMediaEntries(dir)).toHaveLength(2);
  });

  it('publishes nothing when one output of a policy fails, and removes its staging directory', async () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    const file = recordFileRecognized(dir, recognizeMediaFile(writeFile('p.png', PNG_1X1))).entry;
    const result = await runPolicy({
      dir,
      invocationId: 'inv-fail',
      file: { path: join(work, 'p.png'), fileId: file.fileId, fileVersionId: file.fileVersionId, sha256: file.sha256, name: 'p.png' },
      outputs: [
        { kind: 'ocr', producer: 'first', produce: async () => ({ text: 'A', coverage: 'complete' }) },
        { kind: 'probe', producer: 'second', produce: async () => { throw new Error('second output broke'); } },
      ],
    });
    expect(result.ok).toBe(false);
    expect(readMediaEntries(dir).filter((e) => e.kind !== 'metadata')).toHaveLength(0);
    expect(existsSync(join(dir, 'staging', 'inv-fail'))).toBe(false);
  });

  it('publishes every output of a successful policy and removes its staging directory', async () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    const file = recordFileRecognized(dir, recognizeMediaFile(writeFile('ok.png', PNG_1X1))).entry;
    const result = await runPolicy({
      dir,
      invocationId: 'inv-ok',
      file: { path: join(work, 'ok.png'), fileId: file.fileId, fileVersionId: file.fileVersionId, sha256: file.sha256, name: 'ok.png' },
      outputs: [
        { kind: 'ocr', producer: 'first', produce: async () => ({ text: 'A', coverage: 'complete' }) },
        { kind: 'probe', producer: 'second', produce: async () => ({ text: 'B', coverage: 'complete' }) },
      ],
    });
    expect(result.ok).toBe(true);
    expect(readMediaEntries(dir).filter((e) => e.kind !== 'metadata').map((e) => e.kind).sort()).toEqual(['ocr', 'probe']);
    expect(existsSync(join(dir, 'staging', 'inv-ok'))).toBe(false);
  });

  it('reads OCR text from tesseract on PATH', async () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    const path = writeFile('invoice.png', PNG_1X1);
    const tools = binDir({ tesseract: 'echo "INVOICE 42"' });
    await withPath(tools, async () => {
      const added = await addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: path });
      expect(added.recognized).toBe(true);
    });
    const ocr = readMediaEntries(dir).find((e) => e.kind === 'ocr');
    expect(ocr).toMatchObject({ text: 'INVOICE 42', coverage: 'complete', producer: 'tesseract' });
  });

  it('without tesseract the OCR coverage is unavailable and the metadata entry stays', async () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    const path = writeFile('plain.png', PNG_1X1);
    await withPath(binDir(), async () => {
      await addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: path });
    });
    const entries = readMediaEntries(dir);
    expect(entries.find((e) => e.kind === 'ocr')).toMatchObject({ coverage: 'unavailable', text: '' });
    expect(entries.find((e) => e.kind === 'metadata')).toMatchObject({ coverage: 'complete', metadata: { mime: 'image/png', width: 1, height: 1 } });
  });
});

describe('recall', () => {
  it('returns the current version by default and both versions with includeHistory', () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    const path = writeFile('doc.png', PNG_1X1);
    recordFileRecognized(dir, recognizeMediaFile(path));
    const v1 = sha8(PNG_1X1);
    const bytes2 = Buffer.concat([PNG_1X1, Buffer.from([7])]);
    writeFileSync(path, bytes2);
    recordFileRecognized(dir, recognizeMediaFile(path));
    const v2 = sha8(bytes2);

    const current = recallMedia({ dir, handle: `media:${v2}`, includeHistory: false });
    expect(current.ok).toBe(true);
    expect(current.text).toContain(v2);
    expect(current.text).not.toContain(v1);

    const history = recallMedia({ dir, handle: `media:${v2}`, includeHistory: true });
    expect(history.ok).toBe(true);
    expect(history.text).toContain(v1);
    expect(history.text).toContain(v2);
  });

  it('refuses a handle issued in another session and a malformed handle', () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    recordFileRecognized(dir, recognizeMediaFile(writeFile('own.png', PNG_1X1)));
    const other = mediaStoreDir(stateBase, 'sess-other');
    expect(recallMedia({ dir: other, handle: `media:${sha8(PNG_1X1)}` }).ok).toBe(false);
    expect(recallMedia({ dir, handle: 'media:XYZ' }).ok).toBe(false);
    expect(recallMedia({ dir, handle: `media:${sha8(PNG_1X1)}` }).ok).toBe(true);
  });
});

describe('passive read (side)', () => {
  it('returns only entries that exist, and an unknown identifier rejects the whole answer', async () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    const older = recordFileRecognized(dir, recognizeMediaFile(writeFile('older.png', PNG_1X1))).entry;
    await runPolicy({
      dir,
      invocationId: 'inv-older',
      file: { path: join(work, 'older.png'), fileId: older.fileId, fileVersionId: older.fileVersionId, sha256: older.sha256, name: 'older.png' },
      outputs: [{ kind: 'ocr', producer: 'test', produce: async () => ({ text: 'INVOICE 42', coverage: 'complete' }) }],
    });
    const newer = recordFileRecognized(dir, recognizeMediaFile(writeFile('newer.png', Buffer.concat([PNG_1X1, Buffer.from([9])])))).entry;
    const file = { path: join(work, 'newer.png'), fileId: newer.fileId, fileVersionId: newer.fileVersionId, sha256: newer.sha256, name: 'newer.png' };
    const ocrEntry = readMediaEntries(dir).find((e) => e.kind === 'ocr');

    const picks = await selectRelated({
      dir,
      file,
      select: (question, pool) => selectWithModel(question, pool, async () => JSON.stringify({ ids: [ocrEntry.entryId] })),
    });
    expect(picks).toEqual({ ok: true, ids: [ocrEntry.entryId] });
    expect(readMediaEntries(dir).map((e) => e.entryId)).toContain(picks.ids[0]);

    const rejected = await selectRelated({
      dir,
      file,
      select: (question, pool) => selectWithModel(question, pool, async () => JSON.stringify({ ids: ['me_not_stored'] })),
    });
    expect(rejected).toEqual({ ok: false, reason: 'unknown-id' });
  });

  it('reports that no selector is available instead of answering', async () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    const picks = await selectRelated({ dir, file: { fileId: 'f_x', name: 'x.png' }, select: null });
    expect(picks).toEqual({ ok: false, reason: 'selector-unavailable' });
  });
});

describe('current version and copies', () => {
  it('takes the current version from the last recognition, also when an earlier version comes back', () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    const path = writeFile('back.png', PNG_1X1);
    const v2 = Buffer.concat([PNG_1X1, Buffer.from([7])]);
    recordFileRecognized(dir, recognizeMediaFile(path));
    writeFileSync(path, v2);
    recordFileRecognized(dir, recognizeMediaFile(path));
    writeFileSync(path, PNG_1X1);
    recordFileRecognized(dir, recognizeMediaFile(path));
    const answer = recallMedia({ dir, handle: `media:${sha8(PNG_1X1)}` });
    expect(answer.ok).toBe(true);
    expect(answer.text).toContain(`media:${sha8(PNG_1X1)} current`);
    expect(answer.text).not.toContain(sha8(v2));
  });

  it('answers two copies of one content together, each under its name', () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    recordFileRecognized(dir, recognizeMediaFile(writeFile('shot.png', PNG_1X1)));
    recordFileRecognized(dir, recognizeMediaFile(writeFile('copy.png', PNG_1X1)));
    const answer = recallMedia({ dir, handle: `media:${sha8(PNG_1X1)}` });
    expect(answer.ok).toBe(true);
    expect(answer.text).toContain('## shot.png');
    expect(answer.text).toContain('## copy.png');
  });
});

describe('audio and the side read', () => {
  const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(16)]);

  it('bounds speech by the time left before the hook deadline', async () => {
    const speech = vi.fn(async () => ({ text: 'HELLO' }));
    const loadDeps = async () => ({ transcribe: speech, select: null });
    await withPath(binDir(), () => addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: writeFile('timed.mp3', MP3), loadDeps, deadline: Date.now() + 10_000 }));
    const { timeoutMs } = speech.mock.calls[0][1];
    expect(timeoutMs).toBeGreaterThan(0);
    expect(timeoutMs).toBeLessThanOrEqual(8_000);
  });

  it('records the transcript unavailable and runs no speech once the hook deadline has passed', async () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    const speech = vi.fn(async () => ({ text: 'HELLO' }));
    const loadDeps = async () => ({ transcribe: speech, select: null });
    const late = await withPath(binDir(), () => addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: writeFile('late-talk.mp3', MP3), loadDeps, deadline: Date.now() - 1 }));
    expect(late.recognized).toBe(true);
    expect(late.policy.ok).toBe(true);
    expect(speech).not.toHaveBeenCalled();
    expect(readMediaEntries(dir).find((e) => e.kind === 'transcript')).toMatchObject({ coverage: 'unavailable' });
  });

  it('records the transcript unavailable and keeps the probe when disableExternalLLM refuses the recording', async () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    const speech = async () => { throw Object.assign(new Error('disableExternalLLM is set'), { code: 'EXTERNAL_LLM_DISABLED' }); };
    const loadDeps = async () => ({ transcribe: speech, select: null });
    const refused = await withPath(binDir({ ps: 'exec /bin/ps "$@"' }), () => addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: writeFile('refused.mp3', MP3), loadDeps }));
    expect(refused.policy.ok).toBe(true);
    const entries = readMediaEntries(dir);
    expect(entries.find((e) => e.kind === 'transcript')).toMatchObject({ coverage: 'unavailable' });
    expect(entries.some((e) => e.kind === 'probe')).toBe(true);
  });

  it('replaces an unavailable transcript with a complete one, and runs no speech again for a complete one', async () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    const path = writeFile('talk.mp3', MP3);
    const speech = vi.fn(async () => ({ text: 'HELLO' }));
    await withPath(binDir(), async () => {
      await addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: path, loadDeps: async () => ({ transcribe: null, select: null }) });
      expect(readMediaEntries(dir).find((e) => e.kind === 'transcript')).toMatchObject({ coverage: 'unavailable' });
      await addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: path, loadDeps: async () => ({ transcribe: speech, select: null }) });
      await addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: path, loadDeps: async () => ({ transcribe: speech, select: null }) });
    });
    const transcripts = readMediaEntries(dir).filter((e) => e.kind === 'transcript');
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]).toMatchObject({ coverage: 'complete', text: 'HELLO' });
    expect(speech).toHaveBeenCalledTimes(1);
  });

  it('runs the side read for a new version of audio only, not again for the same bytes', async () => {
    const speech = vi.fn(async () => ({ text: 'HELLO' }));
    const select = vi.fn(async () => ({ ok: true, ids: [] }));
    const loadDeps = async () => ({ transcribe: speech, select });
    const path = writeFile('side.mp3', MP3);
    await withPath(binDir(), async () => {
      const first = await addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: path, side: true, loadDeps });
      expect(first.related).toEqual({ ok: true, handles: [] });
      await addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: path, side: true, loadDeps });
      writeFileSync(path, Buffer.concat([MP3, Buffer.from([2])]));
      await addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: path, side: true, loadDeps });
    });
    expect(select).toHaveBeenCalledTimes(2);
    expect(speech).toHaveBeenCalledTimes(2);
  });

  it('gives the side selector what is left of the hook budget, and none when too little is left', async () => {
    const select = vi.fn(async () => ({ ok: true, ids: [] }));
    const loadDeps = async () => ({ transcribe: null, select });
    await withPath(binDir(), async () => {
      await addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: writeFile('budget.png', PNG_1X1), side: true, loadDeps, deadline: Date.now() + 10_000 });
      const late = await addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: writeFile('late.png', Buffer.concat([PNG_1X1, Buffer.from([3])])), side: true, loadDeps, deadline: Date.now() + 1_000 });
      expect(late.related).toEqual({ ok: false, reason: 'no-time-left' });
    });
    expect(select).toHaveBeenCalledTimes(1);
    expect(select.mock.calls[0][2].timeoutMs).toBeLessThanOrEqual(8_000);
  });
});

describe('recall of a handle when one copy has changed', () => {
  it('answers the copy whose current version still has the handle, and leaves out the changed copy', async () => {
    const dir = mediaStoreDir(stateBase, SESSION);
    await withPath(binDir(), async () => {
      await addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: writeFile('copy-a.png', PNG_1X1) });
      await addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: writeFile('copy-b.png', PNG_1X1) });
      await addMediaFile({ omcRoot: stateBase, sessionId: SESSION, filePath: writeFile('copy-b.png', Buffer.concat([PNG_1X1, Buffer.from([3])])) });
    });
    const answer = recallMedia({ dir, handle: `media:${sha8(PNG_1X1)}` });
    expect(answer.ok).toBe(true);
    expect(answer.text).toContain('copy-a.png');
    expect(answer.text).not.toContain('copy-b.png');
  });
});

describe('media deps', () => {
  it('loads the speech function and the selector from a package laid out as the bundled bridge/ folder', async () => {
    const pkg = join(base, 'pkg');
    mkdirSync(join(pkg, 'scripts', 'provider', 'lib'), { recursive: true });
    mkdirSync(join(pkg, 'bridge'), { recursive: true });
    mkdirSync(join(pkg, 'dist', 'voice'), { recursive: true });
    mkdirSync(join(pkg, 'dist', 'hooks', 'memory-recall'), { recursive: true });
    writeFileSync(join(pkg, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(pkg, 'scripts', 'provider', 'lib', 'redact.cjs'), 'module.exports = {};\n');
    writeFileSync(join(pkg, 'dist', 'voice', 'stt.js'), 'export const transcribe = async (audioPath, { projectDirs }) => ({ text: `from bridge ${audioPath} ${projectDirs}` });\n');
    writeFileSync(join(pkg, 'dist', 'hooks', 'memory-recall', 'selector.js'), "export const selectWithModel = async () => ({ ok: true, ids: ['x'] });\n");
    const deps = await loadMediaDeps({ OMC_VOICE_STT_CMD: 'recognizer {audio_path}' }, join(pkg, 'bridge'), ['/project']);
    expect(await deps.transcribe('talk.mp3', {})).toEqual({ text: 'from bridge talk.mp3 /project' });
    expect(await deps.select('question', [], { timeoutMs: 1_000 })).toEqual({ ok: true, ids: ['x'] });
  });
});

describe('omc media-memory add', () => {
  const CLI_KEYS = ['OMC_MEDIA_MEMORY', 'OMC_MEDIA_RECALL', 'CLAUDE_CODE_SESSION_ID', 'OMC_SESSION_ID'];

  // Runs `omc media-memory add` in a fresh program with only the given environment; returns what it printed and its exit code.
  async function runAdd(args, env) {
    const restore = withEnv({ ...Object.fromEntries(CLI_KEYS.map((key) => [key, undefined])), ...env });
    let stdout = '';
    let stderr = '';
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += chunk;
      return true;
    });
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += chunk;
      return true;
    });
    process.exitCode = undefined;
    try {
      const program = new Command();
      registerMediaMemoryCommand(program);
      await program.parseAsync(['node', 'omc', 'media-memory', 'add', ...args]);
      return { stdout, stderr, exitCode: process.exitCode };
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
      process.exitCode = undefined;
      restore();
    }
  }

  it('records the file when the command runs from a subfolder of the project', async () => {
    const path = writeFile('cli-sub.png', PNG_1X1);
    const previous = process.cwd();
    process.chdir(join(REPO_ROOT, 'src'));
    try {
      const result = await withPath(gitBinDir(), () => runAdd([path], { OMC_MEDIA_MEMORY: '1', CLAUDE_CODE_SESSION_ID: SESSION }));
      expect(result.exitCode).toBeUndefined();
      expect(result.stdout).toMatch(new RegExp(`^media:${sha8(PNG_1X1)} image/png 1x1\n`));
      const dir = mediaStoreDir(getOmcRoot(REPO_ROOT), SESSION);
      expect(readMediaEntries(dir).find((e) => e.kind === 'metadata')).toMatchObject({ sha256: sha256(PNG_1X1) });
    } finally {
      process.chdir(previous);
    }
  });

  it('stays off without OMC_MEDIA_MEMORY=1', async () => {
    const result = await runAdd([writeFile('cli-off.png', PNG_1X1), '--session', SESSION], {});
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('set OMC_MEDIA_MEMORY=1');
  });

  it('needs a session: none named and none in CLAUDE_CODE_SESSION_ID or OMC_SESSION_ID', async () => {
    const result = await runAdd([writeFile('cli-nosession.png', PNG_1X1)], { OMC_MEDIA_MEMORY: '1' });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('CLAUDE_CODE_SESSION_ID');
  });

  it('refuses a file that is not media', async () => {
    const result = await runAdd([writeFile('cli-plain.txt', 'plain text')], { OMC_MEDIA_MEMORY: '1', CLAUDE_CODE_SESSION_ID: SESSION });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('is not a supported image, audio or video file');
  });

  it('records the file in the session named by CLAUDE_CODE_SESSION_ID and prints its handle', async () => {
    const path = writeFile('cli-ok.png', PNG_1X1);
    const result = await withPath(gitBinDir(), () => runAdd([path], { OMC_MEDIA_MEMORY: '1', CLAUDE_CODE_SESSION_ID: SESSION }));
    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toMatch(new RegExp(`^media:${sha8(PNG_1X1)} image/png 1x1\n`));
    const dir = mediaStoreDir(getOmcRoot(validateWorkingDirectory()), SESSION);
    expect(readMediaEntries(dir).find((e) => e.kind === 'metadata')).toMatchObject({ sha256: sha256(PNG_1X1) });
  });
});

describe('hook', () => {
  it('is silent and writes nothing while OMC_MEDIA_MEMORY is off', async () => {
    const path = writeFile('off.png', PNG_1X1);
    const result = hookRun(readPayload(path));
    expect(result.status).toBe(0);
    expect(contextOf(result.stdout)).toBeNull();
    const root = await resolveOmcStateRoot(work);
    expect(existsSync(mediaStoreDir(root, SESSION))).toBe(false);
  });

  it('records the metadata and the OCR entry, and answers the handle as additional context', async () => {
    const path = writeFile('on.png', PNG_1X1);
    const result = hookRun(readPayload(path), { OMC_MEDIA_MEMORY: '1' });
    expect(result.status).toBe(0);
    const out = JSON.parse(result.stdout.trim());
    expect(out.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    const context = out.hookSpecificOutput.additionalContext;
    expect(context).toContain(`media:${sha8(PNG_1X1)}`);
    expect(context).toContain('image/png');
    expect(context).toContain('1x1');
    expect(context).toContain(`session: ${SESSION}`);
    const root = await resolveOmcStateRoot(work);
    const entries = readMediaEntries(mediaStoreDir(root, SESSION));
    expect(entries.find((e) => e.kind === 'metadata')).toMatchObject({ sha256: sha256(PNG_1X1), coverage: 'complete' });
    expect(entries.find((e) => e.kind === 'ocr')).toMatchObject({ coverage: 'unavailable' });
  });

  it('reads OCR text when tesseract is on the hook PATH', async () => {
    const path = writeFile('text.png', PNG_1X1);
    const tools = binDir({ tesseract: 'echo "INVOICE 42"' });
    const result = hookRun(readPayload(path), { OMC_MEDIA_MEMORY: '1', PATH: tools });
    expect(result.status).toBe(0);
    const root = await resolveOmcStateRoot(work);
    const ocr = readMediaEntries(mediaStoreDir(root, SESSION)).find((e) => e.kind === 'ocr');
    expect(ocr).toMatchObject({ text: 'INVOICE 42', coverage: 'complete' });
  });

  it('records nothing in an off-record session', async () => {
    const env = { OMC_MEDIA_MEMORY: '1', OMC_OFF_RECORD: '1', HOME: base };
    const marker = offRecordMarkerPath(SESSION, env);
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, '');
    const result = hookRun(readPayload(writeFile('private.png', PNG_1X1)), env);
    expect(result.status).toBe(0);
    expect(contextOf(result.stdout)).toBeNull();
    const root = await resolveOmcStateRoot(work);
    expect(existsSync(mediaStoreDir(root, SESSION))).toBe(false);
  });

  it('sends no recording when the project of the payload, or the root of its repository, disables external LLMs', () => {
    const log = join(base, 'requests.log');
    const stub = join(base, 'fetch-stub.mjs');
    writeFileSync(stub, `import { appendFileSync } from 'fs';
globalThis.fetch = async (url) => {
  appendFileSync(${JSON.stringify(log)}, String(url) + '\\n');
  return new Response(JSON.stringify({ text: 'remote words' }), { status: 200 });
};
`);
    const env = {
      OMC_MEDIA_MEMORY: '1',
      OMC_VOICE_STT_URL: 'https://stt.example.test/v1/audio/transcriptions',
      NODE_OPTIONS: `--import=${pathToFileURL(stub).href}`,
      // The state root needs git; on macOS the lock of the store needs ps.
      PATH: binDir({ git: `exec "${GIT}" "$@"`, ps: 'exec /bin/ps "$@"' }),
    };
    const mp3 = (n) => writeFile(`talk-${n}.mp3`, Buffer.concat([Buffer.from('ID3'), Buffer.alloc(16, n)]));
    const requests = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0);
    expect(hookRun(readPayload(mp3(1)), env).status).toBe(0);
    expect(requests()).toBe(1);

    spawnSync(GIT, ['init', '-q', work]);
    mkdirSync(join(work, 'sub'));
    mkdirSync(join(work, '.claude'));
    writeFileSync(join(work, '.claude', 'omc.jsonc'), '{ "security": { "disableExternalLLM": true } }');
    expect(contextOf(hookRun(readPayload(mp3(2)), env).stdout)).toContain('audio/mpeg');
    expect(contextOf(hookRun(readPayload(mp3(3), { cwd: join(work, 'sub') }), env).stdout)).toContain('audio/mpeg');
    expect(requests()).toBe(1);
  });

  it('masks a credential in the OCR text before it is stored', async () => {
    const secret = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const tools = binDir({ tesseract: `echo "token ghp_${secret}"` });
    hookRun(readPayload(writeFile('secret.png', PNG_1X1)), { OMC_MEDIA_MEMORY: '1', PATH: tools });
    const root = await resolveOmcStateRoot(work);
    const ocr = readMediaEntries(mediaStoreDir(root, SESSION)).find((e) => e.kind === 'ocr');
    expect(ocr).toMatchObject({ coverage: 'complete' });
    expect(ocr.text).not.toContain(secret);
  });

  it('adds no entry when the same bytes are read again', async () => {
    const path = writeFile('again.png', PNG_1X1);
    hookRun(readPayload(path), { OMC_MEDIA_MEMORY: '1' });
    hookRun(readPayload(path), { OMC_MEDIA_MEMORY: '1' });
    const root = await resolveOmcStateRoot(work);
    const entries = readMediaEntries(mediaStoreDir(root, SESSION));
    expect(entries.filter((e) => e.kind === 'metadata')).toHaveLength(1);
  });

  it('stays silent for a Read that is not media and for a tool that is not Read', async () => {
    const text = writeFile('plain.txt', 'hello');
    const notMedia = hookRun(readPayload(text), { OMC_MEDIA_MEMORY: '1' });
    expect(contextOf(notMedia.stdout)).toBeNull();
    const bash = hookRun(readPayload(writeFile('b.png', PNG_1X1), { tool_name: 'Bash' }), { OMC_MEDIA_MEMORY: '1' });
    expect(contextOf(bash.stdout)).toBeNull();
    const root = await resolveOmcStateRoot(work);
    expect(existsSync(mediaStoreDir(root, SESSION))).toBe(false);
  });
});

describe('recall tool', () => {
  it('is registered only when OMC_MEDIA_MEMORY=1', () => {
    expect(buildAllTools({}).map((t) => t.name)).not.toContain('media_memory_recall');
    expect(buildAllTools({ OMC_MEDIA_MEMORY: '1' }).map((t) => t.name)).toContain('media_memory_recall');
  });

  it('answers the handle a hook gave, with OMC_SESSION_ID empty and no session named', async () => {
    const path = writeFile('recall.png', PNG_1X1);
    const recorded = hookRun(readPayload(path, { cwd: process.cwd() }), { OMC_MEDIA_MEMORY: '1', PATH: gitBinDir() });
    expect(recorded.status).toBe(0);
    expect(contextOf(recorded.stdout)).toContain(`media:${sha8(PNG_1X1)}`);
    const restore = withEnv({ OMC_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: undefined });
    try {
      const tool = buildAllTools({ OMC_MEDIA_MEMORY: '1' }).find((t) => t.name === 'media_memory_recall');
      const answer = await tool.handler({ handle: `media:${sha8(PNG_1X1)}` });
      expect(answer.isError).toBeUndefined();
      expect(answer.content[0].text).toContain('recall.png image/png, 1x1');
    } finally {
      restore();
    }
  });

  it('answers a handle recorded by a hook whose cwd is a subfolder of the project', async () => {
    const path = writeFile('sub.png', PNG_1X1);
    const recorded = hookRun(readPayload(path, { cwd: join(REPO_ROOT, 'src') }), { OMC_MEDIA_MEMORY: '1', PATH: gitBinDir() });
    expect(recorded.status).toBe(0);
    expect(contextOf(recorded.stdout)).toContain(`media:${sha8(PNG_1X1)}`);
    const restore = withEnv({ OMC_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: undefined });
    try {
      const tool = buildAllTools({ OMC_MEDIA_MEMORY: '1' }).find((t) => t.name === 'media_memory_recall');
      const answer = await tool.handler({ handle: `media:${sha8(PNG_1X1)}` });
      expect(answer.isError).toBeUndefined();
      expect(answer.content[0].text).toContain('sub.png');
    } finally {
      restore();
    }
  });

  it('rejects an argument it does not know (path), even when the handle is held', async () => {
    hookRun(readPayload(writeFile('strict.png', PNG_1X1), { cwd: process.cwd() }), { OMC_MEDIA_MEMORY: '1', PATH: gitBinDir() });
    const tool = buildAllTools({ OMC_MEDIA_MEMORY: '1' }).find((t) => t.name === 'media_memory_recall');
    const result = await tool.handler({ handle: `media:${sha8(PNG_1X1)}`, path: '/etc/passwd' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Unrecognized key');
  });
});

