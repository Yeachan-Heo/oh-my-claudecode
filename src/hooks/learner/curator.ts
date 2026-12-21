/**
 * Skill curator core for learned skills.
 *
 * Everything here is behind the switch OMC_SKILL_CURATOR=1 (default off). With the switch off, no usage is recorded.
 * State lives under the global OMC state directory, outside every skill directory, so the skill finder never sees it.
 */

import { appendFileSync, constants as fsConstants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'fs';
import { createHash, randomUUID } from 'crypto';
import { basename, dirname, join } from 'path';

import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { parseJsonLines } from '../../lib/jsonl.js';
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
  /** Session ids already counted in `injections`, so a repeat injection after the reinjection cache expires is not counted twice. */
  countedSessions?: string[];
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

/** Counts one injection for each path and session. Called once per session and path by markSkillsInjected. */
export function recordSkillUsage(paths: string[], now: number, sessionId?: string): void {
  if (paths.length === 0) return;
  updateUsage((usage) => {
    for (const path of paths) {
      const record = usage[path] ?? newUsageRecord(now);
      if (sessionId === undefined) {
        record.injections += 1;
      } else {
        const counted = Array.isArray(record.countedSessions) ? record.countedSessions : [];
        if (!counted.includes(sessionId)) {
          record.injections += 1;
          counted.push(sessionId);
          record.countedSessions = counted;
        }
      }
      record.lastInjected = now;
      record.state = 'active';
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
    const record = usage[skill.path];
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
    return parseJsonLines<LedgerRow>(readFileSync(skillCuratorPaths().ledgerFile, 'utf8'));
  } catch {
    return [];
  }
}

function appendLedger(row: LedgerRow): void {
  const { ledgerFile } = skillCuratorPaths();
  mkdirSync(dirname(ledgerFile), { recursive: true });
  let prefix = '';
  try {
    const existing = readFileSync(ledgerFile, 'utf8');
    if (existing.length > 0 && !existing.endsWith('\n')) prefix = '\n';
  } catch {
    // Missing ledger: start a new file.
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

/** Moves a file without overwriting the destination: the destination is reserved atomically and a competing move fails. */
export function moveFileExclusive(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
  try {
    unlinkSync(from);
  } catch (error) {
    try { unlinkSync(to); } catch { /* best-effort rollback */ }
    throw error;
  }
}

export function archiveStamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

/** Archive file name: `<stamp>_<skill file name>`, with `-<n>` before the underscore when the stamp repeats. */
const ARCHIVE_NAME = /^\d{4}-\d{2}-\d{2}T[\d-]+Z(?:-\d+)?_(.+\.md)$/;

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
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row.action === 'archive' && row.path === path && row.archive !== undefined) {
      return { path: row.path, archive: row.archive };
    }
  }
  return null;
}

/** Moves an archived skill back to the path it was archived from. Never overwrites. */
export function restoreSkill(archive: string, path: string, now: number): void {
  if (existsSync(path)) throw new Error(`already exists: ${path}`);
  // Parse the usage file before consuming the archive, so a corrupt file cannot strand the restore.
  readSkillUsage();
  moveFileExclusive(archive, path);
  const compatName = omcLearnedCompatName(path);
  let compatCreated = false;
  let previousRecord: SkillUsageRecord | undefined;
  let usageUpdated = false;
  try {
    updateUsage((usage) => {
      previousRecord = usage[path] ? { ...usage[path] } : undefined;
      const record = usage[path] ?? newUsageRecord(now);
      record.state = 'active';
      record.restoredAt = now;
      usage[path] = record;
    });
    usageUpdated = true;
    if (compatName !== null) compatCreated = ensureClaudeCodeUserSkillCompat(compatName, path);
    appendLedger({ action: 'restore', path, archive, at: now });
  } catch (error) {
    try { moveFile(path, archive); } catch { /* best-effort rollback */ }
    if (compatCreated && compatName !== null) {
      const compatSource = existsSync(archive) ? archive : path;
      try { removeClaudeCodeUserSkillCompat(compatName, path, compatSource); } catch { /* best-effort rollback */ }
    }
    if (usageUpdated) {
      try {
        updateUsage((usage) => {
          if (previousRecord) usage[path] = previousRecord;
          else delete usage[path];
        });
      } catch { /* best-effort rollback */ }
    }
    throw error;
  }
}

/** Removes an archived file for good. The only operation that deletes learned skill content. */
export function purgeArchived(archive: string, path: string, now: number): void {
  const sha256 = sha256Hex(readFileSync(archive));
  const staged = `${archive}.purging-${process.pid}-${randomUUID()}`;
  renameSync(archive, staged);
  try {
    appendLedger({ action: 'purge', path, archive, sha256, at: now });
  } catch (error) {
    try { renameSync(staged, archive); } catch { /* best-effort rollback */ }
    throw error;
  }
  unlinkSync(staged);
}

export function setUsageState(path: string, state: SkillUsageRecord['state']): void {
  updateUsage((usage) => {
    const record = usage[path];
    if (record) record.state = state;
  });
}

/**
 * Moves a learned skill into the archive directory (outside every skill directory) and records it in the ledger.
 * Never deletes: the archive file keeps the exact bytes, and `restore` moves it back.
 */
export function archiveSkill(path: string, now: number): string {
  const { archiveDir } = skillCuratorPaths();
  // Serialize name selection and the move across processes so two archives cannot pick the same destination.
  return withFileLockSync(lockPathFor(join(archiveDir, '.archive')), () => {
    const sha256 = sha256Hex(readFileSync(path));
    let target = join(archiveDir, `${archiveStamp(now)}_${basename(path)}`);
    for (let suffix = 1; existsSync(target); suffix += 1) {
      target = join(archiveDir, `${archiveStamp(now)}-${suffix}_${basename(path)}`);
    }
    moveFile(path, target);
    const compatName = omcLearnedCompatName(path);
    let compatRemoved = false;
    let previousRecord: SkillUsageRecord | undefined;
    let usageUpdated = false;
    try {
      // The compat entry is the Claude Code copy of the skill; left in place, the archived skill stays live there.
      if (compatName !== null) {
        compatRemoved = removeClaudeCodeUserSkillCompat(compatName, path, target);
        removeEmptyOmcLearnedSourceDir(path);
      }
      updateUsage((usage) => {
        previousRecord = usage[path] ? { ...usage[path] } : undefined;
        const record = usage[path];
        if (record) record.state = 'archived';
      });
      usageUpdated = true;
      appendLedger({ action: 'archive', path, archive: target, sha256, at: now });
    } catch (error) {
      // An archive that failed mid-way must leave a usable, retryable source skill without
      // overwriting a replacement another session may have saved at the same path.
      try { moveFileExclusive(target, path); } catch { /* best-effort rollback; keep target when path is occupied */ }
      if (compatRemoved && compatName !== null) {
        try { ensureClaudeCodeUserSkillCompat(compatName, path); } catch { /* best-effort rollback */ }
      }
      if (usageUpdated) {
        try {
          updateUsage((usage) => {
            if (previousRecord) usage[path] = previousRecord;
            else delete usage[path];
          });
        } catch { /* best-effort rollback */ }
      }
      throw error;
    }
    return target;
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
        const record = usage[entry.path];
        if (!record) continue;
        if (entry.decision === 'stale') record.state = 'stale';
        else if (entry.decision === 'active') record.state = 'active';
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
  let previousRecord: SkillUsageRecord | undefined;
  updateUsage((usage) => {
    previousRecord = usage[path] ? { ...usage[path] } : undefined;
    const record = usage[path] ?? newUsageRecord(now);
    record[flag] = value;
    usage[path] = record;
  });
  try {
    appendLedger({ action: 'flag', path, at: now, flag, value });
  } catch (error) {
    try {
      updateUsage((usage) => {
        if (previousRecord) usage[path] = previousRecord;
        else delete usage[path];
      });
    } catch { /* best-effort rollback */ }
    throw error;
  }
}

export function isSkillLocked(path: string): boolean {
  return readSkillUsage()[path]?.locked === true;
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
  /** Epoch milliseconds of the most recent session start. Only read in this PR; no code here writes it yet. */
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
