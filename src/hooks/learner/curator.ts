/**
 * Skill curator core for learned skills.
 *
 * Everything here is behind the switch OMC_SKILL_CURATOR=1 (default off), except the `omc skill-curator` command.
 * State lives under the global OMC state directory, outside every skill directory, so the skill finder never sees it.
 */

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'fs';
import { createHash } from 'crypto';
import { basename, dirname, join } from 'path';

import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import {
  ensureClaudeCodeUserSkillCompat,
  isOmcLearnedUserSkillFile,
  removeClaudeCodeUserSkillCompat,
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

export function readSkillUsage(): SkillUsageMap {
  try {
    const parsed: unknown = JSON.parse(readFileSync(skillCuratorPaths().usageFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as SkillUsageMap) : {};
  } catch {
    return {};
  }
}

function writeSkillUsage(usage: SkillUsageMap): void {
  const { usageFile } = skillCuratorPaths();
  mkdirSync(dirname(usageFile), { recursive: true });
  atomicWriteJsonSync(usageFile, usage);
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
  const usage = readSkillUsage();
  for (const path of paths) {
    const record = usage[path] ?? newUsageRecord(now);
    record.injections += 1;
    record.lastInjected = now;
    record.state = 'active';
    usage[path] = record;
  }
  writeSkillUsage(usage);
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
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    copyFileSync(from, to);
    unlinkSync(from);
  }
}

export function archiveStamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

/** Archive file name: `<stamp>_<skill file name>`, with `-<n>` before the underscore when the stamp repeats. */
const ARCHIVE_NAME = /^\d{4}-\d{2}-\d{2}T[\d-]+Z(?:-\d+)?_(.+\.md)$/;

/** The skill file name (for example `alpha.md`) of an archive file, or null for a file the curator did not write. */
export function archivedSkillFileName(archive: string): string | null {
  return ARCHIVE_NAME.exec(basename(archive))?.[1] ?? null;
}

export function listArchived(): string[] {
  const { archiveDir } = skillCuratorPaths();
  try {
    return readdirSync(archiveDir).filter((name) => ARCHIVE_NAME.test(name)).sort();
  } catch {
    return [];
  }
}

/** The latest ledger row that archived a skill file with this name (`alpha.md`), whether or not it was restored since. */
export function latestArchiveOf(skillFileName: string): { path: string; archive: string } | null {
  const rows = readLedger().filter((row) => row.action === 'archive' && row.archive !== undefined);
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row.archive !== undefined && archivedSkillFileName(row.archive) === skillFileName) {
      return { path: row.path, archive: row.archive };
    }
  }
  return null;
}

/** Moves an archived skill back to the path it was archived from. Never overwrites. */
export function restoreSkill(archive: string, path: string, now: number): void {
  if (existsSync(path)) throw new Error(`already exists: ${path}`);
  moveFile(archive, path);
  const usage = readSkillUsage();
  const record = usage[path] ?? newUsageRecord(now);
  record.state = 'active';
  record.restoredAt = now;
  usage[path] = record;
  writeSkillUsage(usage);
  if (isOmcLearnedUserSkillFile(path)) ensureClaudeCodeUserSkillCompat(basename(path, '.md'), path);
  appendLedger({ action: 'restore', path, archive, at: now });
}

/** Removes an archived file for good. The only operation that deletes learned skill content. */
export function purgeArchived(archive: string, path: string, now: number): void {
  const sha256 = sha256Hex(readFileSync(archive));
  unlinkSync(archive);
  appendLedger({ action: 'purge', path, archive, sha256, at: now });
}

export function setUsageState(path: string, state: SkillUsageRecord['state']): void {
  const usage = readSkillUsage();
  const record = usage[path];
  if (!record) return;
  record.state = state;
  writeSkillUsage(usage);
}

/**
 * Moves a learned skill into the archive directory (outside every skill directory) and records it in the ledger.
 * Never deletes: the archive file keeps the exact bytes, and `restore` moves it back.
 */
export function archiveSkill(path: string, now: number): string {
  const { archiveDir } = skillCuratorPaths();
  const sha256 = sha256Hex(readFileSync(path));
  let target = join(archiveDir, `${archiveStamp(now)}_${basename(path)}`);
  for (let suffix = 1; existsSync(target); suffix += 1) {
    target = join(archiveDir, `${archiveStamp(now)}-${suffix}_${basename(path)}`);
  }
  moveFile(path, target);
  // The compat entry is the Claude Code copy of the skill; left in place, the archived skill stays live there.
  if (isOmcLearnedUserSkillFile(path)) removeClaudeCodeUserSkillCompat(basename(path, '.md'), path, target);
  appendLedger({ action: 'archive', path, archive: target, sha256, at: now });
  setUsageState(path, 'archived');
  return target;
}

/** Applies a plan: archives the `archive` entries and updates the stale state of the others. */
export function applyCuration(entries: CurationEntry[], now: number): CurationResult {
  const result: CurationResult = { archived: [], stale: [] };
  const usage = readSkillUsage();
  let changed = false;
  for (const entry of entries) {
    if (entry.decision === 'stale') result.stale.push(entry.path);
    const record = usage[entry.path];
    if (!record) continue;
    if (entry.decision === 'stale' && record.state !== 'stale') {
      record.state = 'stale';
      changed = true;
    } else if (entry.decision === 'active' && record.state !== 'active') {
      record.state = 'active';
      changed = true;
    }
  }
  if (changed) writeSkillUsage(usage);
  for (const entry of entries) {
    if (entry.decision !== 'archive') continue;
    archiveSkill(entry.path, now);
    result.archived.push(entry.path);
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
  const usage = readSkillUsage();
  const record = usage[path] ?? newUsageRecord(now);
  record[flag] = value;
  usage[path] = record;
  writeSkillUsage(usage);
  appendLedger({ action: 'flag', path, at: now, flag, value });
}

export function isSkillLocked(path: string): boolean {
  return readSkillUsage()[path]?.locked === true;
}

// ---------------------------------------------------------------------------
// Run schedule
// ---------------------------------------------------------------------------

/** A curation pass runs at most once in this interval. */
export const CURATION_INTERVAL_MS = 7 * DAY_MS;
/** The previous session must have started at least this long before the run (idle proxy, see the session-start hook). */
export const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;

export interface CuratorSchedule {
  /** Epoch milliseconds of the last curation pass, or null before the first observation. */
  lastRunAt: number | null;
  /** Epoch milliseconds of the most recent session start recorded by the session-start hook. */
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
 * Start of the idle clock for a plan made outside the session-start pass (`omc skill-curator status` and `run`): the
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

/** Records that a curation pass ran now (background or `omc skill-curator run`). */
export function markCurationRun(now: number): void {
  writeSchedule({ ...readSchedule(), lastRunAt: now });
}
