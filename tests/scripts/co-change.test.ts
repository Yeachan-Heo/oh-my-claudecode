import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// @ts-expect-error Standalone skill script is intentionally JavaScript-only.
import { check } from '../../skills/co-change/scripts/check.mjs';
// @ts-expect-error Shared runtime helper is intentionally JavaScript-only.
import { globToRegExp } from '../../scripts/lib/glob.mjs';

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const CHECK_CLI = join(REPO_ROOT, 'skills', 'co-change', 'scripts', 'check.mjs');
const OMC_RULES_FILE = join(REPO_ROOT, 'skills', 'co-change', 'references', 'omc-repo.json');

type Rule = { id: string; when: string[]; also: Array<{ glob: string; why: string }>; commands: string[]; material: boolean };

const OMC_RULES: Rule[] = JSON.parse(readFileSync(OMC_RULES_FILE, 'utf-8')).rules;
const NEW_SKILL = OMC_RULES.find((rule) => rule.id === 'new-skill')!;
const COMPANIONS = NEW_SKILL.also.map((entry) => entry.glob);

function git(cwd: string, args: string[]): void {
  const result = spawnSync('git', [
    '-c', 'user.name=omc-test', '-c', 'user.email=omc-test@example.invalid', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd, encoding: 'utf-8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
}

function writeRepoFile(root: string, path: string, content: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

// A temp repo with one baseline commit that carries the rule table, then one
// commit adding `changed` files. The baseline is HEAD~1 for the CLI.
function repoWithChange(changed: string[], withTable = true): string {
  const root = mkdtempSync(join(tmpdir(), 'omc-co-change-'));
  git(root, ['init', '-q']);
  if (withTable) writeRepoFile(root, '.omc/co-change.json', readFileSync(OMC_RULES_FILE, 'utf-8'));
  writeRepoFile(root, 'README.md', 'base\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  for (const path of changed) writeRepoFile(root, path, `${path}\n`);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'change']);
  return root;
}

function runCli(root: string, args: string[]) {
  return spawnSync(process.execPath, [CHECK_CLI, ...args], { cwd: root, encoding: 'utf-8' });
}

describe('glob matcher shared with read-budget-preflight', () => {
  it('matches ** across segments and * within one segment', () => {
    const deep = globToRegExp('src/**/x.ts');
    expect(deep.test('src/x.ts')).toBe(true);
    expect(deep.test('src/a/b/x.ts')).toBe(true);
    expect(deep.test('srcx.ts')).toBe(false);

    const skill = globToRegExp('skills/*/SKILL.md');
    expect(skill.test('skills/foo/SKILL.md')).toBe(true);
    expect(skill.test('skills/foo/bar/SKILL.md')).toBe(false);
  });

  it('preserves path-segment boundaries for **/ patterns', () => {
    const nested = globToRegExp('src/**/x.ts');
    expect(nested.test('src/x.ts')).toBe(true);
    expect(nested.test('src/a/b/x.ts')).toBe(true);
    expect(nested.test('src/foox.ts')).toBe(false);
    expect(nested.test('src/a/foox.ts')).toBe(false);

    const root = globToRegExp('**/SKILL.md');
    expect(root.test('SKILL.md')).toBe(true);
    expect(root.test('skills/foo/SKILL.md')).toBe(true);
    expect(root.test('mySKILL.md')).toBe(false);
    expect(root.test('skills/foo/mySKILL.md')).toBe(false);

    const chained = globToRegExp('a/**/b/**/c.ts');
    expect(chained.test('a/b/c.ts')).toBe(true);
    expect(chained.test('a/x/b/y/z/c.ts')).toBe(true);
    expect(chained.test('a/xb/c.ts')).toBe(false);
    expect(chained.test('a/b/xc.ts')).toBe(false);

    const trailing = globToRegExp('src/**');
    expect(trailing.test('src/x.ts')).toBe(true);
    expect(trailing.test('src/a/b/x.ts')).toBe(true);

    const embedded = globToRegExp('foo**/bar');
    expect(embedded.test('foo/bar')).toBe(true);
    expect(embedded.test('foox/bar')).toBe(true);
    expect(embedded.test('foox/y/bar')).toBe(true);
    expect(embedded.test('foobar')).toBe(false);
  });
});

describe('co-change rule table', () => {
  it('lists the companion files a new skill still lacks', () => {
    const result = check({ changed: ['skills/foo/SKILL.md'], rules: OMC_RULES });
    expect(result).toHaveLength(1);
    expect(result[0].rule).toBe('new-skill');
    const missing = result[0].missing.map((entry: { glob: string }) => entry.glob);
    expect(missing).toContain('.claude-plugin/plugin.json');
    expect(missing).toContain('docs/REFERENCE.md');
  });

  it('returns nothing when the skill comes with every companion file', () => {
    expect(check({ changed: ['skills/foo/SKILL.md', ...COMPANIONS], rules: OMC_RULES })).toEqual([]);
  });

  it('returns nothing for changes outside every when glob', () => {
    expect(check({ changed: ['src/x.ts'], rules: OMC_RULES })).toEqual([]);
  });

  it('keeps every OMC companion path as a real file in this repo', () => {
    for (const path of COMPANIONS) {
      expect(existsSync(join(REPO_ROOT, path)), `${path} is a companion of new-skill`).toBe(true);
    }
    expect(COMPANIONS).toHaveLength(8);
  });
});

describe('check.mjs command line', () => {
  it('exits 1 and names the missing companion files', () => {
    const root = repoWithChange(['skills/foo/SKILL.md']);
    try {
      const result = runCli(root, ['--base', 'HEAD~1']);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('.claude-plugin/plugin.json');
      expect(result.stdout).toContain('docs/REFERENCE.md');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('exits 0 when the change carries every companion file', () => {
    const root = repoWithChange(['skills/foo/SKILL.md', ...COMPANIONS]);
    try {
      const result = runCli(root, ['--base', 'HEAD~1']);
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('.claude-plugin/plugin.json');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs the documented check when the host leaves ${CLAUDE_SKILL_DIR} unsubstituted', () => {
    const skillText = readFileSync(join(REPO_ROOT, 'skills', 'co-change', 'SKILL.md'), 'utf-8');
    const substituted = skillText.split('\n').filter((line) => line.includes('${CLAUDE_SKILL_DIR}'));
    expect(substituted).toHaveLength(1);
    expect(substituted[0]).toContain('for H in "${CLAUDE_SKILL_DIR}"');
    const locate = skillText.match(/```bash\n\s*(for H in [^\n]*)\n\s*```/)?.[1];
    expect(locate).toBeDefined();
    const root = repoWithChange(['skills/foo/SKILL.md']);
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, OMC_PLUGIN_ROOT: REPO_ROOT };
      delete env.CLAUDE_SKILL_DIR;
      delete env.CLAUDE_PLUGIN_ROOT;
      const script = `${locate}\n${JSON.stringify(process.execPath)} "$H/scripts/check.mjs" --base HEAD~1\n`;

      const result = spawnSync('bash', ['-c', script], { cwd: root, encoding: 'utf-8', env });

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(`${join(REPO_ROOT, 'skills', 'co-change')}\n`);
      expect(result.stdout).toContain('.claude-plugin/plugin.json');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('exits 2 when the repo has no .omc/co-change.json', () => {
    const root = repoWithChange(['skills/foo/SKILL.md'], false);
    try {
      const result = runCli(root, ['--base', 'HEAD~1']);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('.omc/co-change.json');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
