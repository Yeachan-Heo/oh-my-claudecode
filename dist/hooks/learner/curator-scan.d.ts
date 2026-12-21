/**
 * Skill curator: lists the learned skills on disk. Kept apart from curator.ts because the skill finder lives in
 * bridge.ts, which imports the usage counter from curator.ts.
 */
import type { CuratorSkill } from './curator.js';
/**
 * Lists the learned skill files of a scope with their source and modification time. A file that cannot be read or
 * stat'ed right now (permissions, or removed after it was listed) is skipped, so one bad file does not stop the scan.
 */
export declare function scanCuratorSkills(projectRoot: string, scope?: 'user' | 'project' | 'all'): CuratorSkill[];
