/**
 * Skill curator core: usage counter (bridge), curation plan and apply, lock state, run schedule, restore and archive.
 * Every test runs with its own OMC_HOME and project directory. OMC_SKILL_CURATOR=1 is set unless a test says otherwise.
 */

import { createHash } from 'crypto';
import { spawn } from 'child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { markSkillsInjected } from '../hooks/learner/bridge.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../lib/file-lock.js';
import {
  DEFAULT_CURATION_CONFIG,
  applyCuration,
  archiveSkill,
  idleClockStart,
  isSkillLocked,
  latestArchiveOf,
  listArchived,
  markCurationRun,
  moveFileExclusive,
  planCuration,
  purgeArchived,
  readLedger,
  readSchedule,
  readSkillUsage,
  recordSkillUsage,
  restoreSkill,
  setSkillFlag,
  shouldRun,
  skillCuratorPaths,
  writeSchedule,
  type CuratorSkill,
  type SkillUsageMap,
} from '../hooks/learner/curator.js';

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

  it('counts a session once even after the one-hour reinjection cache expires', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      const path = writeUserSkill('delta', 'extracted', NOW - DAY);

      markSkillsInjected('s1', [path], projectRoot);
      expect(readSkillUsage()[path].injections).toBe(1);

      vi.setSystemTime(NOW + 61 * 60 * 1000);
      markSkillsInjected('s1', [path], projectRoot);
      expect(readSkillUsage()[path].injections).toBe(1);

      markSkillsInjected('s2', [path], projectRoot);
      expect(readSkillUsage()[path].injections).toBe(2);
    } finally {
      vi.useRealTimers();
    }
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

  it('curates an adopted manual skill and reverts it to report-only when adoption is cleared', () => {
    const path = writeUserSkill('adopted-manual', 'manual', NOW - 20 * DAY);
    setSkillFlag(path, 'adopted', true, NOW);
    const skill = (mtimeMs: number): CuratorSkill[] => [{ path, scope: 'user', source: 'manual', mtimeMs }];

    expect(planCuration(NOW, skill(NOW - 20 * DAY), readSkillUsage(), TRACKING_STARTED_AT)[0].decision).toBe('stale');
    expect(planCuration(NOW, skill(NOW - 40 * DAY), readSkillUsage(), TRACKING_STARTED_AT)[0].decision).toBe('archive');

    setSkillFlag(path, 'adopted', false, NOW);
    expect(planCuration(NOW, skill(NOW - 40 * DAY), readSkillUsage(), TRACKING_STARTED_AT)[0].decision).toBe('report');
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

  it('archives the file, records its sha256 in the ledger, and marks it archived', () => {
    const archivedSource = writeUserSkill('A', 'extracted', NOW - 90 * DAY);
    const bytes = readFileSync(archivedSource);
    writeUsage({ [archivedSource]: usageRecord({ lastInjected: NOW - 31 * DAY }) });

    const skills: CuratorSkill[] = [{ path: archivedSource, scope: 'user', source: 'extracted', mtimeMs: NOW - 90 * DAY }];
    const plan = planCuration(NOW, skills, readSkillUsage(), TRACKING_STARTED_AT);
    const result = applyCuration(plan, NOW);

    expect(result.archived).toEqual([archivedSource]);
    expect(existsSync(archivedSource)).toBe(false);

    const row = readLedger().find((r) => r.action === 'archive' && r.path === archivedSource);
    expect(row).toBeDefined();
    expect(row?.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(readSkillUsage()[archivedSource].state).toBe('archived');
    expect(readdirSync(skillCuratorPaths().archiveDir)).toHaveLength(1);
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

  it('rolls back the restore and keeps it retryable when usage state cannot be updated', () => {
    const path = writeUserSkill('retryable', 'extracted', NOW - 60 * DAY);
    const archive = archiveSkill(path, NOW);
    const { usageFile } = skillCuratorPaths();
    writeFileSync(usageFile, '{not json');

    expect(() => restoreSkill(archive, path, NOW)).toThrow();
    expect(existsSync(archive)).toBe(true);
    expect(existsSync(path)).toBe(false);

    writeFileSync(usageFile, '{}');
    restoreSkill(archive, path, NOW);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(archive)).toBe(false);
    expect(readLedger().some((row) => row.action === 'restore' && row.path === path)).toBe(true);
  });

  it('rolls back a copy-style compat entry when the restore ledger append fails', async () => {
    const claudeDir = join(tmp, 'claude-copy-rollback');
    const savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    vi.resetModules();
    try {
      const learnedDir = join(claudeDir, 'skills', 'omc-learned');
      const learned = join(learnedDir, 'copy.md');
      const compat = join(claudeDir, 'skills', 'copy', 'SKILL.md');
      mkdirSync(learnedDir, { recursive: true });
      writeFileSync(learned, skillBody('copy', 'extracted'));
      const curator = await import('../hooks/learner/curator.js');
      curator.recordSkillUsage([learned], NOW - DAY);
      const archive = curator.archiveSkill(learned, NOW);
      mkdirSync(dirname(compat), { recursive: true });
      writeFileSync(compat, skillBody('copy', 'extracted'));
      const { ledgerFile } = curator.skillCuratorPaths();
      rmSync(ledgerFile, { force: true });
      mkdirSync(ledgerFile);

      expect(() => curator.restoreSkill(archive, learned, NOW)).toThrow();
      expect(existsSync(learned)).toBe(false);
      expect(existsSync(archive)).toBe(true);
      expect(existsSync(compat)).toBe(false);
      expect(curator.readSkillUsage()[learned]?.state).toBe('archived');
    } finally {
      if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
      vi.resetModules();
    }
  });

  it('does not overwrite an existing destination when moving a file exclusively', () => {
    const dir = join(tmp, 'exclusive-move');
    mkdirSync(dir, { recursive: true });
    const first = join(dir, 'first.md');
    const second = join(dir, 'second.md');
    const destination = join(dir, 'destination.md');
    writeFileSync(first, 'FIRST');
    writeFileSync(second, 'SECOND');

    moveFileExclusive(first, destination);
    expect(() => moveFileExclusive(second, destination)).toThrow();
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(true);
    expect(readFileSync(destination, 'utf8')).toBe('FIRST');
  });

  it('serializes archiveSkill under the archive-directory lock', () => {
    const path = writeUserSkill('locked-archive', 'extracted', NOW);
    const { archiveDir } = skillCuratorPaths();
    const lock = acquireFileLockSync(lockPathFor(join(archiveDir, '.archive')));
    expect(lock).not.toBeNull();
    try {
      expect(() => archiveSkill(path, NOW)).toThrow(/lock/i);
    } finally {
      if (lock) releaseFileLockSync(lock);
    }
    expect(existsSync(path)).toBe(true);
    expect(listArchived()).toEqual([]);
  });

  it('keeps valid ledger rows before a torn append and appends new rows cleanly after it', () => {
    const firstPath = writeUserSkill('torn-first', 'extracted', NOW - DAY);
    const firstArchive = archiveSkill(firstPath, NOW);
    const { ledgerFile } = skillCuratorPaths();
    const existing = readFileSync(ledgerFile, 'utf8');
    writeFileSync(ledgerFile, `${existing}{"action":"archive","path":"torn`);

    expect(readLedger()).toHaveLength(1);
    expect(latestArchiveOf(firstPath)?.archive).toBe(firstArchive);

    const secondPath = writeUserSkill('torn-second', 'extracted', NOW - DAY);
    const secondArchive = archiveSkill(secondPath, NOW + 1000);
    expect(readLedger()).toHaveLength(2);
    expect(latestArchiveOf(secondPath)?.archive).toBe(secondArchive);
  });

  it('rolls back a failed archive when usage state cannot be updated and leaves it retryable', () => {
    const path = writeUserSkill('archive-rollback', 'extracted', NOW - 60 * DAY);
    const { usageFile } = skillCuratorPaths();
    writeUsage({ [path]: usageRecord({ lastInjected: NOW - 31 * DAY }) });
    const usageLock = acquireFileLockSync(lockPathFor(usageFile));
    expect(usageLock).not.toBeNull();
    try {
      expect(() => archiveSkill(path, NOW)).toThrow(/lock/i);
    } finally {
      if (usageLock) releaseFileLockSync(usageLock);
    }
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(skillBody('archive-rollback', 'extracted'));
    expect(listArchived()).toEqual([]);
    expect(readLedger().filter((row) => row.action === 'archive')).toEqual([]);
    expect(readSkillUsage()[path].state).toBe('active');

    const archive = archiveSkill(path, NOW);
    expect(existsSync(archive)).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it('preserves a replacement skill written during a failed archive rollback', async () => {
    const path = writeUserSkill('archive-replacement', 'extracted', NOW - 60 * DAY);
    const original = skillBody('archive-replacement', 'extracted');
    const replacement = `${original}\n<!-- replaced by another session -->\n`;
    const { usageFile } = skillCuratorPaths();
    writeUsage({ [path]: usageRecord({ lastInjected: NOW - 31 * DAY }) });
    const usageLock = acquireFileLockSync(lockPathFor(usageFile));
    expect(usageLock).not.toBeNull();
    const child = spawn(process.execPath, ['-e', `
      const fs = require('fs');
      const path = ${JSON.stringify(path)};
      const replacement = ${JSON.stringify(replacement)};
      const deadline = Date.now() + 5000;
      const timer = setInterval(() => {
        if (!fs.existsSync(path)) {
          clearInterval(timer);
          fs.writeFileSync(path, replacement);
          process.exit(0);
        }
        if (Date.now() > deadline) { clearInterval(timer); process.exit(2); }
      }, 5);
    `], { stdio: 'ignore' });
    const childDone = new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? 1));
    });
    try {
      expect(() => archiveSkill(path, NOW)).toThrow(/lock/i);
    } finally {
      if (usageLock) releaseFileLockSync(usageLock);
    }
    expect(await childDone).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(replacement);
    expect(listArchived()).toHaveLength(1);
    const retained = join(skillCuratorPaths().archiveDir, listArchived()[0]);
    expect(readFileSync(retained, 'utf8')).toBe(original);
    expect(readLedger().filter((row) => row.action === 'archive')).toEqual([]);
    expect(readSkillUsage()[path].state).toBe('active');
  });

  it('uses the EXDEV copy-and-unlink fallback and preserves the source when copying fails', async () => {
    const actualFs = await vi.importActual<typeof import('fs')>('fs');
    const copyFileSync = vi.fn((...args: Parameters<typeof actualFs.copyFileSync>) => actualFs.copyFileSync(...args));
    const renameSync = vi.fn(() => {
      const error = new Error('EXDEV: cross-device link not permitted') as NodeJS.ErrnoException;
      error.code = 'EXDEV';
      throw error;
    });
    vi.doMock('fs', () => ({ ...actualFs, copyFileSync, renameSync }));
    vi.resetModules();
    try {
      const curator = await import('../hooks/learner/curator.js');
      const source = join(tmp, 'exdev-source.md');
      const destination = join(tmp, 'exdev-destination.md');
      writeFileSync(source, 'CROSS-DEVICE');
      curator.moveFile(source, destination);
      expect(existsSync(source)).toBe(false);
      expect(readFileSync(destination, 'utf8')).toBe('CROSS-DEVICE');

      const kept = join(tmp, 'exdev-kept.md');
      const failedDestination = join(tmp, 'exdev-failed.md');
      writeFileSync(kept, 'KEEP-SOURCE');
      copyFileSync.mockImplementationOnce(() => {
        const error = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException;
        error.code = 'ENOSPC';
        throw error;
      });
      expect(() => curator.moveFile(kept, failedDestination)).toThrow(/ENOSPC/);
      expect(readFileSync(kept, 'utf8')).toBe('KEEP-SOURCE');
      expect(existsSync(failedDestination)).toBe(false);
    } finally {
      vi.doUnmock('fs');
      vi.resetModules();
    }
  });

  it('rolls back a policy flag when the ledger append fails', () => {
    const path = writeUserSkill('flag-rollback', 'manual', NOW - 40 * DAY);
    writeUsage({ [path]: usageRecord({ adopted: false, pinned: true, locked: true }) });
    const { ledgerFile } = skillCuratorPaths();
    rmSync(ledgerFile, { force: true });
    mkdirSync(ledgerFile);
    try {
      expect(() => setSkillFlag(path, 'adopted', true, NOW)).toThrow();
      expect(readSkillUsage()[path]).toMatchObject({ adopted: false, pinned: true, locked: true });
      expect(planCuration(NOW, [{ path, scope: 'user', source: 'manual', mtimeMs: NOW - 40 * DAY }], readSkillUsage(), TRACKING_STARTED_AT)[0].decision).toBe('report');
    } finally {
      rmSync(ledgerFile, { recursive: true, force: true });
    }
  });

  it('restores the compat entry when an archive rolls back after a usage update failure', async () => {
    const claudeDir = join(tmp, 'claude-archive-rollback');
    const savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    vi.resetModules();
    try {
      const learnedDir = join(claudeDir, 'skills', 'omc-learned');
      const learned = join(learnedDir, 'archived-rollback.md');
      const compat = join(claudeDir, 'skills', 'archived-rollback', 'SKILL.md');
      mkdirSync(learnedDir, { recursive: true });
      writeFileSync(learned, skillBody('archived-rollback', 'extracted'));
      const compatModule = await import('../utils/user-skill-compat.js');
      expect(compatModule.ensureClaudeCodeUserSkillCompat('archived-rollback', learned)).toBe(true);
      const curator = await import('../hooks/learner/curator.js');
      curator.recordSkillUsage([learned], NOW - DAY);
      const { usageFile } = curator.skillCuratorPaths();
      const usageLock = acquireFileLockSync(lockPathFor(usageFile));
      expect(usageLock).not.toBeNull();
      try {
        expect(() => curator.archiveSkill(learned, NOW)).toThrow(/lock/i);
      } finally {
        if (usageLock) releaseFileLockSync(usageLock);
      }
      expect(existsSync(learned)).toBe(true);
      expect(existsSync(compat)).toBe(true);
      expect(curator.listArchived()).toEqual([]);
      expect(curator.readLedger().filter((row) => row.action === 'archive')).toEqual([]);
      expect(curator.readSkillUsage()[learned].state).toBe('active');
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

  it('keeps the archive and stays retryable when recording a purge in the ledger fails', () => {
    const path = writeUserSkill('purge-failure', 'extracted', NOW - 60 * DAY);
    const archive = archiveSkill(path, NOW);
    const original = readFileSync(archive, 'utf8');
    const { ledgerFile, archiveDir } = skillCuratorPaths();
    const savedLedger = readFileSync(ledgerFile, 'utf8');
    rmSync(ledgerFile, { force: true });
    mkdirSync(ledgerFile);
    try {
      expect(() => purgeArchived(archive, path, NOW + 1000)).toThrow();
      expect(existsSync(archive)).toBe(true);
      expect(readFileSync(archive, 'utf8')).toBe(original);
      expect(readdirSync(archiveDir).some((name) => name.includes('.purging-'))).toBe(false);
    } finally {
      rmSync(ledgerFile, { recursive: true, force: true });
      writeFileSync(ledgerFile, savedLedger);
    }

    purgeArchived(archive, path, NOW + 1000);
    expect(existsSync(archive)).toBe(false);
    expect(readLedger().some((row) => row.action === 'purge' && row.archive === archive)).toBe(true);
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

    expect(readSchedule()).toEqual({ lastRunAt: NOW, sessionStartAt: NOW - HOUR, trackingStartedAt: NOW - 5 * DAY });
  });
});
