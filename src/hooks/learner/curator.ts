/**
 * Skill curator core for learned skills.
 *
 * Everything here is behind the switch OMC_SKILL_CURATOR=1 (default off). With the switch off, no usage is recorded.
 * State lives under the global OMC state directory, outside every skill directory, so the skill finder never sees it.
 */

import { appendFileSync, constants as fsConstants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync } from 'fs';
import { createHash } from 'crypto';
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
}

export type SkillUsageMap = Record<string, SkillUsageRecord>;

export function isSkillCuratorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_SKILL_CURATOR === '1';
}

/** Real path used to match equivalent directory/symlink aliases, like the lock guard's canonicalPath. */
function canonicalUsagePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonicalUsagePath(parent), basename(path));
  }
}

/** Merges live canonical-equivalent records into one record stored at `path`. Archived records are left to the caller. */
function reconcileLiveUsageRecord(usage: SkillUsageMap, path: string, now: number): SkillUsageRecord {
  const real = canonicalUsagePath(path);
  const equivalent = [path, ...Object.keys(usage).filter((key) => key !== path && canonicalUsagePath(key) === real)];
  let base: SkillUsageRecord | undefined;
  for (const key of equivalent) {
    const candidate = usage[key];
    if (!candidate || candidate.state === 'archived') continue;
    if (!base) {
      base = { ...candidate };
      continue;
    }
    base.pinned ||= candidate.pinned;
    base.locked ||= candidate.locked;
    base.adopted ||= candidate.adopted;
    base.injections = Math.max(base.injections, candidate.injections);
    if (candidate.lastInjected !== null && (base.lastInjected === null || candidate.lastInjected > base.lastInjected)) {
      base.lastInjected = candidate.lastInjected;
    }
    if ((candidate.restoredAt ?? 0) > (base.restoredAt ?? 0)) base.restoredAt = candidate.restoredAt;
  }
  const record = base ?? newUsageRecord(now);
  for (const key of equivalent) delete usage[key];
  usage[path] = record;
  return record;
}

/** Finds a usage record by path or by a symlink-alias equivalent of that path. */
export function usageRecordForPath(usage: SkillUsageMap, path: string): SkillUsageRecord | undefined {
  const exact = usage[path];
  if (exact) return exact;
  const real = canonicalUsagePath(path);
  for (const key of Object.keys(usage)) {
    if (canonicalUsagePath(key) === real) return usage[key];
  }
  return undefined;
}

export function skillCuratorPaths(): {
  root: string;
  usageFile: string;
  ledgerFile: string;
  stateFile: string;
  archiveDir: string;
  backupsDir: string;
} {
  const root = getGlobalOmcStatePath('skill-curator');
  return {
    root,
    usageFile: join(root, 'usage.json'),
    ledgerFile: join(root, 'ledger.jsonl'),
    stateFile: join(root, 'state.json'),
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

/** Counts one injection for each path. Called once per session and path by markSkillsInjected. */
export function recordSkillUsage(paths: string[], now: number): void {
  if (paths.length === 0) return;
  updateUsage((usage) => {
    for (const path of paths) {
      // An archived record belongs to the previous file at this path, not to a recreated skill.
      const record = reconcileLiveUsageRecord(usage, path, now);
      record.injections += 1;
      record.lastInjected = now;
      record.state = 'active';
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
 * injection, or from the file change when the skill was never injected, and never before trackingStartedAt (the start
 * of the observation run) or the last restore. Usage is not recorded outside an observation run, so older time is not
 * idle time.
 */
export function planCuration(
  now: number,
  skills: CuratorSkill[],
  usage: SkillUsageMap,
  trackingStartedAt: number,
  config: CurationConfig = DEFAULT_CURATION_CONFIG,
): CurationEntry[] {
  return skills.map((skill): CurationEntry => {
    const stored = usageRecordForPath(usage, skill.path);
    // A record left archived belongs to the file that was there before; a recreated skill gets a fresh idle/grace window.
    const record = stored?.state === 'archived' ? undefined : stored;
    const lastUsed = record?.lastInjected ?? null;
    const idleFrom = Math.max(lastUsed ?? skill.mtimeMs, record?.restoredAt ?? 0, trackingStartedAt);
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
    if (lastUsed === null && now - skill.mtimeMs < config.graceDays * DAY_MS) {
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
  try {
    return readFileSync(skillCuratorPaths().ledgerFile, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as LedgerRow);
  } catch {
    return [];
  }
}

function appendLedger(row: LedgerRow): void {
  const { ledgerFile } = skillCuratorPaths();
  mkdirSync(dirname(ledgerFile), { recursive: true });
  appendFileSync(ledgerFile, `${JSON.stringify(row)}\n`);
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Moves a file. Across devices, where rename refuses, the file is copied and the source removed. */
export function moveFile(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  // Hard-link then unlink gives an atomic no-clobber move on one filesystem; copy with COPYFILE_EXCL is the
  // cross-device/unsupported-link fallback, also refusing an occupied destination.
  let linked = false;
  try {
    linkSync(from, to);
    linked = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new Error(`already exists: ${to}`);
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOSYS' && code !== 'ENOTSUP') throw error;
  }
  if (linked) {
    unlinkSync(from);
    return;
  }
  try {
    copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`already exists: ${to}`);
    throw error;
  }
  unlinkSync(from);
}

export function archiveStamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

/** Archive file name: `<stamp>_<skill file name>`, with `-<n>` before the underscore when the stamp repeats. */
const ARCHIVE_NAME = /^\d{4}-\d{2}-\d{2}T[\d-]+Z(?:-\d+)?_(.+\.md)$/;

/** True when any path entry exists, including a symlink whose target is missing. */
function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function listArchived(): string[] {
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
 */
export function latestArchiveOf(path: string): { path: string; archive: string } | null {
  const rows = readLedger();
  const purged = new Set(rows
    .filter((row) => row.action === 'purge' && row.archive !== undefined)
    .map((row) => row.archive as string));
  const archiveRows = rows.filter(
    (row) => row.action === 'archive' && row.path === path && row.archive !== undefined && !purged.has(row.archive),
  );
  for (let index = archiveRows.length - 1; index >= 0; index -= 1) {
    const row = archiveRows[index];
    if (row.archive !== undefined && existsSync(row.archive)) {
      return { path: row.path, archive: row.archive };
    }
  }
  // No archive file remains: keep the latest restored generation so restore says "already exists" and purge says
  // the archive file is missing. A purged generation is never selected.
  const last = archiveRows[archiveRows.length - 1];
  if (last && last.archive !== undefined && existsSync(last.path)) {
    return { path: last.path, archive: last.archive };
  }
  return null;
}

/** Moves an archived skill back to the path it was archived from. Never overwrites. */
export function restoreSkill(archive: string, path: string, now: number): void {
  if (pathEntryExists(path)) throw new Error(`already exists: ${path}`);
  moveFile(archive, path);
  updateUsage((usage) => {
    const record = usageRecordForPath(usage, path) ?? newUsageRecord(now);
    record.state = 'active';
    record.restoredAt = now;
    if (usage[path] !== record) {
      const real = canonicalUsagePath(path);
      for (const key of Object.keys(usage)) {
        if (key !== path && canonicalUsagePath(key) === real) delete usage[key];
      }
      usage[path] = record;
    }
  });
  const compatName = omcLearnedCompatName(path);
  if (compatName !== null) ensureClaudeCodeUserSkillCompat(compatName, path);
  appendLedger({ action: 'restore', path, archive, at: now });
}

/** Removes an archived file for good. The only operation that deletes learned skill content. */
export function purgeArchived(archive: string, path: string, now: number): void {
  const sha256 = sha256Hex(readFileSync(archive));
  unlinkSync(archive);
  appendLedger({ action: 'purge', path, archive, sha256, at: now });
}

export function setUsageState(path: string, state: SkillUsageRecord['state']): void {
  updateUsage((usage) => {
    const record = usageRecordForPath(usage, path);
    if (!record) return;
    record.state = state;
    if (usage[path] !== record) {
      const real = canonicalUsagePath(path);
      for (const key of Object.keys(usage)) {
        if (key !== path && canonicalUsagePath(key) === real) delete usage[key];
      }
      usage[path] = record;
    }
  });
}

/**
 * Moves a learned skill into the archive directory (outside every skill directory) and records it in the ledger.
 * Never deletes: the archive file keeps the exact bytes, and `restore` moves it back.
 */
export function archiveSkill(path: string, now: number): string {
  const { archiveDir, usageFile } = skillCuratorPaths();
  mkdirSync(dirname(usageFile), { recursive: true });
  // Serialize target allocation, the final policy check, the move, and usage updates so an in-flight archive cannot
  // bypass a completed lock or pin.
  return withFileLockSync(lockPathFor(join(archiveDir, 'archive-allocation')), () => {
    let candidate = join(archiveDir, `${archiveStamp(now)}_${basename(path)}`);
    for (let suffix = 1; pathEntryExists(candidate); suffix += 1) {
      candidate = join(archiveDir, `${archiveStamp(now)}-${suffix}_${basename(path)}`);
    }
    return withFileLockSync(lockPathFor(usageFile), () => {
      const usage = readSkillUsage();
      const record = usageRecordForPath(usage, path);
      if (record?.pinned || record?.locked) {
        throw new Error(`${record.pinned ? 'pinned' : 'locked'} skills are not archived: ${path}`);
      }
      moveFile(path, candidate);
      // Hash the bytes that actually landed in the archive, not an earlier read of the source.
      const sha256 = sha256Hex(readFileSync(candidate));
      try {
        appendLedger({ action: 'archive', path, archive: candidate, sha256, at: now });
      } catch (error) {
        // An archive the ledger does not record cannot be restored, so the file goes back to where it was.
        moveFile(candidate, path);
        throw error;
      }
      if (record) {
        record.state = 'archived';
        if (usage[path] !== record) {
          const real = canonicalUsagePath(path);
          for (const key of Object.keys(usage)) {
            if (key !== path && canonicalUsagePath(key) === real) delete usage[key];
          }
          usage[path] = record;
        }
        writeSkillUsage(usage);
      }
      // The compat entry is the Claude Code copy of the skill; left in place, the archived skill stays live there.
      const compatName = omcLearnedCompatName(path);
      if (compatName !== null) {
        removeClaudeCodeUserSkillCompat(compatName, path, candidate);
        removeEmptyOmcLearnedSourceDir(path);
      }
      return candidate;
    }, { timeoutMs: 2000 });
  }, { timeoutMs: 2000 });
}

/** Applies a plan: archives the `archive` entries and updates the stale state of the others. */
export function applyCuration(entries: CurationEntry[], now: number): CurationResult {
  const result: CurationResult = { archived: [], stale: [], failed: [] };
  for (const entry of entries) {
    if (entry.decision === 'stale') result.stale.push(entry.path);
  }
  if (entries.some((entry) => entry.decision === 'stale' || entry.decision === 'active')) {
    updateUsage((usage) => {
      for (const entry of entries) {
        if (entry.decision === 'stale') {
          const record = reconcileLiveUsageRecord(usage, entry.path, now);
          record.state = 'stale';
        } else if (entry.decision === 'active') {
          const current = usageRecordForPath(usage, entry.path);
          if (current) {
            const record = reconcileLiveUsageRecord(usage, entry.path, now);
            record.state = 'active';
          }
        }
      }
    });
  }
  for (const entry of entries) {
    if (entry.decision !== 'archive') continue;
    try {
      archiveSkill(entry.path, now);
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
  updateUsage((usage) => {
    const record = reconcileLiveUsageRecord(usage, path, now);
    record[flag] = value;
  });
  appendLedger({ action: 'flag', path, at: now, flag, value });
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
  /** Epoch milliseconds of the most recent session start with the switch on. */
  sessionStartAt: number | null;
  /**
   * Epoch milliseconds where the current observation run starts. Usage is recorded only while the switch is on, so a
   * run ends at a gap (see isObservationGap), and the next session start with the switch on begins a new one.
   */
  trackingStartedAt: number | null;
}

export function readSchedule(): CuratorSchedule {
  try {
    const parsed = JSON.parse(readFileSync(skillCuratorPaths().stateFile, 'utf8')) as Partial<CuratorSchedule>;
    return {
      lastRunAt: typeof parsed.lastRunAt === 'number' ? parsed.lastRunAt : null,
      sessionStartAt: typeof parsed.sessionStartAt === 'number' ? parsed.sessionStartAt : null,
      trackingStartedAt: typeof parsed.trackingStartedAt === 'number' ? parsed.trackingStartedAt : null,
    };
  } catch {
    return { lastRunAt: null, sessionStartAt: null, trackingStartedAt: null };
  }
}

/** A session start with the switch on older than this ends the observation run: the usage since then is not observed. */
export const OBSERVATION_GAP_MS = CURATION_INTERVAL_MS;

/**
 * True when no session start with the switch on was recorded within OBSERVATION_GAP_MS. Usage is recorded only while the
 * switch is on, so the time since such a gap must not count as idle time.
 */
export function isObservationGap(schedule: CuratorSchedule, now: number): boolean {
  return schedule.sessionStartAt === null || now - schedule.sessionStartAt > OBSERVATION_GAP_MS;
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
 * Records a session start while the switch is on. Starts a new observation run when none is recorded or more than
 * OBSERVATION_GAP_MS passed since the previous recorded start; otherwise the current run continues.
 */
export function recordSessionStart(now: number): void {
  if (!isSkillCuratorEnabled()) return;
  const schedule = readSchedule();
  const startsNewRun = schedule.trackingStartedAt === null || isObservationGap(schedule, now);
  writeSchedule({
    ...schedule,
    sessionStartAt: now,
    trackingStartedAt: startsNewRun ? now : schedule.trackingStartedAt,
  });
}

/**
 * Decides whether a background pass runs now. The first observation (no lastRunAt) only records the baseline and
 * answers false. Later: at least 7 days since the last pass, and the previous session started at least 2 hours
 * before now, so a pass never starts in the middle of a session that is still active.
 */
export function shouldRun(
  schedule: { lastRunAt: number | null; previousSessionStartAt?: number | null },
  now: number,
): boolean {
  if (schedule.lastRunAt === null) {
    writeSchedule({ ...readSchedule(), lastRunAt: now });
    return false;
  }
  if (now - schedule.lastRunAt < CURATION_INTERVAL_MS) return false;
  const previous = schedule.previousSessionStartAt;
  return typeof previous === 'number' && now - previous >= SESSION_IDLE_MS;
}

/** Records that a curation pass ran now. */
export function markCurationRun(now: number): void {
  writeSchedule({ ...readSchedule(), lastRunAt: now });
}
