// Working-directory layout for the SessionStart context: a bounded, newest-first listing. The scan is breadth-first, so the
// shallow directories get the entry budget first, and it stops at the deadline checked before each directory.
import { lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { listGitFiles } from './bounded-git-timeout.mjs';
import { cleanHostText } from './context-text-sanitize.mjs';

const MAX_DEPTH = 3;
const MAX_ENTRIES = 200;
const MAX_PER_DIRECTORY = 12;
const GIT_LIST_TIMEOUT_MS = 300;
const FULL_CHARS = 700;
// Room for the tags and the header lines; the entry lines fill the rest.
const FULL_CHROME_CHARS = 120;
const NAME_CHARS = 120;
const SHORT_NAMES_CHARS = 150;
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'target', 'vendor']);

function skippedDirectory(name) {
  return name.startsWith('.') || SKIPPED_DIRECTORIES.has(name);
}

// The files git lists under the directory, as Map<relative directory, Set<name>>, down to MAX_DEPTH.
// Returns null when git cannot list the directory, which selects the readdir listing.
function gitIndex(directory) {
  let files;
  try {
    files = listGitFiles(directory, GIT_LIST_TIMEOUT_MS);
  } catch {
    return null;
  }
  const index = new Map();
  for (const file of files) {
    const segments = file.split('/');
    let dir = '';
    for (let i = 0; i < Math.min(segments.length, MAX_DEPTH); i++) {
      const name = segments[i];
      if (i < segments.length - 1 && skippedDirectory(name)) break;
      let names = index.get(dir);
      if (!names) index.set(dir, (names = new Set()));
      names.add(name);
      dir = dir ? `${dir}/${name}` : name;
    }
  }
  return index;
}

function listNames(node, index) {
  if (index) return [...(index.get(node.rel) ?? [])];
  try {
    return readdirSync(node.abs);
  } catch {
    return [];
  }
}

function statOrNull(path) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function formatAge(ageMs) {
  const minutes = Math.max(0, Math.floor(ageMs / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function formatSize(bytes) {
  return bytes < 1024 ? `${bytes}B` : `${Math.round(bytes / 1024)}K`;
}

function newestFirst(a, b) {
  return b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

// Scans the directory and returns { full, short } or null when nothing was listed. `deadlineMs` is the scan budget from now;
// `skipPaths` are paths to leave out, relative to `directory` or absolute.
export function buildWorkspaceTree(directory, { deadlineMs = 400, skipPaths = [] } = {}) {
  const now = Date.now();
  const deadline = now + deadlineMs;
  if (now >= deadline) return null;

  const skip = new Set(skipPaths.map((path) => resolve(directory, path)));
  const index = gitIndex(directory);
  const root = { name: '', abs: directory, rel: '', depth: 0, dir: true, children: [], more: 0 };
  const queue = [root];
  const listed = [];
  let cut = false;

  for (let q = 0; q < queue.length; q++) {
    if (Date.now() >= deadline) {
      cut = true;
      break;
    }
    const node = queue[q];
    const candidates = [];
    for (const name of listNames(node, index)) {
      const abs = join(node.abs, name);
      if (skip.has(abs)) continue;
      const stats = statOrNull(abs);
      if (!stats || !(stats.isDirectory() || stats.isFile())) continue;
      const dir = stats.isDirectory();
      if (dir && skippedDirectory(name)) continue;
      candidates.push({
        name,
        abs,
        rel: node.rel ? `${node.rel}/${name}` : name,
        dir,
        depth: node.depth + 1,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        children: [],
        more: 0,
      });
    }
    candidates.sort(newestFirst);
    for (const child of candidates) {
      if (listed.length >= MAX_ENTRIES || node.children.length >= MAX_PER_DIRECTORY) {
        node.more++;
        continue;
      }
      node.children.push(child);
      listed.push(child);
      if (child.dir && child.depth < MAX_DEPTH) queue.push(child);
    }
  }

  if (listed.length === 0) return null;

  const lines = [];
  collectLines(root, '', lines, now);
  const bodyBudget = FULL_CHARS - FULL_CHROME_CHARS;
  const order = lines.map((_, i) => i).sort((a, b) => lines[b].mtimeMs - lines[a].mtimeMs || a - b);
  const kept = new Set();
  let used = 0;
  for (const i of order) {
    const cost = lines[i].text.length + 1;
    if (used + cost > bodyBudget) break;
    used += cost;
    kept.add(i);
  }
  const omitted = lines.length - kept.size;
  const head = [];
  if (cut) head.push(`(scan cut at ${deadlineMs} ms)`);
  if (omitted > 0) head.push(`(${omitted} older lines omitted)`);
  const body = lines.filter((_, i) => kept.has(i)).map((line) => line.text);
  const full = ['<workspace-tree>', ...head, ...body, '</workspace-tree>'].join('\n');

  const newest = [...listed].sort(newestFirst).slice(0, 5).map((node) => node.rel);
  const short = `<workspace-tree>Newest: ${cleanHostText(newest.join(', '), SHORT_NAMES_CHARS)}</workspace-tree>`;
  return { full, short };
}

function collectLines(node, indent, lines, now) {
  for (const child of node.children) {
    const name = cleanHostText(child.name, NAME_CHARS);
    const age = formatAge(now - child.mtimeMs);
    if (child.dir) {
      lines.push({ text: `${indent}${name}/  ${age}`, mtimeMs: child.mtimeMs });
      collectLines(child, `${indent}  `, lines, now);
    } else {
      lines.push({ text: `${indent}${name}  ${formatSize(child.size)}  ${age}`, mtimeMs: child.mtimeMs });
    }
  }
  if (node.more > 0) lines.push({ text: `${indent}… ${node.more} more`, mtimeMs: -1 });
}
