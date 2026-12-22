/**
 * Skill curator: lists the learned skills on disk and runs the background pass. Kept apart from curator.ts because the
 * skill finder lives in bridge.ts, which imports the usage counter from curator.ts.
 */

import { readFileSync, statSync } from 'fs';

import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../lib/file-lock.js';
import { parseSkillFile } from './bridge.js';
import { findSkillFiles } from './finder.js';
import {
  applyCuration,
  isObservationGap,
  isSkillCuratorEnabled,
  markCurationRun,
  planCuration,
  readCuratorSessions,
  readSchedule,
  readSkillUsage,
  registerSkillCuratorSession,
  shouldRun,
  skillCuratorPaths,
  writeSchedule,
  type CuratorSkill,
  type CurationResult,
  type SkillSource,
} from './curator.js';

const SOURCES: ReadonlySet<string> = new Set<SkillSource>(['extracted', 'promoted', 'manual']);

/**
 * Session-start entry of the background run (scripts/session-start.mjs starts it in a detached child).
 * Records this session start, then runs one pass over the user scope when the schedule allows it. Returns null when
 * the switch is off or no pass is due. A session start that follows a gap in observation (see isObservationGap) starts
 * a new observation run and runs no pass: the usage since the gap is unknown, so no skill is idle yet.
 */
export function runSkillCuratorAtSessionStart(now: number, sessionId?: string): CurationResult | null {
  if (!isSkillCuratorEnabled()) return null;
  // Registration has its own lock: a busy pass lock skips duplicate work, never the live-session record.
  registerSkillCuratorSession(sessionId, now);
  // Two detached children can start in the same second. The one that finds the lock busy leaves the schedule alone.
  const handle = acquireFileLockSync(lockPathFor(skillCuratorPaths().stateFile));
  if (!handle) return null;
  try {
    const schedule = readSchedule();
    const trackingStartedAt = schedule.trackingStartedAt;
    if (trackingStartedAt === null || isObservationGap(schedule, now)) {
      writeSchedule({ ...schedule, sessionStartAt: now, trackingStartedAt: now, activityWhileDisabledAt: null });
      return null;
    }
    writeSchedule({ ...schedule, sessionStartAt: now });
    if (!shouldRun({
      lastRunAt: schedule.lastRunAt,
      previousSessionStartAt: schedule.sessionStartAt,
      activeSessions: readCuratorSessions().active,
    }, now, sessionId)) return null;
    const plan = planCuration(now, scanCuratorSkills(process.cwd(), 'user'), readSkillUsage(), trackingStartedAt);
    const result = applyCuration(plan, now);
    // A pass with failed archives stays due so the next session retries it instead of waiting seven days.
    if (result.failed.length === 0) markCurationRun(now);
    return result;
  } finally {
    releaseFileLockSync(handle);
  }
}

/** Lists the learned skill files of a scope with their source and modification time. A file that cannot be read or
 * stat'ed right now (permissions, or removed after it was listed) is skipped, so one bad file does not stop the scan. */
export function scanCuratorSkills(projectRoot: string, scope: 'user' | 'project' | 'all' = 'all'): CuratorSkill[] {
  const skills: CuratorSkill[] = [];
  for (const candidate of findSkillFiles(projectRoot, { scope })) {
    try {
      const parsed = parseSkillFile(readFileSync(candidate.path, 'utf8'));
      const source = (parsed?.metadata as { source?: unknown } | undefined)?.source;
      skills.push({
        path: candidate.path,
        scope: candidate.scope,
        source: typeof source === 'string' && SOURCES.has(source) ? (source as SkillSource) : null,
        mtimeMs: statSync(candidate.path).mtimeMs,
      });
    } catch {
      // Skipped: this file cannot be read right now.
    }
  }
  return skills;
}
