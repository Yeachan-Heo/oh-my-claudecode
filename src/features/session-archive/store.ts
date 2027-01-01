import { createHash } from 'crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync } from 'fs';
import { basename, dirname, join } from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { validateSessionId } from '../../lib/worktree-paths.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { getGlobalOmcStateRoot } from '../../utils/paths.js';

// Archive of Claude Code session transcripts. Layout under archiveRoot():
//   <project>/<id>.jsonl.gz            transcript, gzip
//   <project>/<id>.meta.json           ArchiveMeta, written last: its presence marks a complete archive
//   <project>/<id>/subagents/<n>.gz    subagent transcripts, gzip
//   archive-meta.jsonl                 one line per archive operation (append only)
//   open/<id>.jsonl                    unpacked copies made by `open`

const ARCHIVE_DIR = 'session-archive';
const META_LOG = 'archive-meta.jsonl';
const OPEN_DIR = 'open';
const DAY_MS = 86_400_000;
// --move refuses a transcript changed this recently: its session may still be running.
const MOVE_ACTIVE_WINDOW_MS = 10 * 60_000;
const TITLE_MAX_CHARS = 120;
// Encoded project directory names: Claude Code replaces every non-alphanumeric character with "-".
const PROJECT_DIR_NAME = /^[A-Za-z0-9-]+$/;

export type SessionArchiveErrorCode = 'not-found' | 'ambiguous' | 'exists' | 'integrity' | 'invalid';

export class SessionArchiveError extends Error {
  readonly code: SessionArchiveErrorCode;

  constructor(code: SessionArchiveErrorCode, message: string) {
    super(message);
    this.name = 'SessionArchiveError';
    this.code = code;
  }
}

export interface TranscriptFile {
  sessionId: string;
  project: string;
  filePath: string;
  mtimeMs: number;
  size: number;
}

export interface ArchivedSubagent {
  name: string;
  bytes: number;
  sha256: string;
  archiveSha256: string;
}

export interface ArchiveMeta {
  sessionId: string;
  project: string;
  archivedAt: string;
  bytes: number;
  sha256: string;
  archiveSha256: string;
  sourceMtimeMs: number;
  title: string | null;
  subagents: ArchivedSubagent[];
}

export function archiveRoot(): string {
  return join(getGlobalOmcStateRoot(), ARCHIVE_DIR);
}

function projectsRoot(): string {
  return join(getClaudeConfigDir(), 'projects');
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function checkedSessionId(sessionId: string): string {
  try {
    validateSessionId(sessionId);
  } catch (error) {
    throw new SessionArchiveError('invalid', messageOf(error));
  }
  return sessionId;
}

function listDirectories(dir: string): string[] {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && PROJECT_DIR_NAME.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function subagentFiles(project: string, sessionId: string): Array<{ name: string; filePath: string }> {
  const dir = join(projectsRoot(), project, sessionId, 'subagents');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => ({ name: entry.name, filePath: join(dir, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Transcripts of every project under the Claude Code config directory, one per session id.
export function listTranscripts(): TranscriptFile[] {
  const transcripts: TranscriptFile[] = [];
  for (const project of listDirectories(projectsRoot())) {
    const dir = join(projectsRoot(), project);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const sessionId = entry.name.slice(0, -'.jsonl'.length);
      try {
        validateSessionId(sessionId);
      } catch {
        continue;
      }
      const filePath = join(dir, entry.name);
      // A session removed while the listing runs is left out.
      const stats = statOrNull(filePath);
      if (!stats) continue;
      // The newest change of the session: its transcript or one of its subagent transcripts. Selection, --move and the hook read it.
      const newest = newestChangeOf(project, sessionId, filePath);
      transcripts.push({ sessionId, project, filePath, mtimeMs: newest, size: stats.size });
    }
  }
  return transcripts;
}

function firstUserText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const record = block as { type?: unknown; text?: unknown };
    if (record.type === 'text' && typeof record.text === 'string') return record.text;
  }
  return undefined;
}

// Text the host writes for local slash commands: their echo and their output. It is not a prompt the user typed.
const HOST_TEXT_PREFIXES = ['<command-name>', '<local-command-'];

// The first user prompt of a transcript, compacted and cut, as a human label for `archived`.
function titleOf(transcript: string): string | null {
  for (const line of transcript.split('\n')) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== 'object') continue;
    const record = row as { type?: unknown; isMeta?: unknown; isCompactSummary?: unknown; isSidechain?: unknown; message?: { content?: unknown } };
    if (record.type !== 'user') continue;
    if (record.isMeta === true || record.isCompactSummary === true || record.isSidechain === true) continue;
    const text = firstUserText(record.message?.content);
    if (text === undefined) continue;
    const compacted = text.replace(/\s+/g, ' ').trim();
    if (!compacted || HOST_TEXT_PREFIXES.some((prefix) => compacted.startsWith(prefix))) continue;
    return compacted.slice(0, TITLE_MAX_CHARS);
  }
  return null;
}

// Reads an archive file back and checks that it unpacks to the bytes it was written from, before --move removes anything.
function verifyWritten(file: string, bytes: Uint8Array): void {
  if (sha256Hex(gunzipSync(readFileSync(file))) !== sha256Hex(bytes)) {
    throw new SessionArchiveError('integrity', `archive does not match its source, original kept: ${file}`);
  }
}

// Refuses to replace an archived file with a shorter or different one: the new bytes must start with the archived bytes.
// An archive that does not verify against its own meta is not a reliable copy, so it is replaced.
function assertNotShortened(gzFile: string, archivedSha256: string, bytes: Buffer, label: string): void {
  if (!existsSync(gzFile)) return;
  let archived: Buffer;
  try {
    archived = gunzipSync(readFileSync(gzFile));
  } catch {
    return;
  }
  if (sha256Hex(archived) !== archivedSha256) return;
  if (bytes.length >= archived.length && archived.equals(bytes.subarray(0, archived.length))) return;
  throw new SessionArchiveError('integrity', `${label} is archived as a longer copy that the file on disk does not extend, archive kept: ${gzFile}`);
}

// An archive file is written under a temporary name next to its final name, and takes the final name only when every check has passed.
interface Staged {
  tmp: string;
  file: string;
}

function stageFile(file: string, bytes: Buffer): Staged {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  atomicWriteFileSync(tmp, bytes);
  return { tmp, file };
}

// Removes the temporary files of an archive that was refused.
function discard(staged: Staged[]): void {
  for (const { tmp } of staged) rmSync(tmp, { force: true });
}

// The stat of a file, or null when the file is gone (a session can be removed while a listing or an archive runs).
function statOrNull(file: string) {
  try {
    return statSync(file);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return null;
    throw error;
  }
}

// The newest change of a session now: its transcript and its subagent transcripts. A file that is gone is not counted.
function newestChangeOf(project: string, sessionId: string, filePath: string): number {
  const times = [statOrNull(filePath)?.mtimeMs, ...subagentFiles(project, sessionId).map((sub) => statOrNull(sub.filePath)?.mtimeMs)];
  return Math.max(...times.filter((time): time is number => time !== undefined));
}

function archiveOne(transcript: TranscriptFile, move: boolean): ArchiveMeta {
  const { sessionId, project } = transcript;
  const source = statSync(transcript.filePath);
  // The window reads the newest change now, not the one the listing saw: a session written to since the listing is still running.
  if (move && Date.now() - newestChangeOf(project, sessionId, transcript.filePath) < MOVE_ACTIVE_WINDOW_MS) {
    throw new SessionArchiveError('invalid', `session changed within the last 10 minutes, --move refused: ${sessionId}`);
  }
  const bytes = readFileSync(transcript.filePath);
  const gz = gzipSync(bytes);
  const dir = join(archiveRoot(), project);
  const subDir = join(dir, sessionId, 'subagents');
  const gzFile = join(dir, `${sessionId}.jsonl.gz`);
  const existing = readArchiveMeta(project, sessionId);
  if (existing) assertNotShortened(gzFile, existing.sha256, bytes, `transcript ${sessionId}`);

  // Only the files archived here are removed by --move; anything else in the session directory stays.
  const removable = [{ filePath: transcript.filePath, size: source.size, mtimeMs: source.mtimeMs }];
  // Every check that can refuse runs before the first archive file is written, so a refusal leaves the archive as it was.
  const subagentReads = subagentFiles(project, sessionId).map(({ name, filePath }) => {
    const subSource = statSync(filePath);
    const subBytes = readFileSync(filePath);
    const previous = existing?.subagents.find((sub) => sub.name === name);
    if (previous) assertNotShortened(join(subDir, `${name}.gz`), previous.sha256, subBytes, `subagent ${name} of ${sessionId}`);
    removable.push({ filePath, size: subSource.size, mtimeMs: subSource.mtimeMs });
    return { name, bytes: subBytes };
  });

  mkdirSync(dir, { recursive: true });
  // The archive files are staged, and take their final names only after every check below has passed; a refusal leaves the archive as it was.
  const staged: Staged[] = [];
  let subagents: ArchiveMeta['subagents'];
  try {
    staged.push(stageFile(gzFile, gz));
    if (move) verifyWritten(staged[0].tmp, bytes);

    subagents = subagentReads.map(({ name, bytes: subBytes }) => {
      const subGz = gzipSync(subBytes);
      mkdirSync(subDir, { recursive: true });
      const subGzFile = join(subDir, `${name}.gz`);
      const subStaged = stageFile(subGzFile, subGz);
      staged.push(subStaged);
      if (move) verifyWritten(subStaged.tmp, subBytes);
      return { name, bytes: subBytes.length, sha256: sha256Hex(subBytes), archiveSha256: sha256Hex(subGz) };
    });

    // A file written after it was read is not in the archive: nothing is listed as archived, and every original is kept.
    if (move) {
      for (const file of removable) {
        const now = statSync(file.filePath);
        if (now.size !== file.size || now.mtimeMs !== file.mtimeMs) {
          throw new SessionArchiveError('integrity', `changed while archiving, original kept: ${file.filePath}`);
        }
      }
    }
  } catch (error) {
    discard(staged);
    throw error;
  }
  for (const { tmp, file } of staged) renameSync(tmp, file);

  // Subagent transcripts archived earlier and no longer in the session directory keep their meta entries and archive files.
  const present = new Set(subagents.map((sub) => sub.name));
  subagents.push(...(existing?.subagents ?? []).filter((sub) => !present.has(sub.name)));

  const meta: ArchiveMeta = {
    sessionId,
    project,
    archivedAt: new Date().toISOString(),
    bytes: bytes.length,
    sha256: sha256Hex(bytes),
    archiveSha256: sha256Hex(gz),
    sourceMtimeMs: transcript.mtimeMs,
    title: titleOf(bytes.toString('utf-8')),
    subagents,
  };
  atomicWriteJsonSync(join(dir, `${sessionId}.meta.json`), meta);
  appendFileSync(join(archiveRoot(), META_LOG), `${JSON.stringify(meta)}\n`, { mode: 0o600 });

  // Only the originals of this archive are removed, after its meta file and log line are written.
  if (move) {
    for (const file of removable) rmSync(file.filePath, { force: true });
  }
  return meta;
}

// Copies each transcript into the archive. The original stays unless `move` is set, and is removed only after its archive is complete.
export function archiveTranscripts(transcripts: TranscriptFile[], options: { move?: boolean } = {}): ArchiveMeta[] {
  return transcripts.map((transcript) => archiveOne(transcript, options.move === true));
}

export function archiveSession(sessionId: string, options: { move?: boolean } = {}): ArchiveMeta {
  checkedSessionId(sessionId);
  const matches = listTranscripts().filter((transcript) => transcript.sessionId === sessionId);
  if (matches.length === 0) throw new SessionArchiveError('not-found', `session not found: ${sessionId}`);
  if (matches.length > 1) throw new SessionArchiveError('ambiguous', `session id is in several projects: ${sessionId}`);
  return archiveOne(matches[0], options.move === true);
}

function readMetaFile(file: string, project: string): ArchiveMeta | undefined {
  // The file name is the session id: the archive files are found by it, so a meta that names another session is not this archive.
  const sessionId = basename(file).slice(0, -'.meta.json'.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf-8'));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const meta = parsed as ArchiveMeta;
  if (meta.sessionId !== sessionId || meta.project !== project || !Array.isArray(meta.subagents)) return undefined;
  if (typeof meta.archivedAt !== 'string' || Number.isNaN(Date.parse(meta.archivedAt))) return undefined;
  return meta;
}

function newestFirst(a: ArchiveMeta, b: ArchiveMeta): number {
  return Date.parse(b.archivedAt) - Date.parse(a.archivedAt) || a.sessionId.localeCompare(b.sessionId);
}

// Every complete archive, newest first.
export function listArchives(): ArchiveMeta[] {
  const metas: ArchiveMeta[] = [];
  for (const project of listDirectories(archiveRoot())) {
    const dir = join(archiveRoot(), project);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.meta.json')) continue;
      const meta = readMetaFile(join(dir, entry.name), project);
      if (meta) metas.push(meta);
    }
  }
  return metas.sort(newestFirst);
}

export function readArchiveMeta(project: string, sessionId: string): ArchiveMeta | undefined {
  const file = join(archiveRoot(), project, `${sessionId}.meta.json`);
  return existsSync(file) ? readMetaFile(file, project) : undefined;
}

function findArchive(sessionId: string): ArchiveMeta {
  checkedSessionId(sessionId);
  const matches = listArchives().filter((meta) => meta.sessionId === sessionId);
  if (matches.length === 0) throw new SessionArchiveError('not-found', `no archived session: ${sessionId}`);
  if (matches.length > 1) throw new SessionArchiveError('ambiguous', `session id is archived in several projects: ${sessionId}`);
  return matches[0];
}

function openChecked(gzPath: string, expectedArchiveSha: string, expectedSha: string, label: string): Buffer {
  let gz: Buffer;
  try {
    gz = readFileSync(gzPath);
  } catch {
    throw new SessionArchiveError('integrity', `archive file is missing: ${gzPath}`);
  }
  if (sha256Hex(gz) !== expectedArchiveSha) throw new SessionArchiveError('integrity', `sha256 mismatch: ${gzPath}`);
  let bytes: Buffer;
  try {
    bytes = gunzipSync(gz);
  } catch {
    throw new SessionArchiveError('integrity', `archive is not valid gzip: ${gzPath}`);
  }
  if (sha256Hex(bytes) !== expectedSha) throw new SessionArchiveError('integrity', `sha256 mismatch: ${label}`);
  return bytes;
}

interface VerifiedArchive {
  meta: ArchiveMeta;
  transcript: Buffer;
  subagents: Array<{ name: string; bytes: Buffer }>;
}

// Every byte is checked here, before the caller writes anything.
function readVerified(meta: ArchiveMeta): VerifiedArchive {
  const dir = join(archiveRoot(), meta.project);
  const transcript = openChecked(
    join(dir, `${meta.sessionId}.jsonl.gz`),
    meta.archiveSha256,
    meta.sha256,
    `transcript of ${meta.sessionId}`,
  );
  const subagents = meta.subagents.map((sub) => ({
    name: sub.name,
    bytes: openChecked(
      join(dir, meta.sessionId, 'subagents', `${sub.name}.gz`),
      sub.archiveSha256,
      sub.sha256,
      `subagent ${sub.name} of ${meta.sessionId}`,
    ),
  }));
  return { meta, transcript, subagents };
}

// Puts the archived bytes back where the host keeps them. Refuses to overwrite unless `force` is set.
export function restoreSession(sessionId: string, options: { force?: boolean } = {}): { path: string; meta: ArchiveMeta } {
  const verified = readVerified(findArchive(sessionId));
  const { meta } = verified;
  const path = join(projectsRoot(), meta.project, `${sessionId}.jsonl`);
  if (existsSync(path) && options.force !== true) {
    throw new SessionArchiveError('exists', `transcript already exists: ${path} (use --force to overwrite)`);
  }

  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, verified.transcript);
  const now = new Date();
  utimesSync(path, now, now);

  if (verified.subagents.length > 0) {
    const subDir = join(projectsRoot(), meta.project, sessionId, 'subagents');
    mkdirSync(subDir, { recursive: true });
    for (const sub of verified.subagents) atomicWriteFileSync(join(subDir, sub.name), sub.bytes);
  }
  return { path, meta };
}

// Unpacks a verified archive next to the archive (never into the host's project directories) for `claude --resume`.
export function openArchivedSession(sessionId: string): string {
  const verified = readVerified(findArchive(sessionId));
  const dir = join(archiveRoot(), OPEN_DIR);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sessionId}.jsonl`);
  atomicWriteFileSync(path, verified.transcript);
  return path;
}

// Duration such as 23d, 12h, 90m or 2w, in milliseconds.
export function parseDurationMs(spec: string): number {
  const match = /^(\d+)([mhdw])$/.exec(spec.trim());
  if (!match) throw new SessionArchiveError('invalid', `invalid duration: ${spec} (use a number and m, h, d or w, e.g. 23d)`);
  const amount = Number(match[1]);
  switch (match[2]) {
    case 'm':
      return amount * 60_000;
    case 'h':
      return amount * 3_600_000;
    case 'd':
      return amount * DAY_MS;
    default:
      return amount * 7 * DAY_MS;
  }
}

// Archives to delete: those archived before the keep window, and any beyond the newest `maxEntries`.
export function prunePlan(options: { keepDays: number; maxEntries: number; now?: number }): ArchiveMeta[] {
  const cutoff = (options.now ?? Date.now()) - options.keepDays * DAY_MS;
  return listArchives().filter((meta, index) => index >= options.maxEntries || Date.parse(meta.archivedAt) < cutoff);
}

export function deleteArchives(metas: ArchiveMeta[]): void {
  for (const meta of metas) {
    const dir = join(archiveRoot(), meta.project);
    rmSync(join(dir, `${meta.sessionId}.meta.json`), { force: true });
    rmSync(join(dir, `${meta.sessionId}.jsonl.gz`), { force: true });
    // Staged files of an archive that was killed before its rename: `<session id>.jsonl.gz.<pid>.<time>.tmp`, and the
    // temporary file of a staging write that was killed mid-write: `.<session id>.jsonl.gz.<pid>.<time>.tmp.tmp.<uuid>`.
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        const staged = name.startsWith(`${meta.sessionId}.jsonl.gz.`) && name.endsWith('.tmp');
        const interrupted = name.startsWith(`.${meta.sessionId}.jsonl.gz.`);
        if (staged || interrupted) rmSync(join(dir, name), { force: true });
      }
    }
    rmSync(join(dir, meta.sessionId), { recursive: true, force: true });
    rmSync(join(archiveRoot(), OPEN_DIR, `${meta.sessionId}.jsonl`), { force: true });
  }
}
