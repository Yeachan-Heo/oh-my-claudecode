/**
 * Skill curator: lists the learned skills on disk. Kept apart from curator.ts because the skill finder lives in
 * bridge.ts, which imports the usage counter from curator.ts.
 */

import { readFileSync, statSync } from 'fs';

import { findSkillFiles, parseSkillFile } from './bridge.js';
import {
  applyCuration,
  isObservationGap,
  isSkillCuratorEnabled,
  markCurationRun,
  planCuration,
  readSchedule,
  readSkillUsage,
  shouldRun,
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
export function runSkillCuratorAtSessionStart(now: number): CurationResult | null {
  if (!isSkillCuratorEnabled()) return null;
  const schedule = readSchedule();
  const trackingStartedAt = schedule.trackingStartedAt;
  if (trackingStartedAt === null || isObservationGap(schedule, now)) {
    writeSchedule({ ...schedule, sessionStartAt: now, trackingStartedAt: now });
    return null;
  }
  writeSchedule({ ...schedule, sessionStartAt: now });
  if (!shouldRun({ lastRunAt: schedule.lastRunAt, previousSessionStartAt: schedule.sessionStartAt }, now)) return null;
  const plan = planCuration(now, scanCuratorSkills(process.cwd(), 'user'), readSkillUsage(), trackingStartedAt);
  const result = applyCuration(plan, now);
  markCurationRun(now);
  return result;
}

/** Lists the learned skill files of a scope with their source and modification time. */
export function scanCuratorSkills(projectRoot: string, scope: 'user' | 'project' | 'all' = 'all'): CuratorSkill[] {
  return findSkillFiles(projectRoot, { scope }).map((candidate): CuratorSkill => {
    const parsed = parseSkillFile(readFileSync(candidate.path, 'utf8'));
    const source = (parsed?.metadata as { source?: unknown } | undefined)?.source;
    return {
      path: candidate.path,
      scope: candidate.scope,
      source: typeof source === 'string' && SOURCES.has(source) ? (source as SkillSource) : null,
      mtimeMs: statSync(candidate.path).mtimeMs,
    };
  });
}
