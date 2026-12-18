// Store of the autonomous project memory (OMC_AUTO_MEMORY=1). One directory per project holds the extracts of earlier
// sessions (raw/), the summary that the session start reads (memory_summary.md, MEMORY.md), skill drafts (skills/) and the
// registry of the sessions read so far (jobs.json).
// Directory rule: <omcRoot>/auto-memory/ for a directory inside a git repository (omcRoot is the repository's .omc);
// <omcRoot>/auto-memory/<name>-<sha256(realpath) first 16 hex characters>/ for a directory without git.
// projectMemoryRootOf follows resolveProjectMemoryRoot (src/hooks/project-memory/root.ts): a git or workspace directory keeps
// its own path, any other directory uses the nearest project marker, or itself when there is none.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';

export const SUMMARY_CHARS = 1500;
export const MAX_SESSIONS_PER_RUN = 8;
export const MIN_IDLE_MS = 12 * 60 * 60 * 1000;
export const MAX_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
export const LEASE_TTL_MS = 10 * 60 * 1000;
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// Same markers as PROJECT_MARKERS in src/hooks/rules-injector/constants.ts.
const PROJECT_MARKERS = ['.git', 'pyproject.toml', 'package.json', 'Cargo.toml', 'go.mod', '.venv'];

function hasAncestor(directory, name) {
  let current = resolve(directory);
  for (;;) {
    if (existsSync(join(current, name))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

export function realPathOf(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function projectMemoryRootOf(cwd) {
  const start = resolve(cwd);
  if (hasAncestor(start, '.git') || hasAncestor(start, '.omc-workspace')) return start;
  for (let current = start; ;) {
    if (PROJECT_MARKERS.some((marker) => existsSync(join(current, marker)))) return current;
    const parent = dirname(current);
    if (parent === current) return start;
    current = parent;
  }
}

export function autoMemoryDir(omcRoot, memoryRoot) {
  const base = join(omcRoot, 'auto-memory');
  if (hasAncestor(memoryRoot, '.git')) return base;
  const hash = createHash('sha256').update(realPathOf(memoryRoot)).digest('hex').slice(0, 16);
  return join(base, `${basename(resolve(memoryRoot)).replace(/[^A-Za-z0-9_-]/g, '_')}-${hash}`);
}

// The summary text of the store, or '' when there is none.
export function readSummary(dir) {
  try {
    return readFileSync(join(dir, 'memory_summary.md'), 'utf8').trim();
  } catch {
    return '';
  }
}

// Registry of the sessions read so far: { [sessionId]: { mtimeMs, state, at } }. A missing or damaged file is an empty registry.
export function readJobs(dir) {
  try {
    const value = JSON.parse(readFileSync(join(dir, 'jobs.json'), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export function writeJobs(dir, jobs) {
  atomicWriteFileSync(join(dir, 'jobs.json'), `${JSON.stringify(jobs, null, 2)}\n`);
}

// A new owner id for the lease of one process.
export function newLeaseOwner() {
  return `${process.pid}-${randomUUID()}`;
}

function readLease(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value.expiresAt === 'number' ? value : null;
  } catch {
    return null;
  }
}

// Takes the lease of the store for LEASE_TTL_MS and returns true, or returns false while another owner holds a lease that is
// not past its term. O_EXCL lets one of two simultaneous callers create the file; a lease past its term (or unreadable) is taken over.
export function acquireLease(dir, owner, now = Date.now()) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'lease.json');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(file, 'wx');
      try {
        writeSync(fd, `${JSON.stringify({ owner, expiresAt: now + LEASE_TTL_MS })}\n`);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const current = readLease(file);
    if (current && current.expiresAt > now) return false;
    try {
      unlinkSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return false;
}

// Gives the lease up; a lease of another owner stays.
export function releaseLease(dir, owner) {
  const file = join(dir, 'lease.json');
  if (readLease(file)?.owner !== owner) return;
  try {
    unlinkSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// Cuts text to max characters at a line boundary (the text after the last line break that fits).
export function cutAtLine(text, max = SUMMARY_CHARS) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastBreak = cut.lastIndexOf('\n');
  return (lastBreak > 0 ? cut.slice(0, lastBreak) : cut).trimEnd();
}
