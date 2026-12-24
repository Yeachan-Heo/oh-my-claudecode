/**
 * Lock state of a learned skill that is also named by a symlink alias. The usage file, the planner, the archive recheck and
 * `omc skill-curator lock|unlock` treat the alias and the real path as one file, so an alias key cannot keep a stale lock.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  archiveSkill,
  isSkillLocked,
  planCuration,
  readSkillUsage,
  setSkillFlag,
  skillCuratorPaths,
  type CurationEntry,
  type SkillUsageMap,
} from '../hooks/learner/curator.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-18T12:00:00Z');
/** Tracking started a year ago, so the idle clock does not limit these tests. */
const TRACKING_STARTED_AT = NOW - 365 * DAY;
const SAVED_ENV = { OMC_HOME: process.env.OMC_HOME, OMC_SKILL_CURATOR: process.env.OMC_SKILL_CURATOR };

let tmp = '';
let userDir = '';

function writeUserSkill(name: string, mtimeMs: number): string {
  mkdirSync(userDir, { recursive: true });
  const path = join(userDir, `${name}.md`);
  writeFileSync(path, `---\nid: ${name}\nname: ${name}\ndescription: ${name} skill\ntriggers: [${name}]\nsource: extracted\n---\n\n# ${name}\n`);
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
  return path;
}

/** A symlink in another directory that names the skill file: a different usage key for the same file. */
function aliasOf(path: string): string {
  const alias = join(tmp, 'alias', `${basename(path, '.md')}.md`);
  mkdirSync(dirname(alias), { recursive: true });
  symlinkSync(path, alias);
  return alias;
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
  mkdirSync(dirname(usageFile), { recursive: true });
  writeFileSync(usageFile, JSON.stringify(map));
}

function planFor(path: string, mtimeMs: number): CurationEntry[] {
  return planCuration(NOW, [{ path, scope: 'user', source: 'extracted', mtimeMs }], readSkillUsage(), TRACKING_STARTED_AT);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'skill-curator-lock-keys-'));
  userDir = join(tmp, 'omc-home', 'skills');
  process.env.OMC_HOME = join(tmp, 'omc-home');
  process.env.OMC_SKILL_CURATOR = '1';
});

afterEach(() => {
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe('lock state through a symlink alias', () => {
  it('unlocks through the real path a lock that an old entry stored under the alias', () => {
    const path = writeUserSkill('old-alias', NOW - 400 * DAY);
    const alias = aliasOf(path);
    writeUsage({ [alias]: usageRecord({ locked: true }) });
    expect(isSkillLocked(path)).toBe(true);

    setSkillFlag(path, 'locked', false, NOW);

    expect(isSkillLocked(path)).toBe(false);
    expect(isSkillLocked(alias)).toBe(false);
    expect(readSkillUsage()[alias]).toBeUndefined();
    expect(readSkillUsage()[path]?.locked).toBe(false);
  });

  it('locks through the alias and keeps one usage record for the file', () => {
    const path = writeUserSkill('alias-set', NOW - 400 * DAY);
    const alias = aliasOf(path);

    setSkillFlag(alias, 'locked', true, NOW);

    expect(Object.keys(readSkillUsage())).toEqual([alias]);
    expect(isSkillLocked(path)).toBe(true);
    expect(planFor(path, NOW - 400 * DAY)[0].decision).toBe('skipped');
    expect(() => archiveSkill(path, NOW)).toThrow('locked skills are not archived');
    expect(existsSync(path)).toBe(true);
  });

  it('unlocks through the alias a lock that was set through the real path', () => {
    const path = writeUserSkill('real-then-alias', NOW - 400 * DAY);
    const alias = aliasOf(path);
    setSkillFlag(path, 'locked', true, NOW);

    setSkillFlag(alias, 'locked', false, NOW);

    expect(isSkillLocked(path)).toBe(false);
    expect(Object.keys(readSkillUsage())).toEqual([alias]);
  });

  it('plans and refuses to archive a skill whose lock is stored under an alias key', () => {
    const path = writeUserSkill('stored-alias', NOW - 400 * DAY);
    writeUsage({ [aliasOf(path)]: usageRecord({ locked: true }) });

    expect(planFor(path, NOW - 400 * DAY)[0].decision).toBe('skipped');
    expect(() => archiveSkill(path, NOW)).toThrow('locked skills are not archived');
  });

  it('keeps the alias record and its lock when the ledger write fails', () => {
    const path = writeUserSkill('rollback-alias', NOW - 40 * DAY);
    const alias = aliasOf(path);
    writeUsage({ [alias]: usageRecord({ locked: true }) });
    // A directory where the ledger file belongs makes the ledger append fail after the usage map has changed.
    mkdirSync(skillCuratorPaths().ledgerFile, { recursive: true });

    expect(() => setSkillFlag(path, 'locked', false, NOW)).toThrow();

    expect(readSkillUsage()[alias]?.locked).toBe(true);
    expect(readSkillUsage()[path]).toBeUndefined();
    expect(isSkillLocked(path)).toBe(true);
  });
});
