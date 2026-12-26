// Store of the autonomous project memory (OMC_AUTO_MEMORY=1). One directory per project holds the extracts of earlier
// sessions (raw/), the summary that the session start reads (memory_summary.md, MEMORY.md), skill drafts (skills/) and the
// registry of the sessions read so far (jobs.json).
// Directory rule: <omcRoot>/auto-memory/<name>-<sha256(realpath) first 16 hex characters>/ for every project directory. The
// hash keeps two projects that share one omcRoot apart, for example the sibling repositories of a workspace.
// projectMemoryRootOf follows resolveProjectMemoryRoot (src/hooks/project-memory/root.ts): a git or workspace directory keeps
// its own path, any other directory uses the nearest project marker, or itself when there is none.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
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
  const hash = createHash('sha256').update(realPathOf(memoryRoot)).digest('hex').slice(0, 16);
  return join(omcRoot, 'auto-memory', `${basename(resolve(memoryRoot)).replace(/[^A-Za-z0-9_-]/g, '_')}-${hash}`);
}

// The switch of the autonomous memory: OMC_AUTO_MEMORY=1, or `autoMemory: true` in the user's .omc-config.json (omc-setup writes it
// after the user says yes). Without either nothing starts and no transcript is read.
export function autoMemoryEnabled(env = process.env) {
  if (env.OMC_AUTO_MEMORY === '1') return true;
  try {
    const configDir = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    return JSON.parse(readFileSync(join(configDir, '.omc-config.json'), 'utf8').replace(/^\uFEFF/, '')).autoMemory === true;
  } catch {
    return false;
  }
}

// The local calendar day of `now` as YYYY-MM-DD. A session start runs the rebuild at most once per day and project.
function localDay(now) {
  const date = new Date(now);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

const LAST_START = 'last-start.json';

export function startedToday(dir, now = Date.now()) {
  try {
    return JSON.parse(readFileSync(join(dir, LAST_START), 'utf8')).day === localDay(now);
  } catch {
    return false;
  }
}

export function markStartedToday(dir, now = Date.now()) {
  atomicWriteFileSync(join(dir, LAST_START), `${JSON.stringify({ day: localDay(now) })}\n`);
}

// The number of skill drafts of the store that wait for approval (skills/*.md). They are inactive until promoted.
export function draftCount(dir) {
  try {
    return readdirSync(join(dir, 'skills')).filter((name) => name.endsWith('.md')).length;
  } catch {
    return 0;
  }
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

// Writes the registry, merged by session id with the file as it is now: a session that another rebuild registered meanwhile
// keeps its entry, and the sessions of this rebuild take their new entries.
export function writeJobs(dir, jobs) {
  atomicWriteFileSync(join(dir, 'jobs.json'), `${JSON.stringify({ ...readJobs(dir), ...jobs }, null, 2)}\n`);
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

// A lock that is older than this was left by a process that died while it held the lock.
const LOCK_STALE_MS = 10 * 1000;

// Takes over a stale lock. The lock is renamed before it is removed: a rename is atomic, so of two callers that judged the same
// lock stale, one moves it and the other finds no lock (ENOENT). When the moved lock is fresh after all (its holder took it
// between the judgement and the rename), it is put back and the caller gets no lock. Returns true when the stale lock is gone.
function takeOverStaleLock(lock) {
  const grave = `${lock}.${randomUUID()}`;
  renameSync(lock, grave);
  if (Date.now() - statSync(grave).mtimeMs >= LOCK_STALE_MS) {
    rmdirSync(grave);
    return true;
  }
  try {
    renameSync(grave, lock);
  } catch {
    // Another caller created the lock in the meantime: the moved directory is empty and has no owner left to use it.
    try { rmdirSync(grave); } catch { /* already gone */ }
  }
  return false;
}

// Runs `decide` while holding the lock of the lease file. The lock is a directory: mkdir is atomic, so one caller at a time
// reads and writes the lease. A caller that finds the lock held gets null and decides nothing.
function withLeaseLock(dir, decide) {
  const lock = join(dir, 'lease.lock');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      mkdirSync(lock);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs < LOCK_STALE_MS) return null;
        if (!takeOverStaleLock(lock)) return null;
      } catch (staleError) {
        if (staleError.code !== 'ENOENT') throw staleError;
      }
      continue;
    }
    try {
      return decide();
    } finally {
      // The lock may already be gone when a stale takeover by another caller removed it: that is not an error here.
      try {
        rmdirSync(lock);
      } catch (releaseError) {
        if (releaseError.code !== 'ENOENT') throw releaseError;
      }
    }
  }
  return null;
}

// Writes the lease atomically: a reader sees the old lease or the new one, never a partly written file.
function writeLease(file, owner, expiresAt) {
  atomicWriteFileSync(file, `${JSON.stringify({ owner, expiresAt })}\n`);
}

// Takes the lease of the store for LEASE_TTL_MS and returns true. Returns false while another owner holds a lease that is not
// past its term, and while another caller holds the lock of the lease file. A lease past its term, or one that cannot be read,
// is taken over.
export function acquireLease(dir, owner, now = Date.now()) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'lease.json');
  return withLeaseLock(dir, () => {
    const current = readLease(file);
    if (current && current.owner !== owner && current.expiresAt > now) return false;
    writeLease(file, owner, now + LEASE_TTL_MS);
    return true;
  }) === true;
}

// Gives the term of the lease of `owner` a new LEASE_TTL_MS, so a long rebuild keeps the store. Returns false when the lease is
// not this owner's (it expired and was taken over) or when the lock is held: the caller then goes on without renewing.
export function renewLease(dir, owner, now = Date.now()) {
  const file = join(dir, 'lease.json');
  return withLeaseLock(dir, () => {
    if (readLease(file)?.owner !== owner) return false;
    writeLease(file, owner, now + LEASE_TTL_MS);
    return true;
  }) === true;
}

// Gives the lease up; a lease of another owner stays.
export function releaseLease(dir, owner) {
  const file = join(dir, 'lease.json');
  withLeaseLock(dir, () => {
    if (readLease(file)?.owner !== owner) return;
    try {
      unlinkSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  });
}

// Cuts text to max characters at a line boundary (the text after the last line break that fits).
export function cutAtLine(text, max = SUMMARY_CHARS) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastBreak = cut.lastIndexOf('\n');
  return (lastBreak > 0 ? cut.slice(0, lastBreak) : cut).trimEnd();
}
