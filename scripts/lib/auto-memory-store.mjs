// Store of the autonomous project memory (OMC_AUTO_MEMORY=1). One directory per project holds the extracts of earlier
// sessions (raw/), the summary that the session start reads (memory_summary.md, MEMORY.md), skill drafts (skills/) and the
// registry of the sessions read so far (jobs.json).
// Directory rule: <omcRoot>/auto-memory/<name>-<sha256(realpath) first 16 hex characters>/ for every project directory. The
// hash keeps two projects that share one omcRoot apart, for example the sibling repositories of a workspace.
// projectMemoryRootOf follows resolveProjectMemoryRoot (src/hooks/project-memory/root.ts): a git or workspace directory keeps
// its own path, any other directory uses the nearest project marker, or itself when there is none.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getOmcConfigDir } from './config-dir.mjs';
import { withStateFileLockSync } from './state-lock.mjs';
import { memorySwitch } from './memory-switch.cjs';
import { resolveOmcStateRoot } from './state-root.mjs';
import { memoryOmcRoot, memoryProjectRootOf } from './memory-root.mjs';
import { offRecordEverSync } from './off-record-gate.mjs';
import { upsertExtract } from './observation-store.mjs';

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

// The project of the autonomous memory: its store, its day mark, its lease and its consent. A git checkout, its linked worktrees and its
// subdirectories are one project, named by the primary checkout (the parent of the common git directory). The files are read without
// spawning git. Outside git the project is projectMemoryRootOf(cwd). Under OMC_MEMORY=1 storeLocationOf places the store by the memory
// location of the directory instead; the consent stays keyed by this project.
export function autoMemoryProjectOf(cwd) {
  const start = resolve(cwd);
  for (let current = start; ;) {
    const entry = join(current, '.git');
    if (existsSync(entry)) return primaryCheckoutOf(entry, current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return projectMemoryRootOf(start);
}

function primaryCheckoutOf(entry, checkout) {
  try {
    let gitDir = entry;
    if (statSync(entry).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(entry, 'utf8'));
      if (!pointer) return checkout;
      gitDir = resolve(checkout, pointer[1].trim());
      // A linked worktree names the common git directory in the commondir file of its own git directory.
      try {
        gitDir = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim());
      } catch {
        // Not a linked worktree: the git directory is the one the pointer names.
      }
    }
    return basename(gitDir) === '.git' ? dirname(gitDir) : checkout;
  } catch {
    return checkout;
  }
}

// The name of a project directory: its basename and a hash of the given path text, so two projects with one name stay apart.
function nameFrom(project, hashed) {
  const hash = createHash('sha256').update(hashed).digest('hex').slice(0, 16);
  return `${basename(resolve(project)).replace(/[^A-Za-z0-9_-]/g, '_')}-${hash}`;
}

// The name of a project directory: hashed by its real path.
function projectNameOf(project) {
  return nameFrom(project, realPathOf(project));
}

// The name a project directory had while it lived at `oldPath`. The old path may be gone or a link to the new folder, so its real path
// cannot be used: the name hashes the path text, which is what projectNameOf hashes for a path that is its own real path.
export function movedProjectName(oldPath) {
  return nameFrom(oldPath, resolve(oldPath));
}

// The store of a project: <omcRoot>/auto-memory/<name>. `project` is a result of autoMemoryProjectOf.
export function autoMemoryDir(omcRoot, project) {
  return join(omcRoot, 'auto-memory', projectNameOf(project));
}

// The store of the autonomous memory of `directory`, with the project root (`root`) its transcripts and skill drafts belong to: one
// place for all three. Without OMC_MEMORY=1 the project is the one of the autonomous memory (autoMemoryProjectOf) and `root` the project of
// projectMemoryRootOf. With OMC_MEMORY=1 both are the memory location the memory tools use (memoryProjectRootOf, memoryOmcRoot), so a linked
// worktree shares the store of its repository and a folder that is no repository has its own. Null when that location is refused.
// `legacyDir` is the store the earlier versions kept under the home state root, when it still exists under OMC_MEMORY=1: view and clear
// name it, and it is never read or removed.
export async function storeLocationOf(directory, env = process.env) {
  if (!memorySwitch('memory', env)) {
    const projectRoot = autoMemoryProjectOf(directory);
    const omcRoot = await resolveOmcStateRoot(projectRoot);
    return { root: projectMemoryRootOf(directory), omcRoot, dir: autoMemoryDir(omcRoot, projectRoot), legacyDir: null };
  }
  const root = memoryProjectRootOf(directory);
  if (root === null) return null;
  const omcRoot = await memoryOmcRoot(directory);
  if (omcRoot === null) return null;
  const dir = autoMemoryDir(omcRoot, root);
  return { root, omcRoot, dir, legacyDir: await earlierStoreOf(directory, dir) };
}

// The store the earlier versions wrote for `directory`: the one under the state root of its autonomous-memory project, when it is not `dir`
// and it exists.
async function earlierStoreOf(directory, dir) {
  const projectRoot = autoMemoryProjectOf(directory);
  const legacy = autoMemoryDir(await resolveOmcStateRoot(projectRoot), projectRoot);
  return legacy !== dir && existsSync(legacy) ? legacy : null;
}

// The consent to the autonomous memory, one entry per project: { "<project name>": true } in <Claude config dir>/.omc/auto-memory-consent.json.
// Only `consent on` (the user's yes in omc-setup) and `omc memory relocate` (for a moved project) write true; `consent off` writes false.
// A missing entry and a false one both mean no consent, and a false entry keeps the name from taking the consent of a moved project.
const CONSENT_FILE = 'auto-memory-consent.json';
const consentFile = () => join(getOmcConfigDir(), CONSENT_FILE);

function readConsent() {
  try {
    const value = JSON.parse(readFileSync(consentFile(), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function writeConsent(entries) {
  atomicWriteFileSync(consentFile(), `${JSON.stringify(entries, null, 2)}\n`);
}

// Reads and changes the consent entries under the lock of their file: `change` edits them and returns true when they must be written.
// A lock that is not taken is an error, so a caller never reports a consent that was not saved.
function updateConsent(change) {
  mkdirSync(dirname(consentFile()), { recursive: true });
  const result = withStateFileLockSync(consentFile(), () => {
    const entries = readConsent();
    if (!change(entries)) return false;
    writeConsent(entries);
    return true;
  });
  if (!result.acquired) throw new Error(`Auto memory consent is locked: ${consentFile()}`);
  return result.value;
}

export function setConsent(cwd, on) {
  const name = projectNameOf(autoMemoryProjectOf(cwd));
  updateConsent((entries) => {
    entries[name] = on === true;
    return true;
  });
}

// Gives the consent of a moved project to its new name: the project at `oldPath` had consent and the new name has no entry yet (true or
// false). The old entry stays. Returns whether the new name got consent; with `dryRun` it returns the same answer and writes nothing.
export function carryConsent(oldPath, project, { dryRun = false } = {}) {
  const name = projectNameOf(project);
  const oldName = movedProjectName(oldPath);
  const carries = (entries) => entries[oldName] === true && !Object.hasOwn(entries, name);
  // Nothing to carry: no lock, no file. The answer is read again under the lock before anything is written.
  if (!carries(readConsent())) return false;
  if (dryRun) return true;
  return updateConsent((entries) => {
    if (!carries(entries)) return false;
    entries[name] = true;
    return true;
  });
}

// The switch of the autonomous memory for the project of `cwd`. OMC_AUTO_MEMORY=0 or false turns it off for every project. OMC_AUTO_MEMORY=1
// turns it on for every project (an explicit setting of the environment, not an answer for one project). Without the variable it is on
// only for a project the user said yes to. Without either nothing starts and no transcript is read.
export function autoMemoryEnabled(env = process.env, cwd = process.cwd()) {
  if (env.OMC_AUTO_MEMORY === '0' || env.OMC_AUTO_MEMORY === 'false') return false;
  if (env.OMC_AUTO_MEMORY === '1') return true;
  return readConsent()[projectNameOf(autoMemoryProjectOf(cwd))] === true;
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

// True when the index of the summary (MEMORY.md, one `- <session>: ` line per session) names a session that was ever off-record: the summary then
// holds that session's text. False when there is no index.
export function summaryNamesOffRecord(dir, env = process.env) {
  let text;
  try {
    text = readFileSync(join(dir, 'MEMORY.md'), 'utf8');
  } catch {
    return false;
  }
  return text.split('\n').some((line) => {
    const sid = /^- (.+?): /.exec(line)?.[1];
    return sid !== undefined && offRecordEverSync(sid, env);
  });
}

// The summary text of the store, or '' when there is none, or when it names an off-record session (see summaryNamesOffRecord): the session start
// reads it, so it must not carry that session's text until the next rebuild writes the summary again.
export function readSummary(dir) {
  if (summaryNamesOffRecord(dir)) return '';
  try {
    return readFileSync(join(dir, 'memory_summary.md'), 'utf8').trim();
  } catch {
    return '';
  }
}

// Registry of the sessions read so far: { [sessionId]: { mtimeMs, state, at, cwd } }. The optional cwd is the working directory the session ran in,
// kept so that its extract can still be summarized once its transcript is gone (see auto-memory.mjs). The observer's sessions also keep `owner`
// ('observer'), their directories `cwds` and `dirsAt` (the transcript time they were read at), see gateObserverSessions. A missing or damaged file is an empty registry.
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

// Imports the extracts of the store (raw/<session>.md) into the session records of the events database: one extract per session, with the
// session's working directory as its checkout (the registry keeps it). The raw files are read before the transaction, so the write lock is held
// for the writes only. A session that was ever off-record is skipped before it is read and again before it is written (see off-record-gate.mjs).
// The raw files stay. The import is repeatable: a second run over the same files changes nothing. Returns the number of records written or changed.
// A database error throws; the next run imports again.
export function importExtracts(db, dir, env = process.env) {
  const rawDir = join(dir, 'raw');
  if (!existsSync(rawDir)) return 0;
  const jobs = readJobs(dir);
  const extracts = [];
  for (const name of readdirSync(rawDir).sort()) {
    if (!name.endsWith('.md')) continue;
    const session = name.slice(0, -'.md'.length);
    if (!SESSION_ID_PATTERN.test(session) || offRecordEverSync(session, env)) continue;
    const file = join(rawDir, name);
    extracts.push({
      session,
      ts: Math.trunc(statSync(file).mtimeMs),
      checkout: typeof jobs[session]?.cwd === 'string' ? jobs[session].cwd : '',
      text: readFileSync(file, 'utf8'),
    });
  }
  let changed = 0;
  db.transaction(() => {
    for (const { session, ts, checkout, text } of extracts) {
      // Checked again just before the write: a session switched off-record while the files were read is not stored.
      if (offRecordEverSync(session, env)) continue;
      if (upsertExtract(db, session, ts, checkout, text)) changed += 1;
    }
  })();
  return changed;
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
