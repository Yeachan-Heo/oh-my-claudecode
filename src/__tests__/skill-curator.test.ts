/**
 * Skill curator core: usage counter (bridge), curation plan and apply, lock state, writer refusal, run schedule, restore and archive.
 * Every test runs with its own OMC_HOME and project directory. OMC_SKILL_CURATOR=1 is set unless a test says otherwise.
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { markSkillsInjected } from '../hooks/learner/bridge.js';
import {
  DEFAULT_CURATION_CONFIG,
  applyCuration,
  archiveSkill,
  isSkillLocked,
  planCuration,
  readLedger,
  readSchedule,
  readSkillUsage,
  recordSkillUsage,
  restoreSkill,
  setSkillFlag,
  shouldRun,
  skillCuratorPaths,
  type CuratorSkill,
  type SkillUsageMap,
} from '../hooks/learner/curator.js';
import { runSkillCuratorAtSessionStart, scanCuratorSkills } from '../hooks/learner/curator-scan.js';
import { writeSkill } from '../hooks/learner/writer.js';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-12-18T12:00:00Z');
/** Tracking started a year ago, so the planner tests that do not exercise the idle clock are not limited by it. */
const TRACKING_STARTED_AT = NOW - 365 * DAY;

const SAVED_ENV = { OMC_HOME: process.env.OMC_HOME, OMC_SKILL_CURATOR: process.env.OMC_SKILL_CURATOR };

let tmp = '';
let omcHome = '';
let projectRoot = '';
let userDir = '';

function skillBody(name: string, source: string): string {
  return `---\nid: ${name}\nname: ${name}\ndescription: ${name} skill\ntriggers: [${name}]\nsource: ${source}\n---\n\n# ${name}\n`;
}

function writeUserSkill(name: string, source: string, mtimeMs: number): string {
  mkdirSync(userDir, { recursive: true });
  const path = join(userDir, `${name}.md`);
  writeFileSync(path, skillBody(name, source));
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
  return path;
}

function usageRecord(overrides: Partial<SkillUsageMap[string]> = {}): SkillUsageMap[string] {
  return {
    injections: 1,
    firstSeen: NOW - 60 * DAY,
    lastInjected: null,
    pinned: false,
    locked: false,
    adopted: false,
    state: 'active',
    ...overrides,
  };
}

function writeUsage(map: SkillUsageMap): void {
  const { usageFile } = skillCuratorPaths();
  mkdirSync(join(usageFile, '..'), { recursive: true });
  writeFileSync(usageFile, JSON.stringify(map));
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'skill-curator-core-'));
  omcHome = join(tmp, 'omc-home');
  projectRoot = join(tmp, 'project');
  userDir = join(omcHome, 'skills');
  mkdirSync(projectRoot, { recursive: true });
  process.env.OMC_HOME = omcHome;
  process.env.OMC_SKILL_CURATOR = '1';
});

afterEach(() => {
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe('usage counter (sub-step a)', () => {
  it('counts a skill once per new session: two sessions give 2, a repeat in the same session gives 1 more only if new', () => {
    const path = writeUserSkill('alpha', 'extracted', NOW - 40 * DAY);

    markSkillsInjected('s1', [path], projectRoot);
    markSkillsInjected('s2', [path], projectRoot);
    expect(readSkillUsage()[path].injections).toBe(2);

    markSkillsInjected('s1', [path], projectRoot);
    expect(readSkillUsage()[path].injections).toBe(2);
  });

  it('writes no usage file without OMC_SKILL_CURATOR=1', () => {
    delete process.env.OMC_SKILL_CURATOR;
    const path = writeUserSkill('beta', 'extracted', NOW);

    markSkillsInjected('s1', [path], projectRoot);

    expect(existsSync(skillCuratorPaths().usageFile)).toBe(false);
  });

  it('a usage write failure does not break the injection hook', () => {
    // A regular file where the state directory must be makes the usage write fail.
    mkdirSync(omcHome, { recursive: true });
    writeFileSync(join(omcHome, 'state'), 'not a directory');
    const path = writeUserSkill('gamma', 'extracted', NOW);

    expect(() => markSkillsInjected('s1', [path], projectRoot)).not.toThrow();
  });
});

describe('curation plan and apply (sub-step b)', () => {
  it('plans archive, stale, active, skipped and report-only as specified', () => {
    const skills: CuratorSkill[] = [
      { path: '/u/A.md', scope: 'user', source: 'extracted', mtimeMs: NOW - 90 * DAY },
      { path: '/u/B.md', scope: 'user', source: 'extracted', mtimeMs: NOW - 90 * DAY },
      { path: '/u/C.md', scope: 'user', source: 'extracted', mtimeMs: NOW - 3 * DAY },
      { path: '/u/D.md', scope: 'user', source: 'extracted', mtimeMs: NOW - 90 * DAY },
      { path: '/u/E.md', scope: 'user', source: 'manual', mtimeMs: NOW - 90 * DAY },
    ];
    const usage: SkillUsageMap = {
      '/u/A.md': usageRecord({ injections: 4, lastInjected: NOW - 31 * DAY }),
      '/u/B.md': usageRecord({ injections: 4, lastInjected: NOW - 15 * DAY }),
      '/u/D.md': usageRecord({ injections: 4, lastInjected: NOW - 40 * DAY, pinned: true }),
      '/u/E.md': usageRecord({ injections: 4, lastInjected: NOW - 40 * DAY }),
    };

    const decisions = Object.fromEntries(
      planCuration(NOW, skills, usage, TRACKING_STARTED_AT, DEFAULT_CURATION_CONFIG).map((e): [string, string] => [e.path, e.decision]),
    );

    expect(decisions).toEqual({
      '/u/A.md': 'archive',
      '/u/B.md': 'stale',
      '/u/C.md': 'active',
      '/u/D.md': 'skipped',
      '/u/E.md': 'report',
    });
  });

  it('reports project skills and skips locked skills', () => {
    const skills: CuratorSkill[] = [
      { path: '/p/.omc/skills/P.md', scope: 'project', source: 'extracted', mtimeMs: NOW - 90 * DAY },
      { path: '/u/L.md', scope: 'user', source: 'extracted', mtimeMs: NOW - 90 * DAY },
    ];
    const usage: SkillUsageMap = {
      '/u/L.md': usageRecord({ lastInjected: NOW - 90 * DAY, locked: true }),
    };

    const decisions = Object.fromEntries(
      planCuration(NOW, skills, usage, TRACKING_STARTED_AT).map((e): [string, string] => [e.path, e.decision]),
    );

    expect(decisions).toEqual({ '/p/.omc/skills/P.md': 'report', '/u/L.md': 'skipped' });
  });

  it('archives a file outside the skill directories, records its sha256 in the ledger, and no longer lists it', () => {
    const archivedSource = writeUserSkill('A', 'extracted', NOW - 90 * DAY);
    const bytes = readFileSync(archivedSource);
    writeUsage({ [archivedSource]: usageRecord({ lastInjected: NOW - 31 * DAY }) });

    const skills = scanCuratorSkills(projectRoot, 'user');
    const plan = planCuration(NOW, skills, readSkillUsage(), TRACKING_STARTED_AT);
    const result = applyCuration(plan, NOW);

    expect(result.archived).toEqual([archivedSource]);
    expect(existsSync(archivedSource)).toBe(false);
    expect(scanCuratorSkills(projectRoot, 'user').map((s) => s.path)).not.toContain(archivedSource);

    const row = readLedger().find((r) => r.action === 'archive' && r.path === archivedSource);
    expect(row).toBeDefined();
    expect(row?.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(readSkillUsage()[archivedSource].state).toBe('archived');
    expect(readdirSync(skillCuratorPaths().archiveDir)).toHaveLength(1);
  });
});

describe('lock state and writer refusal (sub-step d)', () => {
  it('setSkillFlag stores the flag and isSkillLocked reads it', () => {
    const path = writeUserSkill('locked', 'extracted', NOW);

    setSkillFlag(path, 'locked', true, NOW);
    expect(isSkillLocked(path)).toBe(true);

    setSkillFlag(path, 'locked', false, NOW);
    expect(isSkillLocked(path)).toBe(false);
  });

  it('writeSkill refuses to overwrite a locked file with the word locked', () => {
    const request = {
      problem: 'Parser fails on empty input',
      solution: 'Guard the empty case',
      triggers: ['empty input'],
      targetScope: 'project' as const,
    };
    const first = writeSkill(request, projectRoot, 'empty-parser');
    expect(first.success).toBe(true);
    const path = first.path as string;
    setSkillFlag(path, 'locked', true, NOW);

    const second = writeSkill(request, projectRoot, 'empty-parser');

    expect(second.success).toBe(false);
    expect(second.error).toMatch(/locked/);
    expect(readFileSync(path, 'utf8')).toContain('Parser fails on empty input');
  });

  it('writeSkill ignores the lock without OMC_SKILL_CURATOR=1', () => {
    const request = {
      problem: 'Parser fails on empty input',
      solution: 'Guard the empty case',
      triggers: ['empty input'],
      targetScope: 'project' as const,
    };
    const first = writeSkill(request, projectRoot, 'switch-off-skill');
    const path = first.path as string;
    setSkillFlag(path, 'locked', true, NOW);
    delete process.env.OMC_SKILL_CURATOR;

    const second = writeSkill(request, projectRoot, 'switch-off-skill');

    expect(second.error).not.toMatch(/locked/);
  });
});

describe('run schedule (sub-step e)', () => {
  it('seeds lastRunAt on the first observation and does not run', () => {
    expect(shouldRun({ lastRunAt: null }, NOW)).toBe(false);
    expect(JSON.parse(readFileSync(skillCuratorPaths().stateFile, 'utf8')).lastRunAt).toBe(NOW);
  });

  it('runs after 8 days since the last run when the previous session started 3 hours ago', () => {
    expect(shouldRun({ lastRunAt: NOW - 8 * DAY, previousSessionStartAt: NOW - 3 * HOUR }, NOW)).toBe(true);
  });

  it('does not run when the previous session started 30 minutes ago', () => {
    expect(shouldRun({ lastRunAt: NOW - 8 * DAY, previousSessionStartAt: NOW - 30 * 60 * 1000 }, NOW)).toBe(false);
  });

  it('does not run before 7 days since the last run', () => {
    expect(shouldRun({ lastRunAt: NOW - 6 * DAY, previousSessionStartAt: NOW - 3 * HOUR }, NOW)).toBe(false);
  });
});

describe('idle clock (sub-step e)', () => {
  it('idles a never-injected skill from the start of tracking, not from its old mtime', () => {
    const skills: CuratorSkill[] = [{ path: '/u/N.md', scope: 'user', source: 'extracted', mtimeMs: NOW - 60 * DAY }];

    const [entry] = planCuration(NOW, skills, {}, NOW - 1 * DAY, DEFAULT_CURATION_CONFIG);

    expect(entry.decision).toBe('active');
    expect(entry.idleDays).toBeCloseTo(1, 5);
  });

  it('counts the 30-day archive window from the start of tracking for a never-injected skill', () => {
    const skills: CuratorSkill[] = [{ path: '/u/N.md', scope: 'user', source: 'extracted', mtimeMs: NOW - 90 * DAY }];

    const [entry] = planCuration(NOW, skills, {}, NOW - 20 * DAY, DEFAULT_CURATION_CONFIG);

    expect(entry.decision).toBe('stale');
    expect(entry.idleDays).toBeCloseTo(20, 5);
  });

  it('records the tracking start once, at the first session start with the switch on', () => {
    runSkillCuratorAtSessionStart(NOW);
    runSkillCuratorAtSessionStart(NOW + 3 * DAY);

    expect(readSchedule().trackingStartedAt).toBe(NOW);
  });

  it('does not archive a skill that was already old when the switch was turned on', () => {
    const old = writeUserSkill('old', 'extracted', NOW - 60 * DAY);
    expect(runSkillCuratorAtSessionStart(NOW)).toBeNull();

    // The first session start 8 days later follows a gap of 8 days: the gap starts a new observation run and no pass runs.
    expect(runSkillCuratorAtSessionStart(NOW + 8 * DAY)).toBeNull();
    expect(existsSync(old)).toBe(true);
  });

  it('does not archive a skill used during a gap in observation when the switch comes back on', () => {
    const old = writeUserSkill('gap', 'extracted', NOW - 400 * DAY);
    const { stateFile, usageFile } = skillCuratorPaths();
    mkdirSync(join(stateFile, '..'), { recursive: true });
    writeFileSync(
      stateFile,
      JSON.stringify({ lastRunAt: NOW - 200 * DAY, sessionStartAt: NOW - 200 * DAY, trackingStartedAt: NOW - 400 * DAY }),
    );
    writeFileSync(usageFile, JSON.stringify({ [old]: usageRecord({ lastInjected: NOW - 200 * DAY }) }));

    expect(runSkillCuratorAtSessionStart(NOW)).toBeNull();

    expect(existsSync(old)).toBe(true);
    expect(readSchedule().trackingStartedAt).toBe(NOW);
  });

});

describe('restore and archive (review fix)', () => {
  it('does not archive a restored skill again on the next pass', () => {
    const path = writeUserSkill('restored', 'extracted', NOW - 60 * DAY);
    recordSkillUsage([path], NOW - 31 * DAY);
    const archive = archiveSkill(path, NOW);
    restoreSkill(archive, path, NOW);

    const [entry] = planCuration(
      NOW + 8 * DAY,
      [{ path, scope: 'user', source: 'extracted', mtimeMs: NOW - 60 * DAY }],
      readSkillUsage(),
      NOW - 365 * DAY,
    );

    expect(existsSync(path)).toBe(true);
    expect(entry.decision).not.toBe('archive');
  });

  it('archive removes a copy-style Claude Code compat entry and restore recreates it', async () => {
    const claudeDir = join(tmp, 'claude');
    const savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    vi.resetModules();
    try {
      const learnedDir = join(claudeDir, 'skills', 'omc-learned');
      const learned = join(learnedDir, 'compat.md');
      const compat = join(claudeDir, 'skills', 'compat', 'SKILL.md');
      mkdirSync(learnedDir, { recursive: true });
      writeFileSync(learned, skillBody('compat', 'extracted'));
      mkdirSync(join(compat, '..'), { recursive: true });
      writeFileSync(compat, skillBody('compat', 'extracted'));
      const curator = await import('../hooks/learner/curator.js');

      const archive = curator.archiveSkill(learned, NOW);

      expect(existsSync(learned)).toBe(false);
      expect(existsSync(compat)).toBe(false);

      curator.restoreSkill(archive, learned, NOW);

      expect(existsSync(learned)).toBe(true);
      expect(existsSync(compat)).toBe(true);
    } finally {
      if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
      vi.resetModules();
    }
  });
});
