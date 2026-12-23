/**
 * The skill curator reads the config-aware user skill directory (CLAUDE_CONFIG_DIR), the same place writeSkill saves
 * to, and the backup command copies that directory.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const SAVED_ENV = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  OMC_HOME: process.env.OMC_HOME,
  OMC_SKILL_CURATOR: process.env.OMC_SKILL_CURATOR,
};

let tmp = '';

afterEach(() => {
  for (const [key, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = '';
});

describe('skill curator with a nondefault CLAUDE_CONFIG_DIR', () => {
  it('finds and backs up skills saved by writeSkill under CLAUDE_CONFIG_DIR', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'skill-curator-config-'));
    const configDir = join(tmp, 'custom-claude');
    const omcHome = join(tmp, 'omc-home');
    const project = join(tmp, 'project');
    mkdirSync(project, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = configDir;
    process.env.OMC_HOME = omcHome;
    process.env.OMC_SKILL_CURATOR = '1';
    vi.resetModules();

    const { writeSkill } = await import('../hooks/learner/writer.js');
    const { scanCuratorSkills } = await import('../hooks/learner/curator-scan.js');
    const { skillCuratorCommand } = await import('../cli/commands/skill-curator.js');
    const { skillCuratorPaths } = await import('../hooks/learner/curator.js');

    const written = writeSkill(
      { problem: 'Config dir skill', solution: 'Keep it under CLAUDE_CONFIG_DIR', triggers: ['config-dir'], targetScope: 'user' },
      project,
      'config-dir-skill',
    );
    expect(written.success).toBe(true);
    const savedPath = join(configDir, 'skills', 'omc-learned', 'config-dir-skill.md');
    expect(written.path).toBe(savedPath);
    expect(scanCuratorSkills(project, 'user').map((skill) => skill.path)).toContain(savedPath);

    const errors: string[] = [];
    expect(skillCuratorCommand(['backup'], {
      now: Date.parse('2026-12-18T12:00:00Z'),
      cwd: project,
      out: () => {},
      err: (line) => errors.push(line),
    })).toBe(0);
    expect(errors).toEqual([]);
    expect(existsSync(join(skillCuratorPaths().backupsDir, '2026-12-18T12-00-00-000Z', '1-omc-learned', 'config-dir-skill.md'))).toBe(true);
  });
});
