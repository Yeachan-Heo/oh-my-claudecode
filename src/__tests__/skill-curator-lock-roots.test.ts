/**
 * Skill curator lock guard: the writer's global state root and the guard's root must agree outside OMC_HOME too.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';

// @ts-expect-error Standalone runtime source is intentionally JavaScript-only.
import { skillCuratorLockDeny } from '../../scripts/lib/skill-curator-lock.mjs';
import { planCuration, readSkillUsage, recordSkillUsage, setSkillFlag, skillCuratorPaths } from '../hooks/learner/curator.js';

function withPlatformAndEnv<T>(platform: NodeJS.Platform, env: Record<string, string | undefined>, run: () => T): T {
  const savedPlatform = process.platform;
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(env)) saved.set(key, process.env[key]);
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    Object.defineProperty(process, 'platform', { value: savedPlatform, configurable: true });
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('skill curator lock guard state-root parity', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['linux with XDG_STATE_HOME', 'linux' as const, true, (_tmp: string, _home: string, xdg: string) => join(xdg, 'omc')],
    ['linux default XDG state', 'linux' as const, false, (_tmp: string, home: string, _xdg: string) => join(home, '.local', 'state', 'omc')],
    ['macOS legacy state', 'darwin' as const, true, (_tmp: string, home: string, _xdg: string) => join(home, '.omc', 'state')],
    ['Windows legacy state', 'win32' as const, true, (_tmp: string, home: string, _xdg: string) => join(home, '.omc', 'state')],
  ])('denies a lock written by curator paths for %s', (_label, platform, xdgSet, rootOf) => {
    const tmp = mkdtempSync(join(tmpdir(), 'skill-curator-lock-root-'));
    tmpDirs.push(tmp);
    const home = join(tmp, 'home');
    const xdg = join(tmp, 'xdg-state');
    const skill = join(home, 'skills', 'locked.md');
    mkdirSync(dirname(skill), { recursive: true });
    writeFileSync(skill, '---\nid: locked\nname: locked\ndescription: d\ntriggers: [x]\nsource: extracted\n---\n\n# locked\n');
    const env = {
      OMC_HOME: undefined,
      OMC_SKILL_CURATOR: '1',
      XDG_STATE_HOME: xdgSet ? xdg : undefined,
      HOME: home,
      USERPROFILE: home,
    };

    const reason = withPlatformAndEnv(platform, env, () => {
      setSkillFlag(skill, 'locked', true, 1000);
      const expected = join(rootOf(tmp, home, xdg), 'skill-curator', 'usage.json');
      expect(skillCuratorPaths().usageFile).toBe(expected);
      return skillCuratorLockDeny('Edit', { file_path: skill }, tmp, process.env);
    });

    expect(reason).toContain('is a locked learned skill');
  });

  it.skipIf(process.platform === 'win32')('reconciles canonical policy keys when unlocking through a symlink alias', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'skill-curator-lock-alias-'));
    tmpDirs.push(tmp);
    const config = join(tmp, 'config');
    const alias = join(tmp, 'config-alias');
    const realSkill = join(config, 'skills', 'omc-learned', 'alpha.md');
    mkdirSync(dirname(realSkill), { recursive: true });
    writeFileSync(realSkill, '---\nid: alpha\nname: alpha\ndescription: d\ntriggers: [x]\nsource: extracted\n---\n\n# alpha\n');
    symlinkSync(config, alias, 'dir');
    const aliasSkill = join(alias, 'skills', 'omc-learned', 'alpha.md');
    const env = {
      OMC_HOME: join(tmp, 'omc-home'),
      OMC_SKILL_CURATOR: '1',
      CLAUDE_CONFIG_DIR: alias,
      HOME: join(tmp, 'home'),
      USERPROFILE: join(tmp, 'home'),
    };

    const before = withPlatformAndEnv(process.platform, env, () => {
      setSkillFlag(realSkill, 'locked', true, 1000);
      return skillCuratorLockDeny('Edit', { file_path: aliasSkill }, tmp, process.env);
    });
    expect(before).toContain('is a locked learned skill');

    const after = withPlatformAndEnv(process.platform, env, () => {
      setSkillFlag(aliasSkill, 'locked', false, 2000);
      expect(Object.keys(JSON.parse(readFileSync(skillCuratorPaths().usageFile, 'utf8')))).toEqual([aliasSkill]);
      return skillCuratorLockDeny('Edit', { file_path: aliasSkill }, tmp, process.env);
    });
    expect(after).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('preserves canonical policy records when recording injections through a symlink alias', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'skill-curator-use-alias-'));
    tmpDirs.push(tmp);
    const config = join(tmp, 'config');
    const alias = join(tmp, 'config-alias');
    const realSkill = join(config, 'skills', 'omc-learned', 'alpha.md');
    mkdirSync(dirname(realSkill), { recursive: true });
    writeFileSync(realSkill, '---\nid: alpha\nname: alpha\ndescription: d\ntriggers: [x]\nsource: extracted\n---\n\n# alpha\n');
    symlinkSync(config, alias, 'dir');
    const aliasSkill = join(alias, 'skills', 'omc-learned', 'alpha.md');
    const env = {
      OMC_HOME: join(tmp, 'omc-home'),
      OMC_SKILL_CURATOR: '1',
      CLAUDE_CONFIG_DIR: alias,
      HOME: join(tmp, 'home'),
      USERPROFILE: join(tmp, 'home'),
    };

    const decision = withPlatformAndEnv(process.platform, env, () => {
      setSkillFlag(realSkill, 'locked', true, 1000);
      recordSkillUsage([aliasSkill], 2000);
      const usage = readSkillUsage();
      expect(Object.keys(usage)).toEqual([aliasSkill]);
      expect(usage[aliasSkill]).toMatchObject({ locked: true, injections: 1, lastInjected: 2000 });
      const dayMs = 24 * 60 * 60 * 1000;
      return planCuration(
        2000 + 60 * dayMs,
        [{ path: aliasSkill, scope: 'user', source: 'extracted', mtimeMs: 1000 }],
        usage,
        1000,
      )[0];
    });

    expect(decision.decision).toBe('skipped');
    expect(decision.reason).toContain('locked');
  });

  it.skipIf(process.platform === 'win32')('denies a managed compatibility copy when CLAUDE_CONFIG_DIR switches to a symlink alias', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'skill-curator-compat-alias-'));
    tmpDirs.push(tmp);
    const config = join(tmp, 'config');
    const alias = join(tmp, 'config-alias');
    const realSkill = join(config, 'skills', 'omc-learned', 'alpha.md');
    const compat = join(config, 'skills', 'alpha', 'SKILL.md');
    mkdirSync(dirname(realSkill), { recursive: true });
    mkdirSync(dirname(compat), { recursive: true });
    const body = '---\nid: alpha\nname: alpha\ndescription: d\ntriggers: [x]\nsource: extracted\n---\n\n# alpha\n';
    writeFileSync(realSkill, body);
    writeFileSync(compat, body);
    symlinkSync(config, alias, 'dir');
    const env = {
      OMC_HOME: join(tmp, 'omc-home'),
      OMC_SKILL_CURATOR: '1',
      CLAUDE_CONFIG_DIR: alias,
      HOME: join(tmp, 'home'),
      USERPROFILE: join(tmp, 'home'),
    };

    const result = withPlatformAndEnv(process.platform, env, () => {
      setSkillFlag(realSkill, 'locked', true, 1000);
      return skillCuratorLockDeny('Edit', { file_path: join(alias, 'skills', 'alpha', 'SKILL.md') }, tmp, process.env);
    });

    expect(result).toContain('is a locked learned skill');
  });
});
