import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildValidationPlan, selectValidationLanes } from '../validation-policy.js';

const ALL_LANES = ['unit', 'types-lint', 'qa', 'code-review', 'architect-review'];

describe('selectValidationLanes', () => {
  it('a docs-only change is the low level with the qa lane', () => {
    expect(selectValidationLanes(['docs/guide.md', 'README.md'])).toEqual({ level: 'low', lanes: ['qa'] });
  });

  it('a change under src/auth/ is the high level with all five lanes', () => {
    const plan = selectValidationLanes(['src/auth/session.ts']);
    expect(plan.level).toBe('high');
    expect(plan.lanes).toEqual(ALL_LANES);
  });

  it('ordinary code is the medium level, without the architect review lane', () => {
    const plan = selectValidationLanes(['src/utils/format.ts']);
    expect(plan.level).toBe('medium');
    expect(plan.lanes).not.toContain('architect-review');
    expect(plan.lanes).toContain('unit');
  });

  it('every level includes the qa lane', () => {
    for (const paths of [['docs/a.md'], ['src/x.ts'], ['src/auth/a.ts'], []]) {
      expect(selectValidationLanes(paths).lanes).toContain('qa');
    }
  });

  it('hook files are high risk', () => {
    expect(selectValidationLanes(['hooks/hooks.json']).level).toBe('high');
    expect(selectValidationLanes(['scripts/pre-tool-enforcer.mjs']).level).toBe('high');
  });

  it('an empty change set is the low level with the qa lane', () => {
    expect(selectValidationLanes([])).toEqual({ level: 'low', lanes: ['qa'] });
  });

  it('a declared risk can raise the level but never lower it', () => {
    expect(selectValidationLanes(['docs/a.md'], 'high').level).toBe('high');
    expect(selectValidationLanes(['src/auth/a.ts'], 'low').level).toBe('high');
  });

  it('rejects an unknown declared risk', () => {
    expect(() => selectValidationLanes(['src/x.ts'], 'severe' as never)).toThrow(/declared risk/);
  });
});

describe('buildValidationPlan (git)', () => {
  let root: string;

  function git(cwd: string, args: string[]): string {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
    });
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'omc-validation-plan-'));
    git(root, ['init', '-q']);
    git(root, ['checkout', '-q', '-b', 'feature']);
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'committed.ts'), 'export const a = 1;\n');
    git(root, ['add', 'src/committed.ts']);
    git(root, ['commit', '-q', '-m', 'initial']);
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('lists the committed file and an unstaged new file when the repository has one commit', async () => {
    await writeFile(join(root, 'src', 'uncommitted.ts'), 'export const b = 2;\n');
    const plan = buildValidationPlan(root, {});
    expect(plan.paths).toEqual(['src/committed.ts', 'src/uncommitted.ts']);
    expect(plan.level).toBe('medium');
    await rm(join(root, 'src', 'uncommitted.ts'));
  });

  it('with --base HEAD and no changes, lists no paths and the low level with qa', async () => {
    const plan = buildValidationPlan(root, { base: 'HEAD' });
    expect(plan.paths).toEqual([]);
    expect(plan.level).toBe('low');
    expect(plan.lanes).toEqual(['qa']);
  });

  it('rejects a base that is not a commit', () => {
    expect(() => buildValidationPlan(root, { base: 'no-such-ref-xyz' })).toThrow();
  });
});

describe('buildValidationPlan against the default branch (git)', () => {
  let root: string;

  function git(args: string[]): string {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
    });
  }

  async function commitFile(path: string): Promise<void> {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, path), 'export const x = 1;\n');
    git(['add', path]);
    git(['commit', '-q', '-m', `add ${path}`]);
  }

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'omc-validation-plan-main-'));
    git(['init', '-q']);
    git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
    await commitFile('src/base.ts');
    git(['checkout', '-q', '-b', 'feature']);
    await commitFile('src/feature.ts');
    git(['checkout', '-q', 'main']);
    await commitFile('src/main-only.ts');
    git(['checkout', '-q', 'feature']);
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('on a feature branch lists the commits since the merge-base, not the commits only the default branch has', () => {
    const plan = buildValidationPlan(root, {});
    expect(plan.paths).toEqual(['src/feature.ts']);
    expect(plan.note).toBeUndefined();
  });

  it('on the default branch with a clean tree lists no commit and says so, naming the --base workaround', () => {
    git(['checkout', '-q', 'main']);
    try {
      const plan = buildValidationPlan(root, {});
      expect(plan.paths).toEqual([]);
      expect(plan.note).toMatch(/--base/);
    } finally {
      git(['checkout', '-q', 'feature']);
    }
  });

  it('with an explicit base lists the commits since that base and carries no note', () => {
    git(['checkout', '-q', 'main']);
    try {
      const plan = buildValidationPlan(root, { base: 'HEAD~1' });
      expect(plan.paths).toEqual(['src/main-only.ts']);
      expect(plan.note).toBeUndefined();
    } finally {
      git(['checkout', '-q', 'feature']);
    }
  });
});
