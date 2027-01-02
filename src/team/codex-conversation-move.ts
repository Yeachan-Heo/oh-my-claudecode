import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  fsyncSync,
  futimesSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { createSwallowedErrorLogger } from '../lib/swallowed-error.js';
import { findCodexConversationFiles } from './codex-usage-limit.js';

const logUndoFailure = createSwallowedErrorLogger('team.codex-conversation-move undo failed');

/** Bytes read and written per step, so a rollout of any size is copied in bounded memory. */
const COPY_CHUNK_BYTES = 1024 * 1024;
/**
 * Two mtimes this close are the same age. Filesystems keep times at their own precision and a copy's time can
 * round a fraction of a millisecond below its source, which would make the copy look older than it is.
 */
const MTIME_TOLERANCE_MS = 1;
/** Renames are tried this many times on Windows, where a file another process holds open refuses to move for a moment. */
const RENAME_ATTEMPTS = 10;
/** Pause between two rename attempts, in milliseconds. */
const RENAME_RETRY_MS = 3;

/** A non-empty rollout of one conversation part, with the metadata its copy keeps. */
interface Candidate {
  path: string;
  stats: Stats;
}

/** A part whose newer form replaces the target's files of the same part. */
interface PartCopy {
  source: Candidate;
  /** The source file with its symbolic links resolved; it lies under the source's sessions directory. */
  from: string;
  target: string;
  replaced: string[];
}

function codedError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** The part a rollout belongs to: its path under `sessions`, without the `.jsonl` or `.jsonl.zst` ending. */
function partKey(sessions: string, path: string): string {
  return relative(sessions, path).replace(/\.jsonl(\.zst)?$/, '');
}

function groupParts(sessions: string, paths: string[]): Map<string, string[]> {
  const parts = new Map<string, string[]>();
  for (const path of paths) {
    const key = partKey(sessions, path);
    parts.set(key, [...(parts.get(key) ?? []), path]);
  }
  return parts;
}

/** The newest non-empty file of a part; an empty file never wins. */
function winnerOf(paths: string[]): Candidate | null {
  let winner: Candidate | null = null;
  for (const path of paths) {
    const stats = statSync(path);
    if (stats.size === 0) continue;
    if (winner === null || stats.mtimeMs > winner.stats.mtimeMs) winner = { path, stats };
  }
  return winner;
}

/** Whether `path` lies strictly inside `root`; both are resolved absolute paths. */
function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Whether a failed rename is a Windows error that a moment's wait can clear. */
function isTransientRenameError(error: unknown): boolean {
  if (process.platform !== 'win32') return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

/** Renames `from` to `to`, retrying transient Windows errors up to {@link RENAME_ATTEMPTS} attempts in all. */
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (attempt >= RENAME_ATTEMPTS || !isTransientRenameError(error)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_MS);
    }
  }
}

/**
 * Streams the bytes of `from` into the open `fd` from its start; the rollout is never held whole in memory. The copy must
 * hold at least the source's size from the check, so a source cut short while it is copied fails instead of leaving a
 * short copy behind. A source that grew after the check is copied up to the end the copy reads.
 */
function copyInto(fd: number, { from, source }: PartCopy): void {
  const input = openSync(from, 'r');
  try {
    const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let offset = 0;
    for (;;) {
      const read = readSync(input, chunk, 0, chunk.length, offset);
      if (read === 0) break;
      let written = 0;
      while (written < read) {
        const bytes = writeSync(fd, chunk, written, read - written, offset + written);
        if (bytes <= 0) throw new Error('conversation copy wrote no bytes');
        written += bytes;
      }
      offset += read;
    }
    if (offset < source.stats.size) throw codedError('source_truncated');
    if (fstatSync(fd).size !== offset) throw new Error('conversation copy size verification failed');
  } finally {
    closeSync(input);
  }
}

/**
 * Publishes the copy at `target` through the atomic writer. The bytes are copied, synced and dated on the unpublished file
 * before the rename, and only then are the target's replaced files set aside, so a failed copy leaves them where they were.
 *
 * The undo step puts the set-aside files back first and removes the copy only after every one of them is back, so a restore
 * that fails keeps the copy. A copy at the name of a replaced file is not removed at all: the restore replaces it.
 */
function publishCopy(copy: PartCopy, undo: Array<() => void>): void {
  const moved: Array<{ file: string; aside: string }> = [];
  let published = false;
  undo.push(() => {
    for (const { file, aside } of moved.reverse()) renameWithRetry(aside, file);
    if (published && !copy.replaced.includes(copy.target)) unlinkSync(copy.target);
  });
  atomicWriteFileSync(copy.target, '', {
    beforeRename: ({ fd }) => {
      copyInto(fd, copy);
      fsyncSync(fd);
      futimesSync(fd, copy.source.stats.atimeMs / 1000, copy.source.stats.mtimeMs / 1000);
      for (const file of copy.replaced) {
        const aside = `${file}.replaced-${randomUUID()}`;
        renameWithRetry(file, aside);
        moved.push({ file, aside });
      }
    },
  });
  published = true;
}

/**
 * Copies a Codex conversation to another home, so a worker can resume it under another account. The rollouts of the
 * conversation under `fromHome/sessions` are copied to the same relative paths under `toHome/sessions`; the source stays.
 *
 * A part is a `.jsonl` rollout and its `.zst` form in one directory; the newer non-empty file of the pair is the part.
 * When the source's part is newer than the target's, the copy is written first and then the target's files of that part are
 * renamed to `<file>.replaced-<uuid>` and the copy takes their place. When the target's part is as new or newer, it stays.
 * If any copy fails, every rename and copy made by this call is undone before the error is thrown; a copy stays in place when
 * the old file it replaced cannot be put back. Codex that still writes the conversation must be stopped before the copy: a
 * copy holds the bytes a rollout has when the copy reads its end, and bytes written after that are not in it.
 *
 * Throws with code `conversation_not_found` when the source has no rollout of the conversation with content,
 * `source_outside_sessions` when a rollout resolves outside the source's sessions directory, `target_occupied` when a
 * file the listing does not show sits at a target path (for example a symbolic link; such a file is never overwritten), and
 * `source_truncated` when a rollout is shorter while it is copied than when it was checked.
 */
export function copyCodexConversation({
  sessionId,
  fromHome,
  toHome,
}: {
  sessionId: string;
  fromHome: string;
  toHome: string;
}): void {
  const sources = findCodexConversationFiles(fromHome, sessionId);
  if (sources.length === 0) throw codedError('conversation_not_found');

  const fromSessions = join(fromHome, 'sessions');
  const toSessions = join(toHome, 'sessions');
  const accountSessions = realpathSync(fromSessions);
  const targets = groupParts(toSessions, findCodexConversationFiles(toHome, sessionId));
  const copies: PartCopy[] = [];
  let partsWithContent = 0;
  for (const [key, paths] of groupParts(fromSessions, sources)) {
    const source = winnerOf(paths);
    if (source === null) continue;
    partsWithContent++;
    const replaced = targets.get(key) ?? [];
    const current = winnerOf(replaced);
    if (current !== null && current.stats.mtimeMs >= source.stats.mtimeMs - MTIME_TOLERANCE_MS) continue;
    const from = realpathSync(source.path);
    if (!isInside(accountSessions, from)) throw codedError('source_outside_sessions');
    const target = join(toSessions, relative(fromSessions, source.path));
    if (!replaced.includes(target) && lstatSync(target, { throwIfNoEntry: false }) !== undefined) {
      throw codedError('target_occupied');
    }
    copies.push({ source, from, target, replaced });
  }
  if (partsWithContent === 0) throw codedError('conversation_not_found');

  const undo: Array<() => void> = [];
  try {
    for (const copy of copies) {
      mkdirSync(dirname(copy.target), { recursive: true, mode: 0o700 });
      publishCopy(copy, undo);
    }
  } catch (error) {
    for (const step of undo.reverse()) {
      try {
        step();
      } catch (undoError) {
        logUndoFailure(undoError);
      }
    }
    throw error;
  }
}
