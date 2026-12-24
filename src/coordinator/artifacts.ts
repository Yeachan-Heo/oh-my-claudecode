import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { appendCoordinatorEvent } from '../../scripts/lib/coordinator-events.mjs';
import { maskSecrets } from '../../scripts/lib/jev-mask.mjs';
import { findWorkspaceRoot, getOmcRoot, getProjectOmcDir, getWorktreeRoot } from '../lib/worktree-paths.js';
import { CoordinatorError } from './envelope.js';
import { readAllEvents } from './events.js';
import { entryOf } from './turns.js';

/**
 * Artifacts a session wrote: files under `artifacts` and `plans` of the OMC root of the session's worktree. The directory
 * is the one the session last reported (its events carry `cwd`), else the one it was started in, because a background
 * session may move into a worktree before it edits.
 */

export const ARTIFACT_DIRECTORIES = ['artifacts', 'plans'] as const;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_LISTED = 500;

function sessionCwd(key: string, fallback: string): string {
  const reported = readAllEvents(key).reverse().find((event) => typeof event.cwd === 'string' && event.cwd !== '');
  return typeof reported?.cwd === 'string' ? reported.cwd : fallback;
}

/**
 * OMC root (the directory holding artifacts and plans) of a session that runs in `dir`. In a repository it is the OMC root of
 * the worktree. Outside one it is the root getOmcRoot gives when OMC_STATE_DIR or a workspace marker applies, where the session
 * keeps its state; otherwise the directory is its own root, so another checkout's artifacts are never read in its place.
 */
export function omcRootOf(dir: string): string {
  const worktree = getWorktreeRoot(dir);
  if (worktree) return getOmcRoot(worktree);
  return (process.env.OMC_STATE_DIR || findWorkspaceRoot(dir)) ? getOmcRoot(dir) : getProjectOmcDir(dir);
}

function rootOf(key: string, fallback: string): string {
  const dir = sessionCwd(key, fallback);
  if (dir === '' || !existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new CoordinatorError('cwd_not_found', 'the directory of the session is not there, so its artifacts cannot be read');
  }
  return omcRootOf(dir);
}

// Symbolic links are skipped, not followed: a link to a file or a directory outside the root would list paths outside it.
function walk(root: string, relativeDir: string, out: Array<{ path: string; bytes: number }>): void {
  const dir = join(root, relativeDir);
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return;
  for (const name of readdirSync(dir)) {
    if (out.length >= MAX_LISTED) return;
    const rel = `${relativeDir}/${name}`;
    // lstat: symbolic links are neither directories nor files here, so they are skipped.
    const info = lstatSync(join(root, rel));
    if (info.isDirectory()) walk(root, rel, out);
    else if (info.isFile()) out.push({ path: rel, bytes: info.size });
  }
}

/** True when `child` is a strict descendant of `parent`; both are real paths. */
function isStrictlyInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Resolves a path under artifacts or plans of the OMC root (for delegate_execute too), or refuses it (path_not_allowed,
 * file_not_found). The real file must lie under the real directory the first segment names, and that directory under the real root.
 */
export function resolveArtifactFile(root: string, path: string): string {
  if (isAbsolute(path) || path.split(/[\\/]/).includes('..')) {
    throw new CoordinatorError('path_not_allowed', 'the path must be relative and may not climb with ..');
  }
  const [first] = path.split(/[\\/]/);
  if (!(ARTIFACT_DIRECTORIES as readonly string[]).includes(first)) {
    throw new CoordinatorError('path_not_allowed', `only ${ARTIFACT_DIRECTORIES.join(' and ')} can be read`);
  }
  const full = join(root, path);
  if (!existsSync(full)) throw new CoordinatorError('file_not_found', `no file ${path}`);
  const realRoot = realpathSync(root);
  const realDir = realpathSync(join(root, first));
  const realFile = realpathSync(full);
  if (!isStrictlyInside(realRoot, realDir) || !isStrictlyInside(realDir, realFile)) {
    throw new CoordinatorError('path_not_allowed', 'the file is outside the artifact directories');
  }
  return realFile;
}

export function readArtifacts(session: string, path: string | undefined): Record<string, unknown> {
  const entry = entryOf(session);
  const root = rootOf(entry.key, entry.cwd);
  if (path === undefined) {
    const files: Array<{ path: string; bytes: number }> = [];
    for (const dir of ARTIFACT_DIRECTORIES) walk(root, dir, files);
    return { files };
  }
  const file = resolveArtifactFile(root, path);
  const info = statSync(file);
  if (info.size > MAX_FILE_BYTES) throw new CoordinatorError('file_too_large', `${path} is larger than 256 KiB`);
  return { path, content: maskSecrets(readFileSync(file, 'utf8')) };
}

export function reportStatus(session: string, note: unknown): Record<string, unknown> {
  const entry = entryOf(session);
  if (typeof note !== 'string' || note.trim() === '') throw new CoordinatorError('note_required', 'note is required');
  appendCoordinatorEvent(entry.key, { type: 'status', session_id: entry.sessionId ?? entry.key, note: note.slice(0, 4000) });
  return { recorded: true, key: entry.key };
}
