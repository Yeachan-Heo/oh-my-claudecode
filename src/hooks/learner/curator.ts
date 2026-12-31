/**
 * Skill curator core for learned skills.
 *
 * Everything here is behind the switch OMC_SKILL_CURATOR=1 (default off). With the switch off, no usage is recorded.
 * State lives under the global OMC state directory, outside every skill directory, so the skill finder never sees it.
 */

import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'fs';
import { createHash } from 'crypto';
import { uptime } from 'os';
import { basename, dirname, join } from 'path';

import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import {
  ensureClaudeCodeUserSkillCompat,
  omcLearnedCompatName,
  removeClaudeCodeUserSkillCompat,
  removeEmptyOmcLearnedSourceDir,
} from '../../utils/user-skill-compat.js';

export type SkillSource = 'extracted' | 'promoted' | 'manual';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Number of recent session IDs kept per skill for the once-per-session usage count. */
const SESSION_IDS_LIMIT = 64;

/** Usage and policy record of one learned skill, keyed by its absolute path in usage.json. */
export interface SkillUsageRecord {
  /** Number of sessions in which the skill was injected. */
  injections: number;
  /** Epoch milliseconds of the first recorded injection. */
  firstSeen: number;
  /** Epoch milliseconds of the last injection, or null when never injected. */
  lastInjected: number | null;
  pinned: boolean;
  locked: boolean;
  adopted: boolean;
  state: 'active' | 'stale' | 'archived';
  /** Epoch milliseconds of the last `restore`. Idle time counts from it, so a restored skill gets a new 30-day window. */
  restoredAt?: number;
  /**
   * The most recent session IDs in which the skill was injected, newest last. The session cache expires after an hour,
   * so the usage count keeps its own record and a long session does not count twice.
   */
  sessionIds?: string[];
}

export type SkillUsageMap = Record<string, SkillUsageRecord>;

export function isSkillCuratorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_SKILL_CURATOR === '1';
}

export function skillCuratorPaths(): {
  root: string;
  usageFile: string;
  ledgerFile: string;
  stateFile: string;
  sessionsFile: string;
  archiveDir: string;
  backupsDir: string;
} {
  const root = getGlobalOmcStatePath('skill-curator');
  return {
    root,
    usageFile: join(root, 'usage.json'),
    ledgerFile: join(root, 'ledger.jsonl'),
    stateFile: join(root, 'state.json'),
    sessionsFile: join(root, 'sessions.json'),
    archiveDir: join(root, 'archive'),
    backupsDir: join(root, 'backups'),
  };
}

/** The usage map. A missing file is an empty map; a file that exists but does not parse throws, so no write can erase it. */
export function readSkillUsage(): SkillUsageMap {
  let text: string;
  try {
    text = readFileSync(skillCuratorPaths().usageFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`skill curator usage file is not a JSON object: ${skillCuratorPaths().usageFile}`);
  }
  return parsed as SkillUsageMap;
}

function writeSkillUsage(usage: SkillUsageMap): void {
  const { usageFile } = skillCuratorPaths();
  mkdirSync(dirname(usageFile), { recursive: true });
  atomicWriteJsonSync(usageFile, usage);
}

/**
 * One read-modify-write of usage.json under the file lock, so two hooks cannot drop each other's update.
 * Throws when the lock is not acquired or the existing file does not parse; nothing is written in that case.
 */
function updateUsage<T>(change: (usage: SkillUsageMap) => T): T {
  const { usageFile } = skillCuratorPaths();
  mkdirSync(dirname(usageFile), { recursive: true });
  return withFileLockSync(lockPathFor(usageFile), () => {
    const usage = readSkillUsage();
    const result = change(usage);
    writeSkillUsage(usage);
    return result;
  }, { timeoutMs: 2000 });
}

function newUsageRecord(now: number): SkillUsageRecord {
  return {
    injections: 0,
    firstSeen: now,
    lastInjected: null,
    pinned: false,
    locked: false,
    adopted: false,
    state: 'active',
  };
}

/**
 * The usage record of the file at a path. An archived record belongs to the file archived there, so a skill recreated
 * at that path starts without it.
 */
export function liveUsageRecord(record: SkillUsageRecord | undefined): SkillUsageRecord | undefined {
  return record?.state === 'archived' ? undefined : record;
}

/** Real path of a usage key, following symlinks, so a symlink alias and the real path name the same file. */
function canonicalUsagePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonicalUsagePath(parent), basename(path));
  }
}

/** Every usage key that names the file at path: the key itself and any key that is a symlink alias of it. */
function usageKeysForPath(usage: SkillUsageMap, path: string): string[] {
  const real = canonicalUsagePath(path);
  return Object.keys(usage).filter((key) => key === path || canonicalUsagePath(key) === real);
}

/** The live usage records that name the file at path, one per usage key. */
function liveUsageRecordsForPath(usage: SkillUsageMap, path: string): SkillUsageRecord[] {
  return usageKeysForPath(usage, path).flatMap((key) => liveUsageRecord(usage[key]) ?? []);
}

/**
 * Folds the live records of one file into one view: a flag holds when any record sets it, so a lock stored under a
 * symlink alias holds for the real path too. Returns a new object; the records themselves are not changed.
 */
function mergeLiveRecords(records: SkillUsageRecord[]): SkillUsageRecord | undefined {
  const [first, ...rest] = records;
  if (!first) return undefined;
  const merged: SkillUsageRecord = { ...first };
  for (const record of rest) {
    merged.pinned ||= record.pinned;
    merged.locked ||= record.locked;
    merged.adopted ||= record.adopted;
    merged.injections = Math.max(merged.injections, record.injections);
    if (record.lastInjected !== null && (merged.lastInjected === null || record.lastInjected > merged.lastInjected)) {
      merged.lastInjected = record.lastInjected;
    }
    if ((record.restoredAt ?? 0) > (merged.restoredAt ?? 0)) merged.restoredAt = record.restoredAt;
  }
  const sessionIds = records.flatMap((record) => record.sessionIds ?? []);
  if (sessionIds.length > 0) merged.sessionIds = [...new Set(sessionIds)];
  return merged;
}

/** The usage record of the file at path, as one view over its symlink aliases; undefined when no live record names it. */
export function usageRecordForPath(usage: SkillUsageMap, path: string): SkillUsageRecord | undefined {
  return mergeLiveRecords(liveUsageRecordsForPath(usage, path));
}

/**
 * Counts one injection for each path once per session. Called by markSkillsInjected, and starts or continues the
 * observation run, so the idle clock has a start after the first injection. Without a session ID every call counts,
 * which keeps direct callers working.
 */
export function recordSkillUsage(paths: string[], now: number, sessionId?: string): void {
  if (paths.length === 0) return;
  noteObservation(now);
  updateUsage((usage) => {
    for (const path of paths) {
      const record = liveUsageRecord(usage[path]) ?? newUsageRecord(now);
      const sessionIds = record.sessionIds ?? [];
      if (sessionId !== undefined && sessionIds.includes(sessionId)) {
        // The count is once per session, but the skill was used just now: keep idle time and state current.
        record.lastInjected = now;
        record.state = 'active';
        usage[path] = record;
        continue;
      }
      record.injections += 1;
      record.lastInjected = now;
      record.state = 'active';
      if (sessionId !== undefined) record.sessionIds = [...sessionIds, sessionId].slice(-SESSION_IDS_LIMIT);
      usage[path] = record;
    }
  });
}

export interface CurationConfig {
  /** Idle days after which a skill is reported as stale. */
  staleDays: number;
  /** Idle days after which a skill in scope is archived. */
  archiveDays: number;
  /** Days after the file change before a never-injected skill can leave the active state. */
  graceDays: number;
}

export const DEFAULT_CURATION_CONFIG: CurationConfig = { staleDays: 14, archiveDays: 30, graceDays: 14 };

/** A learned skill file as the planner sees it. */
export interface CuratorSkill {
  path: string;
  scope: 'user' | 'project';
  source: SkillSource | null;
  mtimeMs: number;
}

export type CurationDecision = 'active' | 'stale' | 'archive' | 'skipped' | 'report';

export interface CurationEntry {
  path: string;
  decision: CurationDecision;
  idleDays: number;
  reason: string;
}

export interface CurationResult {
  archived: string[];
  stale: string[];
  /** Entries that could not be archived, with the reason. The rest of the pass still runs. */
  failed: Array<{ path: string; reason: string }>;
}

/**
 * Plans one curation pass. Pure: reads no file and writes nothing.
 * Scope: user skills with source extracted or promoted, and manual skills the user adopted. Project skills and
 * other manual skills are reported only. A pinned or locked skill is skipped. Idle time counts from the last
 * injection, or from the file change when the skill was never injected or written since that injection, and never
 * before trackingStartedAt (the start of the observation run) or the last restore. Usage is not recorded outside an
 * observation run, so older time is not idle time.
 */
export function planCuration(
  now: number,
  skills: CuratorSkill[],
  usage: SkillUsageMap,
  trackingStartedAt: number,
  config: CurationConfig = DEFAULT_CURATION_CONFIG,
): CurationEntry[] {
  return skills.map((skill): CurationEntry => {
    const record = usageRecordForPath(usage, skill.path);
    const lastUsed = record?.lastInjected ?? null;
    // A file written after the last injection is a new generation at this path; the old use must not archive it.
    const newGeneration = lastUsed === null || skill.mtimeMs > lastUsed;
    const idleFrom = Math.max(newGeneration ? skill.mtimeMs : lastUsed, record?.restoredAt ?? 0, trackingStartedAt);
    const idleDays = (now - idleFrom) / DAY_MS;
    const entry = (decision: CurationDecision, reason: string): CurationEntry => ({
      path: skill.path,
      decision,
      idleDays,
      reason,
    });

    if (skill.scope !== 'user') return entry('report', 'project skill is reported only');
    const curated = skill.source === 'extracted' || skill.source === 'promoted';
    if (!curated && !record?.adopted) return entry('report', 'manual skill is reported until adopted');
    if (record?.pinned) return entry('skipped', 'pinned');
    if (record?.locked) return entry('skipped', 'locked');
    if (newGeneration && now - skill.mtimeMs < config.graceDays * DAY_MS) {
      return entry('active', 'within the grace period after the file change');
    }
    if (idleDays >= config.archiveDays) return entry('archive', `idle for ${Math.floor(idleDays)} days`);
    if (idleDays >= config.staleDays) return entry('stale', `idle for ${Math.floor(idleDays)} days`);
    return entry('active', 'recently used');
  });
}

// ---------------------------------------------------------------------------
// Ledger and archive
// ---------------------------------------------------------------------------

/** One ledger row. `action` is archive, restore, purge, flag, or archive-rollback, which voids the archive row of a copy an archive moved back to its path. */
export interface LedgerRow {
  action: string;
  path: string;
  at: number;
  archive?: string;
  sha256?: string;
  flag?: 'pinned' | 'locked' | 'adopted';
  value?: boolean;
}

export function readLedger(): LedgerRow[] {
  let text: string;
  try {
    text = readFileSync(skillCuratorPaths().ledgerFile, 'utf8');
  } catch {
    return [];
  }
  // Appends are not atomic across processes: a torn final line must not hide the valid history before it.
  const rows: LedgerRow[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      rows.push(JSON.parse(line) as LedgerRow);
    } catch {
      // Skip the malformed record; the other rows stay readable.
    }
  }
  return rows;
}

function appendLedger(row: LedgerRow): void {
  const { ledgerFile } = skillCuratorPaths();
  mkdirSync(dirname(ledgerFile), { recursive: true });
  let prefix = '';
  try {
    const text = readFileSync(ledgerFile, 'utf8');
    // A torn last record has no newline: start the new one on a fresh line so it is not read as part of it.
    if (text.length > 0 && !text.endsWith('\n')) prefix = '\n';
  } catch {
    // No ledger yet.
  }
  appendFileSync(ledgerFile, `${prefix}${JSON.stringify(row)}\n`);
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Moves a file. Across devices, where rename refuses, the file is copied and the source removed. */
export function moveFile(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    copyFileSync(from, to);
    unlinkSync(from);
  }
}

/** Errors from linkSync that mean a hard link is not possible here: another device, or a filesystem without hard links (libuv reports FAT and exFAT as EISDIR). */
const NO_HARD_LINK_CODES = new Set(['EXDEV', 'EPERM', 'ENOSYS', 'ENOTSUP', 'EISDIR']);

/**
 * Moves a file without ever replacing an existing destination. A hard link is atomic and refuses an existing file. Where
 * a link is not possible, the destination is created exclusively before the copy, and the source is removed only after
 * the copy succeeds.
 */
function moveFileNoClobber(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  let linked = false;
  try {
    linkSync(from, to);
    linked = true;
  } catch (error) {
    if (!NO_HARD_LINK_CODES.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
  if (linked) {
    unlinkSync(from);
    return;
  }
  closeSync(openSync(to, 'wx'));
  try {
    copyFileSync(from, to);
  } catch (error) {
    unlinkSync(to);
    throw error;
  }
  unlinkSync(from);
}

export function archiveStamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

/** Archive file name: `<stamp>_<skill file name>`, with `-<n>` before the underscore when the stamp repeats. */
const ARCHIVE_NAME = /^\d{4}-\d{2}-\d{2}T[\d-]+Z(?:-\d+)?_(.+\.md)$/;

export function listArchived(): string[] {
  settleStagedPurgesBeforeLookup();
  const { archiveDir } = skillCuratorPaths();
  try {
    return readdirSync(archiveDir).filter((name) => ARCHIVE_NAME.test(name)).sort();
  } catch {
    return [];
  }
}

/**
 * The latest ledger row that archived the skill at this absolute path, whether or not it was restored since. Keyed by
 * the path, not by the archive file name: nested skills (`<name>/SKILL.md`) all share the basename SKILL.md.
 * A copy that a purge removed is skipped, so an older surviving copy stays reachable; a copy a restore consumed is
 * still returned, so the command can report that the skill already exists instead of claiming there is no archive.
 * A copy an archive rolled back is not on disk and has no restore row, so it is skipped as well.
 */
export function latestArchiveOf(path: string): { path: string; archive: string } | null {
  settleStagedPurgesBeforeLookup();
  const rows = readLedger();
  const consumedByRestore = new Set(rows.flatMap((row) =>
    row.action === 'restore' && row.archive !== undefined ? [row.archive] : []));
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (
      row.action === 'archive'
      && row.path === path
      && row.archive !== undefined
      && (existsSync(row.archive) || consumedByRestore.has(row.archive))
    ) {
      return { path: row.path, archive: row.archive };
    }
  }
  return null;
}

/** One lifecycle operation at a time: archive, restore, purge and flag changes share this lock. */
function withCuratorLock<T>(fn: () => T): T {
  const { root } = skillCuratorPaths();
  mkdirSync(root, { recursive: true });
  return withFileLockSync(lockPathFor(join(root, 'lifecycle')), fn, { timeoutMs: 2000 });
}

/** Runs skill creation under the same lock as archive/restore, so a new generation is never archived mid-write. */
export function withSkillLifecycleLock<T>(fn: () => T): T {
  return withCuratorLock(fn);
}

/** Moves an archived skill back to the path it was archived from. Never overwrites, and the move is retryable. */
export function restoreSkill(archive: string, path: string, now: number): void {
  withCuratorLock(() => {
    settleStagedPurges(archive);
    if (existsSync(path)) throw new Error(`already exists: ${path}`);
    moveFileNoClobber(archive, path);
    try {
      updateUsage((usage) => {
        const record = usage[path] ?? newUsageRecord(now);
        record.state = 'active';
        record.restoredAt = now;
        usage[path] = record;
      });
    } catch (error) {
      // A restore the usage file does not record would be archived again on the next pass, so the file goes back.
      try {
        moveFileNoClobber(path, archive);
      } catch {
        // The file stays restored; the caller still sees why the state update failed.
      }
      throw error;
    }
    const compatName = omcLearnedCompatName(path);
    if (compatName !== null) ensureClaudeCodeUserSkillCompat(compatName, path);
    appendLedger({ action: 'restore', path, archive, at: now });
  });
}

const PURGE_STAGE_SUFFIX = '.purging';

/**
 * Archive paths whose purge was staged under the suffix and not settled yet. Only regular files count, and only when the
 * name without the suffix is an archive name: a directory or a foreign file with the suffix is not a staged copy.
 */
function stagedPurgeArchives(): string[] {
  const { archiveDir } = skillCuratorPaths();
  try {
    return readdirSync(archiveDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(PURGE_STAGE_SUFFIX))
      .map((entry) => entry.name.slice(0, -PURGE_STAGE_SUFFIX.length))
      .filter((name) => ARCHIVE_NAME.test(name))
      .map((name) => join(archiveDir, name));
  } catch {
    return [];
  }
}

/**
 * Settles a purge that stopped after its archive was staged. The ledger decides: a purge row for the archive means the
 * purge was recorded, so the staged copy is removed. Without that row the staged copy goes back to the archive, unless
 * the archive name already holds a copy with the same bytes, which makes the staged copy a duplicate. Different bytes
 * under the same name are an error and nothing is overwritten.
 */
function settleStagedPurge(archive: string): void {
  const staged = `${archive}${PURGE_STAGE_SUFFIX}`;
  if (!existsSync(staged)) return;
  if (readLedger().some((row) => row.action === 'purge' && row.archive === archive)) {
    unlinkSync(staged);
    return;
  }
  if (existsSync(archive) && readFileSync(staged).equals(readFileSync(archive))) {
    unlinkSync(staged);
    return;
  }
  moveFileNoClobber(staged, archive);
}

/**
 * Settles every staged purge. Call under the lifecycle lock. An error stays with its own archive: the archive an operation
 * acts on (`target`) gets it, and any other staged copy that cannot be settled is left as it is.
 */
function settleStagedPurges(target?: string): void {
  for (const archive of stagedPurgeArchives()) {
    try {
      settleStagedPurge(archive);
    } catch (error) {
      if (archive === target) throw error;
    }
  }
}

/**
 * Settles staged purges before a lookup, so the copies a lookup sees are the ones on disk. The lock is taken only when a
 * purge is staged, so a plain lookup creates no lock file.
 */
function settleStagedPurgesBeforeLookup(): void {
  if (stagedPurgeArchives().length > 0) withCuratorLock(() => settleStagedPurges());
}

/** Removes an archived file for good. The only operation that deletes learned skill content. */
export function purgeArchived(archive: string, path: string, now: number): void {
  withCuratorLock(() => {
    settleStagedPurges(archive);
    // A purge already recorded for this archive has nothing left to delete, unless a file has come back under its name.
    if (!existsSync(archive) && readLedger().some((row) => row.action === 'purge' && row.archive === archive)) return;
    const sha256 = sha256Hex(readFileSync(archive));
    // The archive leaves its name until the purge is recorded, so a failed ledger write can put the file back.
    const staged = `${archive}${PURGE_STAGE_SUFFIX}`;
    renameSync(archive, staged);
    try {
      appendLedger({ action: 'purge', path, archive, sha256, at: now });
    } catch (error) {
      try {
        moveFileNoClobber(staged, archive);
      } catch {
        // The staged copy stays; the next purge of this archive settles it.
      }
      throw error;
    }
    unlinkSync(staged);
  });
}

/**
 * Moves a learned skill into the archive directory (outside every skill directory) and records it in the ledger.
 * Never deletes: the archive file keeps the exact bytes, and `restore` moves it back.
 */
export function archiveSkill(path: string, now: number, options: { requireIdle?: boolean; trackingStartedAt?: number } = {}): string {
  return withCuratorLock(() => {
    // Recheck the protection flags under the lifecycle lock: a pin or lock that lands after planning must win.
    const record = usageRecordForPath(readSkillUsage(), path);
    if (record?.pinned) throw new Error(`pinned skills are not archived: ${path}`);
    if (record?.locked) throw new Error(`locked skills are not archived: ${path}`);
    if (options.requireIdle) {
      // Recheck idle time under the same lock: an injection after planning keeps the skill active.
      const mtimeMs = statSync(path).mtimeMs;
      const lastUsed = record?.lastInjected ?? null;
      const newGeneration = lastUsed === null || mtimeMs > lastUsed;
      const idleFrom = Math.max(
        newGeneration ? mtimeMs : lastUsed,
        record?.restoredAt ?? 0,
        options.trackingStartedAt ?? 0,
      );
      if ((now - idleFrom) / DAY_MS < DEFAULT_CURATION_CONFIG.archiveDays) {
        throw new Error(`no longer idle for archive: ${path}`);
      }
    }
    const { archiveDir } = skillCuratorPaths();
    const sha256 = sha256Hex(readFileSync(path));
    mkdirSync(archiveDir, { recursive: true });
    // Names stay unique across ledger history, not only current files: a concurrent restore can free a name whose
    // ledger rows still map another source path to it.
    const used = new Set(readLedger().flatMap((row) => (row.archive === undefined ? [] : [row.archive])));
    let candidate = join(archiveDir, `${archiveStamp(now)}_${basename(path)}`);
    for (let suffix = 1; existsSync(candidate) || used.has(candidate); suffix += 1) {
      candidate = join(archiveDir, `${archiveStamp(now)}-${suffix}_${basename(path)}`);
    }
    moveFile(path, candidate);
    const compatName = omcLearnedCompatName(path);
    // The archive row is written first: once the file has left its path, a failure or interruption below leaves a copy
    // that restore can find.
    let ledgerWritten = false;
    const previous: { state?: SkillUsageRecord['state'] } = {};
    let usageUpdated = false;
    try {
      appendLedger({ action: 'archive', path, archive: candidate, sha256, at: now });
      ledgerWritten = true;
      // The compat entry is the Claude Code copy of the skill; left in place, the archived skill stays live there.
      if (compatName !== null) {
        removeClaudeCodeUserSkillCompat(compatName, path, candidate);
        removeEmptyOmcLearnedSourceDir(path);
      }
      updateUsage((usage) => {
        const record = usage[path];
        previous.state = record?.state;
        if (record) record.state = 'archived';
      });
      usageUpdated = true;
    } catch (error) {
      // A failed archive leaves the skill where it was: usage state, compat entry and file go back. A skill that a
      // concurrent learner recreated at that path is never overwritten; the archive copy is kept when the path is taken.
      const restoredState = previous.state;
      if (usageUpdated) {
        try {
          updateUsage((usage) => {
            const record = usage[path];
            if (record?.state === 'archived' && restoredState !== undefined) record.state = restoredState;
          });
        } catch {
          // Best-effort rollback; the original error is reported below.
        }
      }
      let restored = false;
      try {
        moveFileNoClobber(candidate, path);
        restored = true;
      } catch {
        // The path is occupied again: keep the archived copy and report the failure.
      }
      if (restored && compatName !== null) {
        try {
          ensureClaudeCodeUserSkillCompat(compatName, path);
        } catch {
          // Best-effort rollback; the original error is reported below.
        }
      }
      // The file is back at its path, so the archive row that was written is voided by an archive-rollback row. A copy left in the archive keeps
      // its row, so restore still finds it.
      if (restored && ledgerWritten) {
        try {
          appendLedger({ action: 'archive-rollback', path, archive: candidate, at: now });
        } catch {
          // Best-effort: the file is back at its path and the archive name stays reserved in the ledger.
        }
      }
      throw error;
    }
    return candidate;
  });
}

/** Applies a plan: archives the `archive` entries and updates the stale state of the others. */
export function applyCuration(entries: CurationEntry[], now: number, trackingStartedAt = 0): CurationResult {
  const result: CurationResult = { archived: [], stale: [], failed: [] };
  for (const entry of entries) {
    if (entry.decision === 'stale') result.stale.push(entry.path);
  }
  if (entries.some((entry) => entry.decision === 'stale' || entry.decision === 'active')) {
    updateUsage((usage) => {
      for (const entry of entries) {
        const current = usage[entry.path];
        // A missing file keeps its record as it is, archived or not; only a file still at its path gets a new state.
        if (!current || !existsSync(entry.path)) continue;
        const record = liveUsageRecord(current) ?? newUsageRecord(now);
        if (entry.decision === 'stale') record.state = 'stale';
        else if (entry.decision === 'active') record.state = 'active';
        usage[entry.path] = record;
      }
    });
  }
  for (const entry of entries) {
    if (entry.decision !== 'archive') continue;
    try {
      archiveSkill(entry.path, now, { requireIdle: true, trackingStartedAt });
      result.archived.push(entry.path);
    } catch (error) {
      result.failed.push({ path: entry.path, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

/** Sets a policy flag (pinned, locked, adopted) of a skill and records the change in the ledger. */
export function setSkillFlag(
  path: string,
  flag: 'pinned' | 'locked' | 'adopted',
  value: boolean,
  now: number,
): void {
  withCuratorLock(() => {
    const snapshot = {
      removed: [] as [string, SkillUsageRecord][],
      before: undefined as SkillUsageRecord | undefined,
      previous: false,
      createdJson: '',
    };
    updateUsage((usage) => {
      // One record per file: the live records of its symlink aliases fold into the record written under path.
      const record = mergeLiveRecords(liveUsageRecordsForPath(usage, path)) ?? newUsageRecord(now);
      snapshot.previous = record[flag];
      record[flag] = value;
      snapshot.before = usage[path];
      for (const key of usageKeysForPath(usage, path)) {
        if (key === path) continue;
        snapshot.removed.push([key, usage[key]]);
        delete usage[key];
      }
      usage[path] = record;
      snapshot.createdJson = JSON.stringify(record);
    });
    try {
      appendLedger({ action: 'flag', path, at: now, flag, value });
    } catch (error) {
      try {
        updateUsage((usage) => {
          const { removed, before, previous, createdJson } = snapshot;
          const record = usage[path];
          if (record && JSON.stringify(record) === createdJson) {
            // Nothing has touched the record since the change: the aliases and the record before it go back as they were.
            if (before) usage[path] = before;
            else delete usage[path];
            for (const [key, old] of removed) usage[key] = old;
          } else if (record) {
            // Only the flag this change set goes back; the rest of the record may have moved on.
            record[flag] = previous;
          }
        });
      } catch {
        // Best-effort rollback; the original error is reported below.
      }
      throw error;
    }
  });
}

export function isSkillLocked(path: string): boolean {
  return usageRecordForPath(readSkillUsage(), path)?.locked === true;
}

// ---------------------------------------------------------------------------
// Run schedule
// ---------------------------------------------------------------------------

/** A curation pass runs at most once in this interval. */
export const CURATION_INTERVAL_MS = 7 * DAY_MS;
/** The previous session must have started at least this long before the run, so a pass never starts during an active session. */
export const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;

export interface CuratorSchedule {
  /** Epoch milliseconds of the last curation pass, or null before the first observation. */
  lastRunAt: number | null;
  /** Epoch milliseconds of the most recent injection observation (a session start while the switch is on). */
  sessionStartAt: number | null;
  /**
   * Epoch milliseconds of a skill injection seen while the switch was off. Usage is not recorded then, so the
   * observation run is broken: the next session start with the switch on begins a new one.
   */
  activityWhileDisabledAt?: number | null;
  /**
   * Epoch milliseconds where the current observation run starts. Usage is recorded only while the switch is on, so a
   * run ends at a gap (see isObservationGap), and the next session start with the switch on begins a new one.
   */
  trackingStartedAt: number | null;
}

export interface CuratorSessions {
  /** Open sessions keyed by session id, mapped to their start epoch ms. A session leaves on SessionEnd. */
  active: Record<string, number>;
  /** Session ends that arrived before their SessionStart child registered them; consumed on start. */
  ended: Record<string, number>;
  /** Boot identity of the host that wrote the active map; sessions from an earlier boot cannot still be alive. */
  bootId?: string;
  /** Host boot time estimate (epoch ms), used when the platform exposes no stable boot id. */
  bootTimeMs?: number;
}

function readSessionTimes(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const entries = Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]));
  return Object.fromEntries(entries);
}

const BOOT_TIME_TOLERANCE_MS = 10_000;

/** Boot identity of the running host. `/proc` gives an exact id on Linux; os.uptime() approximates it elsewhere. */
function currentBoot(): { bootId?: string; bootTimeMs: number } {
  let bootId: string | undefined;
  try {
    const id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (id) bootId = id;
  } catch {
    // Not Linux, or the kernel does not expose a boot id.
  }
  return { bootId, bootTimeMs: Date.now() - Math.round(uptime() * 1000) };
}

/** True/false when the stored boot can be compared; null when the file predates boot metadata. */
function sameBoot(
  sessions: Partial<CuratorSessions>,
  boot: { bootId?: string; bootTimeMs: number },
): boolean | null {
  if (sessions.bootId && boot.bootId) return sessions.bootId === boot.bootId;
  if (typeof sessions.bootTimeMs === 'number') {
    return Math.abs(sessions.bootTimeMs - boot.bootTimeMs) <= BOOT_TIME_TOLERANCE_MS;
  }
  return null;
}

function hasSession(sessions: Record<string, number>, sessionId: string): boolean {
  return Object.prototype.hasOwnProperty.call(sessions, sessionId);
}

function withSession(sessions: Record<string, number>, sessionId: string, at: number): Record<string, number> {
  return Object.fromEntries([...Object.entries(sessions).filter(([id]) => id !== sessionId), [sessionId, at]]);
}

function withoutSession(sessions: Record<string, number>, sessionId: string): Record<string, number> {
  if (!hasSession(sessions, sessionId)) return sessions;
  return Object.fromEntries(Object.entries(sessions).filter(([id]) => id !== sessionId));
}

export function readSchedule(): CuratorSchedule {
  try {
    const parsed = JSON.parse(readFileSync(skillCuratorPaths().stateFile, 'utf8')) as Partial<CuratorSchedule>;
    return {
      lastRunAt: typeof parsed.lastRunAt === 'number' ? parsed.lastRunAt : null,
      sessionStartAt: typeof parsed.sessionStartAt === 'number' ? parsed.sessionStartAt : null,
      activityWhileDisabledAt:
        typeof parsed.activityWhileDisabledAt === 'number' ? parsed.activityWhileDisabledAt : null,
      trackingStartedAt: typeof parsed.trackingStartedAt === 'number' ? parsed.trackingStartedAt : null,
    };
  } catch {
    return { lastRunAt: null, sessionStartAt: null, activityWhileDisabledAt: null, trackingStartedAt: null };
  }
}

/**
 * Records that a skill was injected while the switch was off. Nothing is counted for curation then, so the observation
 * run cannot be trusted after this point (see isObservationGap). Best-effort and once per timestamp; the injection
 * hook must never fail because of it.
 */
export function noteActivityWhileDisabled(now: number): void {
  const { stateFile } = skillCuratorPaths();
  mkdirSync(dirname(stateFile), { recursive: true });
  withFileLockSync(lockPathFor(stateFile), () => {
    const schedule = readSchedule();
    if (typeof schedule.activityWhileDisabledAt === 'number' && schedule.activityWhileDisabledAt >= now) return;
    writeSchedule({ ...schedule, activityWhileDisabledAt: now });
  }, { timeoutMs: 1000 });
}

/** A session start with the switch on older than this ends the observation run: the usage since then is not observed. */
export const OBSERVATION_GAP_MS = CURATION_INTERVAL_MS;

function pruneEndedSessions(sessions: Record<string, number>, now: number): Record<string, number> {
  return Object.fromEntries(Object.entries(sessions).filter(([, endedAt]) => now - endedAt <= OBSERVATION_GAP_MS));
}

export function readCuratorSessions(): CuratorSessions {
  try {
    const parsed = JSON.parse(readFileSync(skillCuratorPaths().sessionsFile, 'utf8')) as Partial<CuratorSessions>;
    const boot = currentBoot();
    const active = readSessionTimes(parsed.active);
    const ended = readSessionTimes(parsed.ended);
    const bootStatus = sameBoot(parsed, boot);
    if (bootStatus === false) {
      // The host rebooted after these sessions started: none of them can still be live.
      return { active: {}, ended, bootId: boot.bootId, bootTimeMs: boot.bootTimeMs };
    }
    if (bootStatus === null) {
      // A sessions file from before boot metadata: keep only starts after this boot began.
      const live = Object.fromEntries(
        Object.entries(active).filter(([, startedAt]) => startedAt >= boot.bootTimeMs - BOOT_TIME_TOLERANCE_MS),
      );
      return { active: live, ended, bootId: boot.bootId, bootTimeMs: boot.bootTimeMs };
    }
    return {
      active,
      ended,
      bootId: parsed.bootId ?? boot.bootId,
      bootTimeMs: typeof parsed.bootTimeMs === 'number' ? parsed.bootTimeMs : boot.bootTimeMs,
    };
  } catch {
    return { active: {}, ended: {} };
  }
}

function writeCuratorSessions(sessions: CuratorSessions): void {
  const { sessionsFile } = skillCuratorPaths();
  mkdirSync(dirname(sessionsFile), { recursive: true });
  const boot = currentBoot();
  const bootStatus = sameBoot(sessions, boot);
  atomicWriteJsonSync(sessionsFile, {
    active: sessions.active,
    ended: sessions.ended,
    ...(bootStatus === true
      ? { bootId: sessions.bootId ?? boot.bootId, bootTimeMs: sessions.bootTimeMs ?? boot.bootTimeMs }
      : { bootId: boot.bootId, bootTimeMs: boot.bootTimeMs }),
  });
}

/**
 * True when no session start with the switch on was recorded within OBSERVATION_GAP_MS. Usage is recorded only while the
 * switch is on, so the time since such a gap must not count as idle time.
 */
export function isObservationGap(schedule: CuratorSchedule, now: number): boolean {
  if (schedule.sessionStartAt === null || now - schedule.sessionStartAt > OBSERVATION_GAP_MS) return true;
  // An injection while the switch was off was not counted. If it came after the last enabled session start, elapsed
  // time no longer says anything about that skill's use, even when the two session starts are less than 7 days apart.
  return typeof schedule.activityWhileDisabledAt === 'number' && schedule.activityWhileDisabledAt > schedule.sessionStartAt;
}

/**
 * Starts or continues the observation run on an injection event while the switch is on. The first injection opens the
 * run at `now`; later ones keep its start and only move `sessionStartAt`. An observation gap starts a new run, so time
 * that was never observed does not count as idle time.
 */
export function noteObservation(now: number): void {
  if (!isSkillCuratorEnabled()) return;
  const schedule = readSchedule();
  const trackingStartedAt =
    schedule.trackingStartedAt !== null && !isObservationGap(schedule, now) ? schedule.trackingStartedAt : now;
  writeSchedule({ ...schedule, sessionStartAt: now, trackingStartedAt });
}

/**
 * Start of the idle clock for a plan made outside a background pass: the
 * observation run start while the switch is on and no gap has been seen. With the switch off, or in a gap, now is
 * returned, so no skill counts as idle.
 */
export function idleClockStart(now: number): number {
  const schedule = readSchedule();
  if (!isSkillCuratorEnabled() || schedule.trackingStartedAt === null || isObservationGap(schedule, now)) return now;
  return schedule.trackingStartedAt;
}

export function writeSchedule(schedule: CuratorSchedule): void {
  const { stateFile } = skillCuratorPaths();
  mkdirSync(dirname(stateFile), { recursive: true });
  atomicWriteJsonSync(stateFile, schedule);
}

/**
 * Registers a live session with its own lock, so a busy curation pass can never drop a session registration. A
 * SessionEnd seen before this registration keeps the session out of the active set.
 */
export function registerSkillCuratorSession(sessionId: string | null | undefined, now: number): void {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  if (!isSkillCuratorEnabled()) return;
  try {
    const { sessionsFile } = skillCuratorPaths();
    withFileLockSync(
      lockPathFor(sessionsFile),
      () => {
        const sessions = readCuratorSessions();
        const endedAt = hasSession(sessions.ended, sessionId) ? sessions.ended[sessionId] : undefined;
        // A tombstone at or after this start event belongs to this same occurrence: SessionEnd won the race.
        // An older tombstone is from a finished session; resuming the id starts a genuinely live session.
        if (endedAt !== undefined && endedAt >= now) {
          writeCuratorSessions({
            ...sessions,
            active: withoutSession(sessions.active, sessionId),
            ended: pruneEndedSessions(withoutSession(sessions.ended, sessionId), now),
          });
          return;
        }
        writeCuratorSessions({
          ...sessions,
          active: withSession(sessions.active, sessionId, now),
          ended: pruneEndedSessions(withoutSession(sessions.ended, sessionId), now),
        });
      },
      { timeoutMs: 5000 },
    );
  } catch {
    // Session registration is best-effort; a session hook must never fail.
  }
}

/** Retires a session on SessionEnd, or records the end if its registration has not arrived yet. */
export function recordSkillCuratorSessionEnd(sessionId: string | null | undefined, now: number): void {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  try {
    const { sessionsFile } = skillCuratorPaths();
    if (!isSkillCuratorEnabled() && !existsSync(sessionsFile)) return;
    withFileLockSync(
      lockPathFor(sessionsFile),
      () => {
        const sessions = readCuratorSessions();
        const wasActive = hasSession(sessions.active, sessionId);
        const active = wasActive ? withoutSession(sessions.active, sessionId) : sessions.active;
        const ended = wasActive ? sessions.ended : withSession(sessions.ended, sessionId, now);
        writeCuratorSessions({ ...sessions, active, ended: pruneEndedSessions(ended, now) });
      },
      { timeoutMs: 5000 },
    );
  } catch {
    // SessionEnd is best-effort and must never fail the session.
  }
}

/**
 * Decides whether a background pass runs now. The first observation (no lastRunAt) only records the baseline and
 * answers false. Later: at least 7 days since the last pass, the previous session started at least 2 hours before
 * now, and no session other than the caller's is still active. SessionEnd removes a session from activeSessions, so
 * a session left open past SESSION_IDLE_MS still blocks the pass.
 */
export function shouldRun(
  schedule: {
    lastRunAt: number | null;
    previousSessionStartAt?: number | null;
    activeSessions?: Record<string, number>;
  },
  now: number,
  currentSessionId?: string,
): boolean {
  if (schedule.lastRunAt === null) {
    writeSchedule({ ...readSchedule(), lastRunAt: now });
    return false;
  }
  if (now - schedule.lastRunAt < CURATION_INTERVAL_MS) return false;
  const previous = schedule.previousSessionStartAt;
  if (typeof previous !== 'number' || now - previous < SESSION_IDLE_MS) return false;
  const active = schedule.activeSessions ?? {};
  return Object.keys(active).every((sessionId) => sessionId === currentSessionId);
}

/** Records that a curation pass ran now. */
export function markCurationRun(now: number): void {
  writeSchedule({ ...readSchedule(), lastRunAt: now });
}
