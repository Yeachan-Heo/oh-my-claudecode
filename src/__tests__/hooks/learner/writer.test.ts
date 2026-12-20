import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { basename, join } from 'path';
import { tmpdir } from 'os';
import { checkDuplicateTriggers, writeSkill } from '../../../hooks/learner/writer.js';
import type { SkillExtractionRequest } from '../../../hooks/learner/types.js';

const validRequest: SkillExtractionRequest = {
  problem: 'Build fails after dependency changes in CI',
  solution: 'Run npm ci to restore the lockfile dependencies before building',
  triggers: ['typescript'],
  targetScope: 'project',
};

describe('learner writer', () => {
  let projectRoot: string;

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), 'omc-learner-writer-'));
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it('finds an existing skill with an overlapping trigger instead of throwing', () => {
    const written = writeSkill(validRequest, projectRoot, 'typescript-build-fix');
    expect(written.success).toBe(true);

    const result = checkDuplicateTriggers(['typescript'], projectRoot);

    expect(result.isDuplicate).toBe(true);
    expect(result.existingSkillId).toEqual(expect.any(String));
  });

  it('reports no duplicate for an empty trigger list', () => {
    const written = writeSkill(validRequest, projectRoot, 'typescript-build-fix');
    expect(written.success).toBe(true);

    expect(checkDuplicateTriggers([], projectRoot)).toEqual({ isDuplicate: false });
  });

  it('writes skills for non-ASCII names under distinct id-based filenames', () => {
    const first = writeSkill(validRequest, projectRoot, '인증 오류 해결');
    const second = writeSkill(validRequest, projectRoot, '데이터베이스 최적화');

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(basename(first.path!)).toMatch(/^skill-[a-z0-9-]+\.md$/);
    expect(basename(second.path!)).toMatch(/^skill-[a-z0-9-]+\.md$/);
    expect(first.path).not.toBe(second.path);
    expect(existsSync(first.path!)).toBe(true);
    expect(existsSync(second.path!)).toBe(true);
    expect(readFileSync(first.path!, 'utf-8')).toContain('Run npm ci');
  });

  it('refuses a mixed non-ASCII name that sanitizes to an existing file, without overwriting it', () => {
    const first = writeSkill(validRequest, projectRoot, '인증 v2');
    const second = writeSkill(validRequest, projectRoot, '데이터 v2');

    expect(first.success).toBe(true);
    expect(basename(first.path!)).toBe('v2.md');
    expect(second.success).toBe(false);
    expect(second.error).toBe('Skill file already exists: v2.md');
    expect(readFileSync(first.path!, 'utf-8')).toContain('Run npm ci');
  });
});
