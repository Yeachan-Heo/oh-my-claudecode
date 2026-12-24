import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildValidationPlan, selectValidationLanes } from '../validation-policy.js';

const ALL_LANES = ['unit', 'types-lint', 'qa', 'code-review', 'architect-review'];

// An inherited GIT_DIR, GIT_WORK_TREE or GIT_INDEX_FILE would point git at another repository, so the git tests drop every
// GIT_ variable. buildValidationPlan reads the same environment, so the stub covers it too.
function scrubGitEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  }
}

function gitIn(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
  });
}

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

  it('a doc under docs/ stays low even when its name contains a high-risk word', () => {
    expect(selectValidationLanes(['docs/HOOKS.md']).level).toBe('low');
    expect(selectValidationLanes(['docs/api/x.md']).level).toBe('low');
    expect(selectValidationLanes(['docs/migration-guide.md']).level).toBe('low');
  });

  it('an executable prompt in skills/, agents/ or commands/ is not documentation: its level is medium', () => {
    for (const path of ['skills/ralph/SKILL.md', 'agents/critic.md', 'commands/ultragoal.md']) {
      expect(selectValidationLanes([path]).level).toBe('medium');
    }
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

  beforeAll(async () => {
    scrubGitEnv();
    root = await mkdtemp(join(tmpdir(), 'omc-validation-plan-'));
    gitIn(root, ['init', '-q']);
    gitIn(root, ['checkout', '-q', '-b', 'feature']);
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'committed.ts'), 'export const a = 1;\n');
    gitIn(root, ['add', 'src/committed.ts']);
    gitIn(root, ['commit', '-q', '-m', 'initial']);
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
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

describe('buildValidationPlan path names and change kinds (git)', () => {
  let root: string;
  let baseSha: string;

  function resetTree(): void {
    gitIn(root, ['reset', '-q', '--hard']);
    gitIn(root, ['clean', '-fdq']);
  }

  beforeAll(async () => {
    scrubGitEnv();
    root = await mkdtemp(join(tmpdir(), 'omc-validation-plan-kinds-'));
    gitIn(root, ['init', '-q']);
    gitIn(root, ['checkout', '-q', '-b', 'feature']);
    await mkdir(join(root, 'src'), { recursive: true });
    for (const name of ['a.ts', 'b.ts', 'gone.ts']) await writeFile(join(root, 'src', name), `export const ${name.split('.')[0]} = 1;\n`);
    gitIn(root, ['add', 'src']);
    gitIn(root, ['commit', '-q', '-m', 'base']);
    baseSha = gitIn(root, ['rev-parse', 'HEAD']).trim();
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('a committed non-ASCII file name is listed as the plain name, so the path rules match it', async () => {
    await mkdir(join(root, 'hooks'), { recursive: true });
    await writeFile(join(root, 'hooks', 'zażółć.json'), '{}\n');
    gitIn(root, ['add', 'hooks']);
    gitIn(root, ['commit', '-q', '-m', 'hook with a non-ASCII name']);
    const plan = buildValidationPlan(root, { base: baseSha });
    expect(plan.paths).toEqual(['hooks/zażółć.json']);
    expect(plan.level).toBe('high');
    resetTree();
  });

  it('a staged rename lists only the new path, with no fragment of the old one', async () => {
    gitIn(root, ['mv', 'src/a.ts', 'src/renamed.ts']);
    const plan = buildValidationPlan(root, { base: baseSha });
    expect(plan.paths).toEqual(['hooks/zażółć.json', 'src/renamed.ts']);
    resetTree();
  });

  it('a modified tracked file and a staged delete are listed by their plain names', async () => {
    await writeFile(join(root, 'src', 'b.ts'), 'export const b = 2;\n');
    gitIn(root, ['rm', '-q', 'src/gone.ts']);
    const plan = buildValidationPlan(root, { base: baseSha });
    expect(plan.paths).toEqual(['hooks/zażółć.json', 'src/b.ts', 'src/gone.ts']);
    resetTree();
  });
});

describe('buildValidationPlan against the default branch (git)', () => {
  let root: string;

  function git(args: string[]): string {
    return gitIn(root, args);
  }

  async function commitFile(path: string): Promise<void> {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, path), 'export const x = 1;\n');
    git(['add', path]);
    git(['commit', '-q', '-m', `add ${path}`]);
  }

  beforeAll(async () => {
    scrubGitEnv();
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
    vi.unstubAllEnvs();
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
