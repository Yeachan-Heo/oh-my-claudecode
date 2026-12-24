#!/usr/bin/env node
// Lists the source files of the current directory for the learn-codebase skill, split into pages of 500 lines.
//   --manifest         a header (file counts and a token estimate) and the paths of the binary and empty files
//   --next [N]         the next N text files not yet recorded as read, with their pages, and the count still
//                      remaining (N defaults to 20 and is at most 100); this is what to resume from after a compaction
//   --done <path>      records that a text file has been read (kept under the OMC state root in a per-repository progress.json)
// Files are the git-tracked files when the directory is in a git repository; otherwise the tree is walked, skipping
// .git. Symbolic links and other non-regular files are not listed.

import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { basename, join, posix, relative, resolve, sep } from 'node:path';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';

hardenWindowsExeSearch();

const PAGE_LINES = 500;
const BINARY_PROBE_BYTES = 8000;
const DEFAULT_NEXT = 20;
const MAX_NEXT = 100;
// The progress file lives under the OMC state root of the directory the script runs in, and is namespaced by the
// repository root, so a subdirectory resumes the same file while sibling repositories that share a workspace state
// root keep separate progress. OMC_STATE_DIR is honoured.
function repositoryRoot() {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', windowsHide: true });
  if (!r.error && r.status === 0 && r.stdout.trim()) return resolve(r.stdout.trim());
  return resolve(process.cwd());
}

function repositoryNamespace(root) {
  const name = basename(root).replace(/[^A-Za-z0-9_-]/g, '_') || 'repo';
  return `${name}-${createHash('sha256').update(root).digest('hex').slice(0, 16)}`;
}

const REPO_ROOT = repositoryRoot();
// The whole state root is left out of the walk: a workspace keeps its state in <workspace>/.omc, and its files are not sources.
const STATE_ROOT = resolve(await resolveOmcStateRoot(REPO_ROOT));
const PROGRESS_DIR = join(STATE_ROOT, 'learn-codebase', repositoryNamespace(REPO_ROOT));
const PROGRESS_FILE = join(PROGRESS_DIR, 'progress.json');
const USAGE = 'usage: list-sources.mjs --manifest | --next [N] | --done <path>';

function fail(message, status = 1) {
  process.stderr.write(`list-sources: ${message}\n`);
  process.exit(status);
}

function parseArgs(argv) {
  if (argv.length === 1 && argv[0] === '--manifest') return { action: 'manifest' };
  if (argv[0] === '--next' && argv.length <= 2) {
    const count = argv.length === 1 ? DEFAULT_NEXT : Number(argv[1]);
    if (!Number.isInteger(count) || count < 1 || count > MAX_NEXT) return null;
    return { action: 'next', count };
  }
  if (argv.length === 2 && argv[0] === '--done') return { action: 'done', path: argv[1] };
  return null;
}

function normalizePath(value) {
  const text = String(value);
  return posix.normalize(sep === '\\' ? text.replaceAll('\\', '/') : text).replace(/^\.\//, '');
}

function isGitCheckout() {
  const r = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (r.error) throw new Error(`git rev-parse failed: ${r.error.message}`);
  if (r.status === 0) {
    const inside = r.stdout.trim();
    if (inside === 'true') return true;
    if (inside === 'false') return false;
  }
  const detail = String(r.stderr || r.stdout || '').trim().split(/\r?\n/).find(Boolean) || '';
  if (/not a git repository/i.test(detail)) return false;
  throw new Error(`git rev-parse failed${detail ? `: ${detail}` : ` with exit code ${r.status}`}`);
}

function gitFiles() {
  const r = spawnSync('git', ['ls-files', '-z', '--full-name'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (r.error) throw new Error(`git ls-files failed: ${r.error.message}`);
  if (r.status !== 0) {
    const detail = String(r.stderr || r.stdout || '').trim().split(/\r?\n/).find(Boolean);
    throw new Error(`git ls-files failed${detail ? `: ${detail}` : ` with exit code ${r.status}`}`);
  }
  return r.stdout.split('\0').filter(Boolean).map(normalizePath);
}

function walkFiles(dir = '', out = []) {
  const fullDir = dir ? join(REPO_ROOT, dir) : REPO_ROOT;
  for (const entry of readdirSync(fullDir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (resolve(REPO_ROOT, rel) === STATE_ROOT) continue;
    if (entry.isDirectory()) walkFiles(rel, out);
    else out.push(rel);
  }
  return out;
}

function listFiles() {
  return (isGitCheckout() ? gitFiles() : walkFiles()).sort();
}

function countLines(buf) {
  let lines = 0;
  for (let i = 0; i < buf.length; i += 1) if (buf[i] === 0x0a) lines += 1;
  return buf.length > 0 && buf[buf.length - 1] !== 0x0a ? lines + 1 : lines;
}

function pagesOf(lines) {
  const pages = [];
  for (let first = 1; first <= lines; first += PAGE_LINES) {
    pages.push([first, Math.min(first + PAGE_LINES - 1, lines)]);
  }
  return pages;
}

function hasNulInProbe(rel, size) {
  const fd = openSync(join(REPO_ROOT, rel), 'r');
  try {
    const probe = Buffer.alloc(Math.min(BINARY_PROBE_BYTES, size));
    const read = readSync(fd, probe, 0, probe.length, 0);
    return probe.subarray(0, read).includes(0);
  } finally {
    closeSync(fd);
  }
}

// Returns null for anything that is not a regular file (directories, symbolic links, submodules) and for a tracked
// path that is gone from the working tree.
function describeFile(rel) {
  const fullPath = join(REPO_ROOT, rel);
  let st;
  try {
    st = lstatSync(fullPath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!st.isFile()) return null;
  const bytes = st.size;
  if (bytes === 0) return { path: rel, kind: 'empty', bytes, lines: 0, pages: [] };
  if (hasNulInProbe(rel, bytes)) return { path: rel, kind: 'binary', bytes, lines: null, pages: [] };
  const lines = countLines(readFileSync(fullPath));
  return { path: rel, kind: 'text', bytes, lines, pages: pagesOf(lines) };
}

function manifest() {
  const files = listFiles().map(describeFile).filter(Boolean);
  const text = files.filter((f) => f.kind === 'text');
  const bytesText = text.reduce((sum, f) => sum + f.bytes, 0);
  return {
    header: {
      files_text: text.length,
      files_binary: files.filter((f) => f.kind === 'binary').length,
      files_empty: files.filter((f) => f.kind === 'empty').length,
      bytes_text: bytesText,
      tokens_estimate: Math.ceil(bytesText / 4),
      page_lines: PAGE_LINES,
    },
    binary: files.filter((f) => f.kind === 'binary').map((f) => f.path),
    empty: files.filter((f) => f.kind === 'empty').map((f) => f.path),
  };
}

function readProgress() {
  if (!existsSync(PROGRESS_FILE)) return { done: [] };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(PROGRESS_FILE, 'utf8'));
  } catch (error) {
    throw new Error(`progress file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || !Array.isArray(parsed.done)) throw new Error(`${PROGRESS_FILE} has no "done" array`);
  return parsed;
}

function writeProgress(progress) {
  mkdirSync(PROGRESS_DIR, { recursive: true });
  writeFileSync(PROGRESS_FILE, `${JSON.stringify(progress, null, 2)}\n`);
}

function markDone(path) {
  const files = listFiles();
  const direct = normalizePath(path);
  let rel = direct;
  if (!files.includes(rel)) {
    const fromCwd = normalizePath(relative(REPO_ROOT, resolve(process.cwd(), path)));
    if (files.includes(fromCwd)) rel = fromCwd;
  }
  const listed = files.includes(rel) ? describeFile(rel) : null;
  if (!listed || listed.kind !== 'text') throw new Error(`not a text file in the manifest: ${path}`);
  const progress = readProgress();
  progress.done = [...new Set([...progress.done, rel])].sort();
  writeProgress(progress);
  return { done: rel, read: progress.done.length };
}

function next(count) {
  const text = listFiles().map(describeFile).filter((f) => f?.kind === 'text');
  const done = new Set(readProgress().done);
  const unread = text.filter((f) => !done.has(f.path));
  return {
    files_text: text.length,
    read: text.length - unread.length,
    remaining: unread.length,
    next: unread.slice(0, count).map(({ path, lines, pages }) => ({ path, lines, pages })),
  };
}

const args = parseArgs(process.argv.slice(2));
if (!args) fail(USAGE, 2);

let output;
try {
  if (args.action === 'manifest') output = manifest();
  else if (args.action === 'done') output = markDone(args.path);
  else output = next(args.count);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
process.stdout.write(`${JSON.stringify(output)}\n`);
