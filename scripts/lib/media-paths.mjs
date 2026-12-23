/* global process */
/**
 * Media files named in a prompt, for the media understanding hook. A prompt names up to three existing regular files
 * with an audio or video extension. A file counts when it lies under the working directory, or when it is an absolute
 * path owned by the user. A symbolic link counts only when its target lies under the working directory or the home
 * directory. Anything else (a directory, a named pipe, a file of another user) is skipped.
 */

import { lstatSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import { isAbsolute, join, relative, sep } from 'path';

export const AUDIO_EXTENSIONS = ['mp3', 'wav', 'm4a', 'ogg', 'opus', 'flac', 'aac'];
export const VIDEO_EXTENSIONS = ['mp4', 'mov', 'webm', 'mkv', 'avi'];
export const MAX_MEDIA_PATHS = 3;

const LEADING_WRAP = /^[@("'`<[{]+/;
const UNC_PREFIX = /^[\\/]{2}/;
const TRAILING_WRAP = /[.,;:!?)\]}>'"`]+$/;

/** 'audio', 'video' or null, by the extension of the file name. */
export function mediaKind(name) {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  if (!extension) return null;
  if (AUDIO_EXTENSIONS.includes(extension)) return 'audio';
  if (VIDEO_EXTENSIONS.includes(extension)) return 'video';
  return null;
}

function realOrNull(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function within(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The accepted file as { path, size }, or null when the name does not point at a file the hook may read. */
function acceptFile(name, cwd, roots) {
  // UNC names (\\host\share, //host/share) would reach a remote host, so they are refused before any fs call.
  if (UNC_PREFIX.test(name)) return null;
  const path = isAbsolute(name) ? name : join(cwd, name);
  let link;
  let info;
  let real;
  try {
    link = lstatSync(path);
    real = realpathSync(path);
    info = statSync(real);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;
  const underProject = roots.project !== null && within(real, roots.project);
  if (link.isSymbolicLink()) {
    if (!underProject && !(roots.home !== null && within(real, roots.home))) return null;
  } else if (!underProject) {
    // Outside the working directory only an absolute name counts, so ../x cannot reach a file beside the project.
    if (!isAbsolute(name)) return null;
    const uid = process.getuid?.();
    if (uid !== undefined && info.uid !== uid) return null;
  }
  return { path, size: info.size };
}

/**
 * The media files of `prompt`, in the order they are named, at most MAX_MEDIA_PATHS. Each item is
 * { path, size, kind } with kind 'audio' or 'video'. `cwd` is the project directory the names are relative to.
 */
export function findMediaPaths(prompt, cwd) {
  const roots = { project: realOrNull(cwd), home: realOrNull(homedir()) };
  const found = [];
  const seen = new Set();
  for (const token of String(prompt ?? '').split(/\s+/)) {
    if (found.length >= MAX_MEDIA_PATHS) break;
    const name = token.replace(LEADING_WRAP, '').replace(TRAILING_WRAP, '');
    const kind = mediaKind(name);
    if (!kind || seen.has(name)) continue;
    seen.add(name);
    const file = acceptFile(name, cwd, roots);
    if (file) found.push({ ...file, kind });
  }
  return found;
}
