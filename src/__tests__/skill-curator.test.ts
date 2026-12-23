/**
 * Skill curator core: usage counter (bridge), curation plan and apply, lock state, writer refusal, run schedule, restore and archive.
 * Every test runs with its own OMC_HOME and project directory. OMC_SKILL_CURATOR=1 is set unless a test says otherwise.
 */

import { createHash } from 'crypto';
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { markSkillsInjected } from '../hooks/learner/bridge.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync, withFileLockSync } from '../lib/file-lock.js';
import {
  DEFAULT_CURATION_CONFIG,
  applyCuration,
  archiveSkill,
  idleClockStart,
  isObservationGap,
  isSkillLocked,
  latestArchiveOf,
  listArchived,
  markCurationRun,
  planCuration,
  purgeArchived,
  readCuratorSessions,
  readLedger,
  readSchedule,
  readSkillUsage,
  recordSkillCuratorSessionEnd,
  recordSkillUsage,
  registerSkillCuratorSession,
  restoreSkill,
  setSkillFlag,
  shouldRun,
  skillCuratorPaths,
  writeSchedule,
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
  it('ends the observation run when a skill was injected while the switch was off', () => {
    const path = writeUserSkill('off-use', 'extracted', NOW - 90 * DAY);
    writeSchedule({ lastRunAt: NOW - 8 * DAY, sessionStartAt: NOW - 5 * DAY, activityWhileDisabledAt: null, trackingStartedAt: NOW - 60 * DAY });

    delete process.env.OMC_SKILL_CURATOR;
    markSkillsInjected('off-session', [path], projectRoot);
    process.env.OMC_SKILL_CURATOR = '1';

    const schedule = readSchedule();
    expect(schedule.activityWhileDisabledAt).not.toBeNull();
    expect(isObservationGap(schedule, NOW)).toBe(true);
  });

  it('starts a new observation run at the next enabled session start after unobserved use', () => {
    writeSchedule({
      lastRunAt: NOW - 8 * DAY,
      sessionStartAt: NOW - 5 * DAY,
      activityWhileDisabledAt: NOW - DAY,
      trackingStartedAt: NOW - 60 * DAY,
    });

    expect(runSkillCuratorAtSessionStart(NOW)).toBeNull();

    const schedule = readSchedule();
    expect(schedule.trackingStartedAt).toBe(NOW);
    expect(schedule.sessionStartAt).toBe(NOW);
    expect(schedule.activityWhileDisabledAt).toBeNull();
  });

  it('treats a skill written after its last injection as a new generation', () => {
    const path = writeUserSkill('reborn', 'extracted', NOW - 90 * DAY);
    utimesSync(path, NOW / 1000, NOW / 1000);
    const usage = { [path]: usageRecord({ lastInjected: NOW - 40 * DAY, state: 'archived' }) };

    const [entry] = planCuration(
      NOW,
      [{ path, scope: 'user', source: 'extracted', mtimeMs: NOW }],
      usage,
      NOW - 100 * DAY,
    );

    expect(entry.decision).toBe('active');
    expect(entry.idleDays).toBe(0);
  });

  it('counts a skill once per new session: two sessions give 2, a repeat in the same session gives 1 more only if new', () => {
    const path = writeUserSkill('alpha', 'extracted', NOW - 40 * DAY);

    markSkillsInjected('s1', [path], projectRoot);
    markSkillsInjected('s2', [path], projectRoot);
    expect(readSkillUsage()[path].injections).toBe(2);

    markSkillsInjected('s1', [path], projectRoot);
    expect(readSkillUsage()[path].injections).toBe(2);
  });

  it('does not count a second injection in the same session after the session cache expires', () => {
    const path = writeUserSkill('long-session', 'extracted', NOW - 40 * DAY);
    const now = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      markSkillsInjected('long', [path], projectRoot);
      now.mockReturnValue(NOW + 2 * HOUR);
      markSkillsInjected('long', [path], projectRoot);
    } finally {
      now.mockRestore();
    }

    expect(readSkillUsage()[path].injections).toBe(1);
  });

  it('refreshes lastInjected when a counted session injects the skill again', () => {
    const path = writeUserSkill('daily', 'extracted', NOW - 60 * DAY);
    const now = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      markSkillsInjected('daily-session', [path], projectRoot);
      now.mockReturnValue(NOW + 30 * DAY);
      markSkillsInjected('daily-session', [path], projectRoot);
    } finally {
      now.mockRestore();
    }

    const usage = readSkillUsage();
    expect(usage[path].injections).toBe(1);
    expect(usage[path].lastInjected).toBe(NOW + 30 * DAY);
    const [entry] = planCuration(
      NOW + 30 * DAY,
      [{ path, scope: 'user', source: 'extracted', mtimeMs: NOW - 60 * DAY }],
      usage,
      NOW - 60 * DAY,
    );
    expect(entry.decision).toBe('active');
  });

  it('writes no usage file without OMC_SKILL_CURATOR=1', () => {
    delete process.env.OMC_SKILL_CURATOR;
    const path = writeUserSkill('beta', 'extracted', NOW);

    markSkillsInjected('s1', [path], projectRoot);

    expect(existsSync(skillCuratorPaths().usageFile)).toBe(false);
  });

  it('refuses to write usage over a file that does not parse, and leaves it unchanged', () => {
    const { usageFile } = skillCuratorPaths();
    mkdirSync(dirname(usageFile), { recursive: true });
    writeFileSync(usageFile, '{not json');
    const path = writeUserSkill('corrupt', 'extracted', NOW);

    expect(() => recordSkillUsage([path], NOW)).toThrow();
    expect(readFileSync(usageFile, 'utf8')).toBe('{not json');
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

  it('finds learned skills under a configured CLAUDE_CONFIG_DIR', async () => {
    const claudeDir = join(tmp, 'claude-config');
    const learned = join(claudeDir, 'skills', 'omc-learned', 'configured.md');
    mkdirSync(dirname(learned), { recursive: true });
    writeFileSync(learned, skillBody('configured', 'extracted'));
    const savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    vi.resetModules();
    try {
      const scan = await import('../hooks/learner/curator-scan.js');

      expect(scan.scanCuratorSkills(projectRoot, 'user').map((skill) => skill.path)).toContain(learned);
    } finally {
      if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
      vi.resetModules();
    }
  });

  it('archives the file, records its sha256 in the ledger, and marks it archived', () => {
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

  it('reserves an archive name under the curator lifecycle lock, so concurrent archives cannot overwrite one another', () => {
    const path = writeUserSkill('guarded', 'extracted', NOW - 90 * DAY);
    mkdirSync(skillCuratorPaths().root, { recursive: true });
    const lock = acquireFileLockSync(lockPathFor(join(skillCuratorPaths().root, 'lifecycle')));
    expect(lock).not.toBeNull();
    try {
      expect(() => archiveSkill(path, NOW)).toThrow(/file lock/);
    } finally {
      releaseFileLockSync(lock!);
    }
    expect(existsSync(path)).toBe(true);

    const archive = archiveSkill(path, NOW);

    expect(existsSync(path)).toBe(false);
    expect(existsSync(archive)).toBe(true);
  });

  it('keeps the rest of the pass when one planned archive fails, and reports it', () => {
    const gone = writeUserSkill('gone', 'extracted', NOW - 90 * DAY);
    const kept = writeUserSkill('kept', 'extracted', NOW - 90 * DAY);
    writeUsage({
      [gone]: usageRecord({ lastInjected: NOW - 31 * DAY }),
      [kept]: usageRecord({ lastInjected: NOW - 31 * DAY }),
    });
    const skills: CuratorSkill[] = [gone, kept].map((path) => ({ path, scope: 'user', source: 'extracted', mtimeMs: NOW - 90 * DAY }));
    const plan = planCuration(NOW, skills, readSkillUsage(), TRACKING_STARTED_AT);
    rmSync(gone);

    const result = applyCuration(plan, NOW);

    expect(result.archived).toEqual([kept]);
    expect(result.failed.map((failure) => failure.path)).toEqual([gone]);
    expect(existsSync(kept)).toBe(false);
  });

  it('rechecks pinned and locked flags when a planned archive runs', () => {
    const path = writeUserSkill('protected-late', 'extracted', NOW - 90 * DAY);
    writeUsage({ [path]: usageRecord({ lastInjected: NOW - 31 * DAY }) });
    const plan = planCuration(NOW, [{ path, scope: 'user', source: 'extracted', mtimeMs: NOW - 90 * DAY }], readSkillUsage(), TRACKING_STARTED_AT);
    setSkillFlag(path, 'locked', true, NOW);

    const result = applyCuration(plan, NOW);

    expect(existsSync(path)).toBe(true);
    expect(result.failed.map((failure) => failure.path)).toEqual([path]);
    expect(result.failed[0].reason).toMatch(/locked skills are not archived/);
  });

  it('does not apply a planned archive after the skill was injected', () => {
    const path = writeUserSkill('used-late', 'extracted', NOW - 90 * DAY);
    writeUsage({ [path]: usageRecord({ lastInjected: NOW - 31 * DAY }) });
    const plan = planCuration(NOW, [{ path, scope: 'user', source: 'extracted', mtimeMs: NOW - 90 * DAY }], readSkillUsage(), TRACKING_STARTED_AT);
    recordSkillUsage([path], NOW);

    const result = applyCuration(plan, NOW, TRACKING_STARTED_AT);

    expect(existsSync(path)).toBe(true);
    expect(result.failed.map((failure) => failure.path)).toEqual([path]);
    expect(result.failed[0].reason).toMatch(/no longer idle for archive/);
  });

  it('applies the stale state to the usage map', () => {
    const path = writeUserSkill('stale', 'extracted', NOW - 90 * DAY);
    writeUsage({ [path]: usageRecord({ lastInjected: NOW - 15 * DAY }) });
    const plan = planCuration(NOW, [{ path, scope: 'user', source: 'extracted', mtimeMs: NOW - 90 * DAY }], readSkillUsage(), TRACKING_STARTED_AT);

    applyCuration(plan, NOW);

    expect(readSkillUsage()[path].state).toBe('stale');
  });
});

describe('lock state (sub-step d)', () => {
  it('setSkillFlag stores the flag and isSkillLocked reads it', () => {
    const path = writeUserSkill('locked', 'extracted', NOW);

    setSkillFlag(path, 'locked', true, NOW);
    expect(isSkillLocked(path)).toBe(true);

    setSkillFlag(path, 'locked', false, NOW);
    expect(isSkillLocked(path)).toBe(false);
  });

  it('writeSkill never overwrites an existing skill file, locked or not', () => {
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
    const before = readFileSync(path, 'utf8');

    const second = writeSkill(request, projectRoot, 'empty-parser');

    expect(second.success).toBe(false);
    expect(second.error).toBe('Skill file already exists: empty-parser.md');
    expect(readFileSync(path, 'utf8')).toBe(before);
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

  it('does not run while a session started more than two hours ago is still active', () => {
    const activeSessions = { old: NOW - 3 * HOUR };

    expect(shouldRun(
      { lastRunAt: NOW - 8 * DAY, previousSessionStartAt: NOW - 4 * HOUR, activeSessions },
      NOW,
      'current',
    )).toBe(false);
  });

  it('ignores the caller session in the active check but not another live session', () => {
    const activeSessions = { current: NOW - 10 * 1000, old: NOW - 3 * HOUR };

    expect(shouldRun(
      { lastRunAt: NOW - 8 * DAY, previousSessionStartAt: NOW - 4 * HOUR, activeSessions },
      NOW,
      'current',
    )).toBe(false);
    expect(shouldRun(
      { lastRunAt: NOW - 8 * DAY, previousSessionStartAt: NOW - 4 * HOUR, activeSessions: { current: NOW - 10 * 1000 } },
      NOW,
      'current',
    )).toBe(true);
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

  it('rolls the archived copy back when the usage update fails, so the restore is retryable', () => {
    const path = writeUserSkill('rollback', 'extracted', NOW - 60 * DAY);
    const archive = archiveSkill(path, NOW);
    writeFileSync(skillCuratorPaths().usageFile, '{not json');

    expect(() => restoreSkill(archive, path, NOW)).toThrow();

    expect(existsSync(path)).toBe(false);
    expect(existsSync(archive)).toBe(true);
  });

  it('archives a skill reached through a symlinked omc-learned root and removes its compat entry', async () => {
    const claudeDir = join(tmp, 'claude-symlink');
    const learnedDir = join(claudeDir, 'skills', 'omc-learned');
    const savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    vi.resetModules();
    try {
      mkdirSync(learnedDir, { recursive: true });
      const source = join(learnedDir, 'sym.md');
      writeFileSync(source, skillBody('sym', 'extracted'));
      mkdirSync(omcHome, { recursive: true });
      symlinkSync(learnedDir, userDir, 'dir');
      const compat = await import('../utils/user-skill-compat.js');
      expect(compat.ensureClaudeCodeUserSkillCompat('sym', source)).toBe(true);
      const entry = join(claudeDir, 'skills', 'sym', 'SKILL.md');
      expect(existsSync(entry)).toBe(true);
      const curator = await import('../hooks/learner/curator.js');

      curator.archiveSkill(join(userDir, 'sym.md'), NOW);

      expect(existsSync(entry)).toBe(false);
      expect(existsSync(join(userDir, 'sym.md'))).toBe(false);
    } finally {
      if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
      vi.resetModules();
    }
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

  it('archive removes a symlink compat entry and keeps an edited entry it did not write', async () => {
    const claudeDir = join(tmp, 'claude');
    const savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    vi.resetModules();
    try {
      const learnedDir = join(claudeDir, 'skills', 'omc-learned');
      const learned = join(learnedDir, 'linked.md');
      mkdirSync(learnedDir, { recursive: true });
      writeFileSync(learned, skillBody('linked', 'extracted'));
      const compatModule = await import('../utils/user-skill-compat.js');
      expect(compatModule.ensureClaudeCodeUserSkillCompat('linked', learned)).toBe(true);
      const linked = join(claudeDir, 'skills', 'linked', 'SKILL.md');
      expect(lstatSync(linked).isSymbolicLink()).toBe(true);
      const curator = await import('../hooks/learner/curator.js');

      curator.archiveSkill(learned, NOW);

      expect(existsSync(linked)).toBe(false);

      const learnedEdited = join(learnedDir, 'edited.md');
      const edited = join(claudeDir, 'skills', 'edited', 'SKILL.md');
      writeFileSync(learnedEdited, skillBody('edited', 'extracted'));
      mkdirSync(join(edited, '..'), { recursive: true });
      writeFileSync(edited, 'entry edited by the user');

      curator.archiveSkill(learnedEdited, NOW);

      expect(readFileSync(edited, 'utf8')).toBe('entry edited by the user');
    } finally {
      if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
      vi.resetModules();
    }
  });

  it('archives a nested omc-learned skill, removes its compat entry and directory, and restore recreates them', async () => {
    const claudeDir = join(tmp, 'claude');
    const savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    vi.resetModules();
    try {
      const nestedDir = join(claudeDir, 'skills', 'omc-learned', 'nested');
      const learned = join(nestedDir, 'SKILL.md');
      mkdirSync(nestedDir, { recursive: true });
      writeFileSync(learned, skillBody('nested', 'extracted'));
      const compatModule = await import('../utils/user-skill-compat.js');
      expect(compatModule.ensureClaudeCodeUserSkillCompat('nested', learned)).toBe(true);
      const compat = join(claudeDir, 'skills', 'nested', 'SKILL.md');
      const curator = await import('../hooks/learner/curator.js');

      const archive = curator.archiveSkill(learned, NOW);

      expect(existsSync(compat)).toBe(false);
      expect(existsSync(nestedDir)).toBe(false);

      curator.restoreSkill(archive, learned, NOW);

      expect(existsSync(learned)).toBe(true);
      expect(existsSync(compat)).toBe(true);
    } finally {
      if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
      vi.resetModules();
    }
  });

  it('finds the latest archive of a skill by its path when another nested skill has the same file name', () => {
    const a = join(userDir, 'a', 'SKILL.md');
    const b = join(userDir, 'b', 'SKILL.md');
    mkdirSync(join(userDir, 'a'), { recursive: true });
    mkdirSync(join(userDir, 'b'), { recursive: true });
    writeFileSync(a, skillBody('a', 'extracted'));
    writeFileSync(b, skillBody('b', 'extracted'));

    const archiveA = archiveSkill(a, NOW);
    const archiveB = archiveSkill(b, NOW);

    expect(archiveA).not.toBe(archiveB);
    expect(listArchived()).toHaveLength(2);
    expect(latestArchiveOf(a)?.archive).toBe(archiveA);
    expect(latestArchiveOf(b)?.archive).toBe(archiveB);
  });

  it('does not archive while another curator holds the lifecycle lock', () => {
    const path = writeUserSkill('contended', 'extracted', NOW - 90 * DAY);
    const { root } = skillCuratorPaths();
    mkdirSync(root, { recursive: true });

    withFileLockSync(lockPathFor(join(root, 'lifecycle')), () => {
      expect(() => archiveSkill(path, NOW)).toThrow(/Failed to acquire file lock/);
    });

    expect(existsSync(path)).toBe(true);
    expect(listArchived()).toEqual([]);
  });

  it('keeps valid ledger rows when a torn record follows them', () => {
    const path = writeUserSkill('torn', 'extracted', NOW - 60 * DAY);
    const archive = archiveSkill(path, NOW);
    appendFileSync(skillCuratorPaths().ledgerFile, '{"action":"archive"');

    expect(latestArchiveOf(path)?.archive).toBe(archive);

    restoreSkill(archive, path, NOW + DAY);
    expect(existsSync(path)).toBe(true);
  });

  it('starts a new ledger record after a torn record with no newline', () => {
    const first = writeUserSkill('first-torn', 'extracted', NOW - 60 * DAY);
    archiveSkill(first, NOW);
    appendFileSync(skillCuratorPaths().ledgerFile, '{"action":"archive"');

    const second = writeUserSkill('second-after-torn', 'extracted', NOW - 60 * DAY);
    const archive = archiveSkill(second, NOW + DAY);

    expect(latestArchiveOf(second)?.archive).toBe(archive);

    restoreSkill(archive, second, NOW + 2 * DAY);
    expect(existsSync(second)).toBe(true);
  });

  it('does not reuse an archive name that a restore freed', () => {
    const a = join(userDir, 'a', 'SKILL.md');
    const b = join(userDir, 'b', 'SKILL.md');
    mkdirSync(join(userDir, 'a'), { recursive: true });
    mkdirSync(join(userDir, 'b'), { recursive: true });
    writeFileSync(a, skillBody('a', 'extracted'));
    writeFileSync(b, skillBody('b', 'extracted'));
    const archiveA = archiveSkill(a, NOW);
    restoreSkill(archiveA, a, NOW);

    const archiveB = archiveSkill(b, NOW);

    expect(archiveB).not.toBe(archiveA);
    expect(latestArchiveOf(b)?.archive).toBe(archiveB);
    restoreSkill(archiveB, b, NOW);
    expect(existsSync(b)).toBe(true);
  });

  it('finds the older archive after the newest copy is purged', () => {
    const path = writeUserSkill('generations', 'extracted', NOW - 60 * DAY);
    const first = archiveSkill(path, NOW);
    writeFileSync(path, skillBody('generations', 'extracted'));
    const second = archiveSkill(path, NOW + DAY);
    purgeArchived(second, path, NOW + 2 * DAY);

    expect(latestArchiveOf(path)?.archive).toBe(first);

    restoreSkill(first, path, NOW + 3 * DAY);
    expect(existsSync(path)).toBe(true);
  });

  it('purges an archived file and records its sha256 in the ledger', () => {
    const path = writeUserSkill('purge', 'extracted', NOW - 60 * DAY);
    const archive = archiveSkill(path, NOW);
    expect(listArchived()).toEqual([basename(archive)]);

    purgeArchived(archive, path, NOW);

    expect(existsSync(archive)).toBe(false);
    expect(listArchived()).toEqual([]);
    expect(readLedger().find((row) => row.action === 'purge')?.sha256)
      .toBe(createHash('sha256').update(skillBody('purge', 'extracted')).digest('hex'));
  });
});

describe('archive rollback, staged purge and flag rollback', () => {
  it('moves the file and the compat entry back when the usage update fails during archive', async () => {
    const claudeDir = join(tmp, 'claude-rollback');
    const savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    vi.resetModules();
    vi.doMock('../lib/atomic-write.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../lib/atomic-write.js')>()),
      atomicWriteJsonSync: () => {
        throw new Error('usage write failed');
      },
    }));
    try {
      const learnedDir = join(claudeDir, 'skills', 'omc-learned');
      const learned = join(learnedDir, 'rolled.md');
      const compat = join(claudeDir, 'skills', 'rolled', 'SKILL.md');
      mkdirSync(learnedDir, { recursive: true });
      writeFileSync(learned, skillBody('rolled', 'extracted'));
      const compatModule = await import('../utils/user-skill-compat.js');
      expect(compatModule.ensureClaudeCodeUserSkillCompat('rolled', learned)).toBe(true);
      const curator = await import('../hooks/learner/curator.js');
      writeUsage({ [learned]: usageRecord() });

      expect(() => curator.archiveSkill(learned, NOW)).toThrow('usage write failed');

      expect(existsSync(learned)).toBe(true);
      expect(existsSync(compat)).toBe(true);
      expect(curator.listArchived()).toEqual([]);
      expect(curator.readLedger().map((row) => row.action)).toEqual(['archive', 'archive-rollback']);
    } finally {
      vi.doUnmock('../lib/atomic-write.js');
      if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
      vi.resetModules();
    }
  });

  it('moves the file and the compat entry back when the ledger cannot be written during archive', async () => {
    const claudeDir = join(tmp, 'claude-ledger-dir');
    const savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    vi.resetModules();
    try {
      const learnedDir = join(claudeDir, 'skills', 'omc-learned');
      const learned = join(learnedDir, 'ledger-dir.md');
      const compat = join(claudeDir, 'skills', 'ledger-dir', 'SKILL.md');
      mkdirSync(learnedDir, { recursive: true });
      writeFileSync(learned, skillBody('ledger-dir', 'extracted'));
      const compatModule = await import('../utils/user-skill-compat.js');
      expect(compatModule.ensureClaudeCodeUserSkillCompat('ledger-dir', learned)).toBe(true);
      const curator = await import('../hooks/learner/curator.js');
      writeUsage({ [learned]: usageRecord() });
      const { ledgerFile } = curator.skillCuratorPaths();
      rmSync(ledgerFile, { force: true });
      mkdirSync(ledgerFile, { recursive: true });

      expect(() => curator.archiveSkill(learned, NOW)).toThrow();

      expect(existsSync(learned)).toBe(true);
      expect(existsSync(compat)).toBe(true);
      expect(curator.readSkillUsage()[learned]?.state).toBe('active');
      expect(curator.listArchived()).toEqual([]);
    } finally {
      if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
      vi.resetModules();
    }
  });

  it('keeps an archived skill restorable when the usage write fails and the file cannot go back', async () => {
    const learned = writeUserSkill('interrupted', 'extracted', NOW - 60 * DAY);
    const content = skillBody('interrupted', 'extracted');
    vi.resetModules();
    let failNextWrite = true;
    vi.doMock('../lib/atomic-write.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../lib/atomic-write.js')>();
      return {
        ...actual,
        atomicWriteJsonSync: (...args: Parameters<typeof actual.atomicWriteJsonSync>) => {
          if (!failNextWrite) return actual.atomicWriteJsonSync(...args);
          failNextWrite = false;
          // A concurrent learner recreates the skill at the archived path, so the rollback cannot move the file back.
          writeFileSync(learned, skillBody('recreated', 'manual'));
          throw new Error('usage write failed');
        },
      };
    });
    try {
      const curator = await import('../hooks/learner/curator.js');
      writeUsage({ [learned]: usageRecord() });

      expect(() => curator.archiveSkill(learned, NOW)).toThrow('usage write failed');

      const archive = curator.latestArchiveOf(learned)?.archive ?? '';
      expect(existsSync(archive)).toBe(true);
      expect(readFileSync(archive, 'utf8')).toBe(content);

      rmSync(learned);
      curator.restoreSkill(archive, learned, NOW + DAY);
      expect(readFileSync(learned, 'utf8')).toBe(content);
    } finally {
      vi.doUnmock('../lib/atomic-write.js');
      vi.resetModules();
    }
  });

  it('rolls back only the flag a failed change set', () => {
    const path = writeUserSkill('flag-field', 'extracted', NOW - 60 * DAY);
    const before = usageRecord({ injections: 7, adopted: true });
    writeUsage({ [path]: before });
    rmSync(skillCuratorPaths().ledgerFile, { force: true });
    mkdirSync(skillCuratorPaths().ledgerFile, { recursive: true });

    expect(() => setSkillFlag(path, 'pinned', true, NOW)).toThrow();

    expect(readSkillUsage()[path]).toEqual(before);
  });

  it('deletes the usage record a flag change created when its ledger row cannot be written', () => {
    const path = writeUserSkill('flag-new-record', 'extracted', NOW - 60 * DAY);
    rmSync(skillCuratorPaths().ledgerFile, { force: true });
    mkdirSync(skillCuratorPaths().ledgerFile, { recursive: true });

    expect(() => setSkillFlag(path, 'pinned', true, NOW)).toThrow();

    expect(readSkillUsage()[path]).toBeUndefined();
  });

  it('restores the whole archived record of a rolled back flag change when nothing changed it since', () => {
    const path = writeUserSkill('archived-untouched', 'extracted', NOW - 60 * DAY);
    const before = usageRecord({ state: 'archived', adopted: true, injections: 4 });
    writeUsage({ [path]: before });
    rmSync(skillCuratorPaths().ledgerFile, { force: true });
    mkdirSync(skillCuratorPaths().ledgerFile, { recursive: true });

    expect(() => setSkillFlag(path, 'pinned', true, NOW)).toThrow();

    expect(readSkillUsage()[path]).toEqual(before);
  });

  it('keeps a record that changed during a rolled back flag change and resets only the flag', async () => {
    const path = writeUserSkill('archived-moved-on', 'extracted', NOW - 60 * DAY);
    writeUsage({ [path]: usageRecord({ state: 'archived', adopted: true }) });
    rmSync(skillCuratorPaths().ledgerFile, { force: true });
    mkdirSync(skillCuratorPaths().ledgerFile, { recursive: true });
    let movedOn = true;
    vi.resetModules();
    vi.doMock('../lib/atomic-write.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../lib/atomic-write.js')>();
      return {
        ...actual,
        atomicWriteJsonSync: (...args: Parameters<typeof actual.atomicWriteJsonSync>) => {
          actual.atomicWriteJsonSync(...args);
          if (movedOn) {
            // A concurrent learner writes the record after the flag change and before its ledger row fails.
            movedOn = false;
            writeUsage({ [path]: usageRecord({ injections: 9 }) });
          }
        },
      };
    });
    try {
      const curator = await import('../hooks/learner/curator.js');

      expect(() => curator.setSkillFlag(path, 'pinned', true, NOW)).toThrow();

      const after = curator.readSkillUsage()[path];
      expect(after?.injections).toBe(9);
      expect(after?.state).toBe('active');
      expect(after?.pinned).toBeFalsy();
    } finally {
      vi.doUnmock('../lib/atomic-write.js');
      vi.resetModules();
    }
  });

  /**
   * Archives an older copy of a skill, then archives a newer copy at the same path while its usage write fails. The newer
   * copy goes back to the path and its archive row is compensated. The archive module is loaded under the failing write.
   */
  async function newerArchiveRolledBack(name: string) {
    const path = writeUserSkill(name, 'extracted', NOW - 60 * DAY);
    const older = archiveSkill(path, NOW - DAY);
    const olderContent = readFileSync(older);
    writeFileSync(path, skillBody(name, 'manual'));
    let failNextWrite = true;
    vi.resetModules();
    vi.doMock('../lib/atomic-write.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../lib/atomic-write.js')>();
      return {
        ...actual,
        atomicWriteJsonSync: (...args: Parameters<typeof actual.atomicWriteJsonSync>) => {
          if (!failNextWrite) return actual.atomicWriteJsonSync(...args);
          failNextWrite = false;
          throw new Error('usage write failed');
        },
      };
    });
    const curator = await import('../hooks/learner/curator.js');
    const { skillCuratorCommand } = await import('../cli/commands/skill-curator.js');
    expect(() => curator.archiveSkill(path, NOW)).toThrow('usage write failed');
    return { skillCuratorCommand, path, older, olderContent };
  }

  it('restores an older archived copy through the command after a later archive of the same path was rolled back', async () => {
    const { skillCuratorCommand, path, older, olderContent } = await newerArchiveRolledBack('restore-older');
    try {
      expect(existsSync(path)).toBe(true);
      // The rolled back copy holds the path; removing it frees the path for the older copy.
      rmSync(path);
      const errors: string[] = [];
      expect(skillCuratorCommand(['restore', path], { now: NOW, cwd: tmp, out: () => {}, err: (line) => errors.push(line) })).toBe(0);
      expect(readFileSync(path).equals(olderContent)).toBe(true);
      expect(existsSync(older)).toBe(false);
    } finally {
      vi.doUnmock('../lib/atomic-write.js');
      vi.resetModules();
    }
  });

  it('purges the older archived copy through the command after a later archive of the same path was rolled back', async () => {
    const { skillCuratorCommand, path, older } = await newerArchiveRolledBack('purge-older');
    try {
      const errors: string[] = [];
      expect(skillCuratorCommand(['purge', path, '--yes'], { now: NOW, cwd: tmp, out: () => {}, err: (line) => errors.push(line) })).toBe(0);
      expect(existsSync(older)).toBe(false);
      expect(existsSync(path)).toBe(true);
    } finally {
      vi.doUnmock('../lib/atomic-write.js');
      vi.resetModules();
    }
  });

  it('applyCuration leaves the archived record of a missing file as it is', () => {
    const path = join(userDir, 'missing.md');
    writeUsage({ [path]: usageRecord({ state: 'archived' }) });

    applyCuration([{ path, decision: 'active', idleDays: 0, reason: 'recently used' }], NOW);

    expect(readSkillUsage()[path]?.state).toBe('archived');
  });

  it('keeps the archived file in place when the purge ledger row cannot be written', () => {
    const path = writeUserSkill('purge-fail', 'extracted', NOW - 60 * DAY);
    const archive = archiveSkill(path, NOW);
    rmSync(skillCuratorPaths().ledgerFile, { force: true });
    mkdirSync(skillCuratorPaths().ledgerFile, { recursive: true });

    expect(() => purgeArchived(archive, path, NOW)).toThrow();

    expect(existsSync(archive)).toBe(true);
  });

  it('completes an interrupted purge whose ledger row was already written', () => {
    const path = writeUserSkill('purge-done', 'extracted', NOW - 60 * DAY);
    const archive = archiveSkill(path, NOW);
    const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
    renameSync(archive, `${archive}.purging`);
    appendFileSync(skillCuratorPaths().ledgerFile, `${JSON.stringify({ action: 'purge', path, archive, sha256, at: NOW })}\n`);

    expect(() => purgeArchived(archive, path, NOW)).not.toThrow();

    expect(readdirSync(dirname(archive)).filter((name) => name.includes('purge-done'))).toEqual([]);
    expect(readLedger().filter((row) => row.action === 'purge')).toHaveLength(1);
  });

  it('finishes a staged purge whose copy has the same bytes as the archive file', () => {
    const path = writeUserSkill('purge-same', 'extracted', NOW - 60 * DAY);
    const archive = archiveSkill(path, NOW);
    copyFileSync(archive, `${archive}.purging`);

    expect(() => purgeArchived(archive, path, NOW)).not.toThrow();

    expect(existsSync(archive)).toBe(false);
    expect(existsSync(`${archive}.purging`)).toBe(false);
    expect(readLedger().filter((row) => row.action === 'purge')).toHaveLength(1);
  });

  it('returns a staged archive without a purge row to the archive and purges it from the start', () => {
    const path = writeUserSkill('purge-back', 'extracted', NOW - 60 * DAY);
    const archive = archiveSkill(path, NOW);
    const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
    renameSync(archive, `${archive}.purging`);

    purgeArchived(archive, path, NOW);

    expect(readdirSync(dirname(archive)).filter((name) => name.includes('purge-back'))).toEqual([]);
    expect(readLedger().filter((row) => row.action === 'purge')).toEqual([expect.objectContaining({ archive, sha256 })]);
  });

  it('restores the previous flag when the ledger row for the change cannot be written', () => {
    const path = writeUserSkill('flag-fail', 'extracted', NOW - 60 * DAY);
    writeUsage({ [path]: usageRecord() });
    rmSync(skillCuratorPaths().ledgerFile, { force: true });
    mkdirSync(skillCuratorPaths().ledgerFile, { recursive: true });

    expect(() => setSkillFlag(path, 'pinned', true, NOW)).toThrow();

    expect(readSkillUsage()[path]?.pinned).toBe(false);
  });

  it('starts a skill recreated at an archived path without the archived usage record', () => {
    const path = writeUserSkill('recreated', 'extracted', NOW - 60 * DAY);
    recordSkillUsage([path], NOW - 40 * DAY);
    setSkillFlag(path, 'adopted', true, NOW - 40 * DAY);
    archiveSkill(path, NOW - 39 * DAY);
    writeUserSkill('recreated', 'manual', NOW - DAY);

    recordSkillUsage([path], NOW);

    expect(readSkillUsage()[path]).toMatchObject({ injections: 1, lastInjected: NOW, adopted: false, state: 'active' });
  });

  it('reports a manual skill recreated at an archived path until it is adopted', () => {
    const path = join(userDir, 'manual-again.md');
    writeUsage({ [path]: usageRecord({ adopted: true, state: 'archived', lastInjected: NOW - 40 * DAY }) });
    writeUserSkill('manual-again', 'manual', NOW - DAY);

    const [entry] = planCuration(
      NOW,
      [{ path, scope: 'user', source: 'manual', mtimeMs: NOW - DAY }],
      readSkillUsage(),
      NOW - 365 * DAY,
    );

    expect(entry.decision).toBe('report');
  });
});

describe('observation clock start (review fix)', () => {
  it('starts the idle clock at the first observed injection instead of leaving it unset', () => {
    expect(readSchedule().trackingStartedAt).toBeNull();

    recordSkillUsage(['/u/N.md'], NOW);

    expect(readSchedule().sessionStartAt).toBe(NOW);
    expect(readSchedule().trackingStartedAt).toBe(NOW);
    expect(idleClockStart(NOW + 5 * DAY)).toBe(NOW);
  });

  it('keeps the run start across injections and restarts it after an observation gap', () => {
    recordSkillUsage(['/u/N.md'], NOW);
    recordSkillUsage(['/u/N.md'], NOW + 3 * DAY);

    expect(readSchedule().trackingStartedAt).toBe(NOW);
    expect(readSchedule().sessionStartAt).toBe(NOW + 3 * DAY);
    expect(idleClockStart(NOW + 3 * DAY)).toBe(NOW);

    recordSkillUsage(['/u/N.md'], NOW + 11 * DAY);

    expect(readSchedule().trackingStartedAt).toBe(NOW + 11 * DAY);
    expect(readSchedule().sessionStartAt).toBe(NOW + 11 * DAY);
  });

  it('does not start the clock when the switch is off', () => {
    delete process.env.OMC_SKILL_CURATOR;

    recordSkillUsage(['/u/N.md'], NOW);

    expect(readSchedule().trackingStartedAt).toBeNull();
  });
});

describe('run schedule helpers (review fix)', () => {
  it('idle clock counts from the tracking start only while the switch is on and no gap was seen', () => {
    writeSchedule({ lastRunAt: null, sessionStartAt: NOW - HOUR, trackingStartedAt: NOW - 5 * DAY });
    expect(idleClockStart(NOW)).toBe(NOW - 5 * DAY);

    writeSchedule({ lastRunAt: null, sessionStartAt: NOW - 8 * DAY, trackingStartedAt: NOW - 5 * DAY });
    expect(idleClockStart(NOW)).toBe(NOW);

    delete process.env.OMC_SKILL_CURATOR;
    writeSchedule({ lastRunAt: null, sessionStartAt: NOW - HOUR, trackingStartedAt: NOW - 5 * DAY });
    expect(idleClockStart(NOW)).toBe(NOW);
  });

  it('markCurationRun stamps lastRunAt and keeps the other schedule fields', () => {
    writeSchedule({ lastRunAt: null, sessionStartAt: NOW - HOUR, trackingStartedAt: NOW - 5 * DAY });

    markCurationRun(NOW);

    expect(readSchedule()).toEqual({
      lastRunAt: NOW,
      sessionStartAt: NOW - HOUR,
      activityWhileDisabledAt: null,
      trackingStartedAt: NOW - 5 * DAY,
    });
  });

  it('records a session end and removes that session from the active set', () => {
    registerSkillCuratorSession('live', NOW - HOUR);

    recordSkillCuratorSessionEnd('live', NOW);

    expect(readCuratorSessions().active).toEqual({});
    expect(readCuratorSessions().ended).toEqual({});
  });

  it('retires the old session id on clear and registers the new id without running a pass', () => {
    registerSkillCuratorSession('src-1', NOW - HOUR);

    recordSkillCuratorSessionEnd('src-1', NOW);
    registerSkillCuratorSession('dst-2', NOW);

    expect(readCuratorSessions().active).toEqual({ 'dst-2': NOW });
    expect(shouldRun(
      { lastRunAt: NOW - 8 * DAY, previousSessionStartAt: NOW - 4 * HOUR, activeSessions: readCuratorSessions().active },
      NOW + 3 * HOUR,
      'next',
    )).toBe(false);

    recordSkillCuratorSessionEnd('dst-2', NOW + 3 * HOUR);
    expect(readCuratorSessions().active).toEqual({});
  });

  it('keeps a session that ended before its start registration from staying active', () => {
    // The SessionStart event happened at NOW; SessionEnd arrived at NOW + 1000 before the detached child registered.
    recordSkillCuratorSessionEnd('quick', NOW + 1000);

    runSkillCuratorAtSessionStart(NOW, 'quick');

    expect(readCuratorSessions().active).toEqual({});
    expect(readCuratorSessions().ended).toEqual({});
  });

  it('registers a genuine resume even when an old end tombstone exists', () => {
    registerSkillCuratorSession('resumed', NOW - 4 * HOUR);
    recordSkillCuratorSessionEnd('resumed', NOW - 3 * HOUR);

    runSkillCuratorAtSessionStart(NOW, 'resumed');

    expect(readCuratorSessions().active).toEqual({ resumed: NOW });
    expect(readCuratorSessions().ended).toEqual({});
  });

  it('reclaims active sessions recorded before a host reboot', () => {
    const path = writeUserSkill('rebooted', 'extracted', NOW - 400 * DAY);
    writeUsage({ [path]: usageRecord({ lastInjected: NOW - 60 * DAY }) });
    writeSchedule({ lastRunAt: NOW - 8 * DAY, sessionStartAt: NOW - 3 * HOUR, trackingStartedAt: NOW - 400 * DAY });
    const { sessionsFile } = skillCuratorPaths();
    mkdirSync(dirname(sessionsFile), { recursive: true });
    writeFileSync(sessionsFile, JSON.stringify({
      active: { 'dead-before-reboot': NOW - 5 * HOUR },
      ended: {},
      bootId: 'a-previous-boot',
      bootTimeMs: 0,
    }));

    const result = runSkillCuratorAtSessionStart(NOW, 'fresh-session');

    expect(result?.archived).toEqual([path]);
    expect(readCuratorSessions().active).toEqual({ 'fresh-session': NOW });
  });
});

describe('session start pass (moved here with its hook, sub-step e)', () => {
  it('records the tracking start once, at the first session start with the switch on', () => {
    runSkillCuratorAtSessionStart(NOW);
    runSkillCuratorAtSessionStart(NOW + 3 * DAY);

    expect(readSchedule().trackingStartedAt).toBe(NOW);
  });

  it('does not archive a skill that was already old when the switch was turned on', () => {
    const old = writeUserSkill('old', 'extracted', NOW - 60 * DAY);
    expect(runSkillCuratorAtSessionStart(NOW)).toBeNull();
    // A last run 8 days ago makes a pass due, so only the gap rule can stop it.
    writeSchedule({ ...readSchedule(), lastRunAt: NOW - 8 * DAY });

    // The session start 8 days later follows a gap of 8 days: it starts a new observation run and no pass runs.
    expect(runSkillCuratorAtSessionStart(NOW + 8 * DAY)).toBeNull();
    expect(readSchedule().trackingStartedAt).toBe(NOW + 8 * DAY);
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

  it('a pass does nothing while another pass holds the run lock', () => {
    const path = writeUserSkill('held', 'extracted', NOW - 400 * DAY);
    writeUsage({ [path]: usageRecord({ lastInjected: NOW - 60 * DAY }) });
    writeSchedule({ lastRunAt: NOW - 8 * DAY, sessionStartAt: NOW - 3 * HOUR, trackingStartedAt: NOW - 400 * DAY });
    const handle = acquireFileLockSync(lockPathFor(skillCuratorPaths().stateFile));
    if (!handle) throw new Error('the test could not take the run lock');
    try {
      expect(runSkillCuratorAtSessionStart(NOW, 'held-session')).toBeNull();
      expect(existsSync(path)).toBe(true);
      // The busy pass lock must not drop the live-session registration.
      expect(readCuratorSessions().active['held-session']).toBe(NOW);
    } finally {
      releaseFileLockSync(handle);
    }
  });

  it('does not archive while another session is still active, then archives after its SessionEnd', () => {
    const path = writeUserSkill('busy', 'extracted', NOW - 400 * DAY);
    writeUsage({ [path]: usageRecord({ lastInjected: NOW - 60 * DAY }) });
    registerSkillCuratorSession('alive', NOW - 3 * DAY);
    writeSchedule({ lastRunAt: NOW - 8 * DAY, sessionStartAt: NOW - 3 * DAY, trackingStartedAt: NOW - 400 * DAY });

    expect(runSkillCuratorAtSessionStart(NOW, 'new-session')).toBeNull();
    expect(existsSync(path)).toBe(true);

    recordSkillCuratorSessionEnd('alive', NOW);
    recordSkillCuratorSessionEnd('new-session', NOW);

    const result = runSkillCuratorAtSessionStart(NOW + 3 * HOUR, 'next-session');
    expect(result?.archived).toEqual([path]);
    expect(existsSync(path)).toBe(false);
  });

  it('does not stamp lastRunAt when a background pass has failed archives, so the next session retries', () => {
    const path = writeUserSkill('retry', 'extracted', NOW - 400 * DAY);
    writeUsage({ [path]: usageRecord({ lastInjected: NOW - 60 * DAY }) });
    const { archiveDir } = skillCuratorPaths();
    mkdirSync(join(archiveDir, '..'), { recursive: true });
    writeFileSync(archiveDir, 'not a directory');
    writeSchedule({ lastRunAt: NOW - 8 * DAY, sessionStartAt: NOW - 3 * HOUR, trackingStartedAt: NOW - 400 * DAY });

    const failed = runSkillCuratorAtSessionStart(NOW, 'retry-session');

    expect(failed?.failed.map((failure) => failure.path)).toEqual([path]);
    expect(existsSync(path)).toBe(true);
    expect(readSchedule().lastRunAt).toBe(NOW - 8 * DAY);

    rmSync(archiveDir);
    recordSkillCuratorSessionEnd('retry-session', NOW);
    const retried = runSkillCuratorAtSessionStart(NOW + 3 * HOUR, 'retry-next');

    expect(retried?.archived).toEqual([path]);
    expect(existsSync(path)).toBe(false);
    expect(readSchedule().lastRunAt).toBe(NOW + 3 * HOUR);
  });
});
