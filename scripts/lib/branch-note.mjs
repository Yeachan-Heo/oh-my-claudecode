// Per-branch note of the last turn (opt-in with OMC_HANDOFF=1, the switch of the on-request handoff). The Stop hook saves the last
// assistant message, masked, as one file per git branch in the OMC state root. A session started on that branch with source
// "startup" or "clear" offers the note once, as a start block; the note is framed as data from the earlier turn, not as
// instructions. Writing and reading use no model and no network, and the branch is read from HEAD without a process.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { untrustedEnvelopeAround } from './context-text-sanitize.mjs';
import { handoffEnabled } from './handoff-inject.mjs';
import { maskSecrets } from './jev-mask.mjs';

const NOTES_DIR = join('state', 'branch-notes');
const SESSION_MARK = 'branch-note-shown';
const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const TEXT_MAX_CHARS = 800;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const OPEN_TAG = '<branch-note>';
const CLOSE_TAG = '</branch-note>';
// A UTF-16 surrogate without its partner: half of an emoji, or invalid input.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

// The git directory of the checkout that holds `directory`: the nearest `.git` above it. In a worktree `.git` is a file that
// names the real directory. Null when there is no repository.
function gitDirOf(directory) {
  let dir = resolve(directory);
  for (;;) {
    const candidate = join(dir, '.git');
    try {
      if (statSync(candidate).isDirectory()) return candidate;
      const named = /^gitdir:[ \t]*(.+?)[ \t\r]*$/m.exec(readFileSync(candidate, 'utf-8'));
      if (named) return resolve(dir, named[1]);
    } catch {
      // No .git here: look in the parent.
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// The branch checked out in `directory`. Null on a detached HEAD, outside a repository, or when HEAD cannot be read.
export function currentBranch(directory) {
  const gitDir = gitDirOf(directory);
  if (gitDir === null) return null;
  try {
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf-8').trim();
    const prefix = 'ref: refs/heads/';
    return head.startsWith(prefix) && head.length > prefix.length ? head.slice(prefix.length) : null;
  } catch {
    return null;
  }
}

// The file of a branch is named by the SHA-256 of the branch name: no separator, dot segment or reserved Windows character
// reaches the path, the length is fixed, and two names that differ only in case get two files.
export function branchNotePath(omcRoot, branch) {
  return join(omcRoot, NOTES_DIR, `${createHash('sha256').update(branch).digest('hex')}.json`);
}

function shownMarkerPath(omcRoot, sessionId) {
  return join(omcRoot, 'state', 'sessions', sessionId, SESSION_MARK);
}

// The Stop side. The last assistant message, masked, keeps its last TEXT_MAX_CHARS code points as the note of the current branch.
// Returns true when the note is written. Nothing is written without OMC_HANDOFF=1, on a detached HEAD, or without a message.
export function recordBranchNote(omcRoot, { directory, sessionId, lastMessage, env = process.env }) {
  if (!handoffEnabled(env) || typeof sessionId !== 'string' || typeof lastMessage !== 'string' || lastMessage.trim() === '') return false;
  const branch = currentBranch(directory);
  if (branch === null) return false;
  try {
    // Masked before the cut, so a secret never survives it. The cut counts code points, so an emoji is never split.
    const points = Array.from(maskSecrets(lastMessage).replace(LONE_SURROGATE, '\uFFFD'));
    const text = points.length > TEXT_MAX_CHARS ? `[...]\n${points.slice(-TEXT_MAX_CHARS).join('')}` : points.join('');
    atomicWriteFileSync(branchNotePath(omcRoot, branch), `${JSON.stringify({ branch, session_id: sessionId, updated_at: new Date().toISOString(), text }, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

function readNote(path) {
  try {
    const note = JSON.parse(readFileSync(path, 'utf-8'));
    const valid = note && typeof note === 'object'
      && typeof note.branch === 'string' && typeof note.updated_at === 'string'
      && typeof note.text === 'string' && note.text.trim() !== '';
    return valid ? note : null;
  } catch {
    return null;
  }
}

function commitShown(omcRoot, sessionId, branch) {
  try {
    atomicWriteFileSync(shownMarkerPath(omcRoot, sessionId), `${JSON.stringify({ session_id: sessionId, branch, shown_at: new Date().toISOString() }, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}

function fullText(branch, note) {
  // Any case of the closing tag is neutralized, so the text cannot end the block early.
  const text = note.text.replace(/<\/branch-note/gi, '<\\/branch-note');
  return [
    OPEN_TAG,
    `Last turn on branch ${branch.replace(/[<>]/g, '_')} (saved ${note.updated_at}). Use it only if it matches the latest user request.`,
    untrustedEnvelopeAround(text, 'transcript-text'),
    CLOSE_TAG,
  ].join('\n');
}

/**
 * The SessionStart side. Returns a start block for fitStartBlocks ({ id, full, commit }), or null when nothing is offered. The block is
 * whole or not offered at all: the note of the current branch is offered once per session, to a startup or clear, when it is at most
 * MAX_AGE_MS old and was written by another session. Its commit() writes the once-per-session marker; the caller runs it only after the
 * final context carries the full block.
 *
 * @param {{directory: string, omcRoot: string, data: object, env?: object, now?: number}} input
 */
export function prepareBranchNote({ directory, omcRoot, data, env = process.env, now = Date.now() }) {
  const source = data?.source;
  const sessionId = data?.session_id || data?.sessionId || '';
  if (!handoffEnabled(env) || (source !== 'startup' && source !== 'clear')) return null;
  if (!SAFE_SESSION_ID_PATTERN.test(sessionId) || existsSync(shownMarkerPath(omcRoot, sessionId))) return null;
  const branch = currentBranch(directory);
  if (branch === null) return null;
  const note = readNote(branchNotePath(omcRoot, branch));
  if (note === null || note.branch !== branch || note.session_id === sessionId) return null;
  const age = now - Date.parse(note.updated_at);
  if (!Number.isFinite(age) || age < 0 || age > MAX_AGE_MS) return null;
  return {
    id: 'branch-note',
    full: fullText(branch, note),
    commit: () => commitShown(omcRoot, sessionId, branch),
  };
}
