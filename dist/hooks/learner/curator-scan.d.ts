/**
 * Skill curator: lists the learned skills on disk and runs the background pass. Kept apart from curator.ts because the
 * skill finder lives in bridge.ts, which imports the usage counter from curator.ts.
 */
import { type CuratorSkill, type CurationResult } from './curator.js';
/**
 * Session-start entry of the background run (scripts/session-start.mjs starts it in a detached child).
 * Records this session start, then runs one pass over the user scope when the schedule allows it. Returns null when
 * the switch is off or no pass is due. A session start that follows a gap in observation (see isObservationGap) starts
 * a new observation run and runs no pass: the usage since the gap is unknown, so no skill is idle yet.
 */
export declare function runSkillCuratorAtSessionStart(now: number, sessionId?: string): CurationResult | null;
/** Lists the learned skill files of a scope with their source and modification time. A file that cannot be read or
 * stat'ed right now (permissions, or removed after it was listed) is skipped, so one bad file does not stop the scan. */
export declare function scanCuratorSkills(projectRoot: string, scope?: 'user' | 'project' | 'all'): CuratorSkill[];
