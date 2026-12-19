/**
 * Skill curator: lists the learned skills on disk. Kept apart from curator.ts because the skill finder lives in
 * bridge.ts, which imports the usage counter from curator.ts.
 */

import { readFileSync, statSync } from 'fs';

import { findSkillFiles, parseSkillFile } from './bridge.js';
import type { CuratorSkill, SkillSource } from './curator.js';

const SOURCES: ReadonlySet<string> = new Set<SkillSource>(['extracted', 'promoted', 'manual']);

/**
 * Lists the learned skill files of a scope with their source and modification time. A file that cannot be read or
 * stat'ed right now (permissions, or removed after it was listed) is skipped, so one bad file does not stop the scan.
 */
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
