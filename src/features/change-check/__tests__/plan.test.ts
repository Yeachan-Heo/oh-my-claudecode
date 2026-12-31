import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changeSince, judgeRelated, namedByTests, planChecks, ranTests, resolveBase } from '../plan.js';

const SCRUBBED = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'];
const roots: string[] = [];
let configDir = '';
let savedConfigDir: string | undefined;

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), 'change-check-config-'));
  savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  for (const key of SCRUBBED) delete process.env[key];
});

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/**
 * A repository with `files` committed on `main`, then checked out on `feature`: the default base is then `main`, and the
 * changes a test makes in the working tree are the change being checked.
 */
function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'change-check-'));
  roots.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'test']);
  git(root, ['config', 'commit.gpgSign', 'false']);
  write(root, files);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  git(root, ['checkout', '-q', '-b', 'feature']);
  return root;
}

const mainSha = (root: string): string => git(root, ['rev-parse', 'main']);
const packageJson = (scripts: Record<string, string>): string => `${JSON.stringify({ name: 'x', scripts }, null, 2)}\n`;

/** A repository with a local tsc and a `test` script. `src/a.ts` and `src/b.js` change, and `files` are committed with them. */
function tscRepo(files: Record<string, string>): string {
  const root = repo({
    'package.json': packageJson({ test: 'vitest run' }),
    '.gitignore': 'node_modules/\n',
    'node_modules/.bin/tsc': '',
    'src/a.ts': 'a\n',
    'src/b.js': 'b\n',
    ...files,
  });
  write(root, { 'src/a.ts': 'a2\n', 'src/b.js': 'b2\n' });
  return root;
}

const jsonFile = (value: unknown): string => `${JSON.stringify(value)}\n`;

describe('resolveBase', () => {
  it('is a full run for a repository that has only main, checked out on main', () => {
    const root = repo({ 'a.ts': 'export {};\n' });
    git(root, ['checkout', '-q', 'main']);
    expect(resolveBase(root)).toMatchObject({ label: 'main', full: true });
  });

  it('measures a feature branch from the merge base with main', () => {
    const root = repo({ 'a.ts': 'export {};\n' });
    expect(resolveBase(root)).toEqual({ sha: mainSha(root), label: 'main', full: false });
  });

  it('prefers origin/main over main', () => {
    const root = repo({ 'a.ts': 'export {};\n' });
    git(root, ['update-ref', 'refs/remotes/origin/main', 'main']);
    expect(resolveBase(root).label).toBe('origin/main');
  });

  it('is full when HEAD is at origin/main on main and nothing changed', () => {
    const root = repo({ 'a.ts': 'export {};\n' });
    git(root, ['checkout', '-q', 'main']);
    git(root, ['update-ref', 'refs/remotes/origin/main', 'main']);
    expect(resolveBase(root).full).toBe(true);
  });

  it('refuses a --base that does not resolve', () => {
    const root = repo({ 'a.ts': 'export {};\n' });
    expect(() => resolveBase(root, 'no-such-branch')).toThrow('does not resolve');
  });
});

describe('changeSince', () => {
  it('lists modified, deleted and untracked files, and leaves out .omc/', () => {
    const root = repo({ 'a.ts': 'a\n', 'b.ts': 'b\n' });
    write(root, { 'a.ts': 'changed\n', 'new.ts': 'n\n', '.omc/state.json': '{}\n' });
    unlinkSync(join(root, 'b.ts'));
    expect(changeSince(root, mainSha(root))).toEqual([
      { status: 'M', path: 'a.ts' },
      { status: 'D', path: 'b.ts' },
      { status: '?', path: 'new.ts' },
    ]);
  });
});

describe('namedByTests', () => {
  it('pairs a file that a test runs or reads by path', () => {
    const root = repo({
      'scripts/x.mjs': 'export const a = 1;\n',
      'tests/run.test.mjs': "import { join } from 'node:path';\nconst file = join(root, 'scripts/x.mjs');\n",
    });
    expect(namedByTests(root, ['scripts/x.mjs'])).toEqual([{ file: 'scripts/x.mjs', test: 'tests/run.test.mjs' }]);
  });

  it('does not pair a file that a test only imports, mocks or dynamically imports', () => {
    const root = repo({
      'scripts/x.mjs': 'export const a = 1;\n',
      'tests/x.test.mjs': [
        "import { a } from '../scripts/x.mjs';",
        "const second = await import('../scripts/x.mjs');",
        "vi.mock('../scripts/x.mjs');",
        '',
      ].join('\n'),
    });
    expect(namedByTests(root, ['scripts/x.mjs'])).toEqual([]);
  });

  it('reads the names of many changed files from stdin, not from the command line', () => {
    const root = repo({
      'scripts/target.mjs': 'export const a = 1;\n',
      'tests/run.test.mjs': "const file = join(root, 'scripts/target.mjs');\n",
    });
    const names = Array.from({ length: 1500 }, (_, i) => `generated-file-${i}-${'x'.repeat(20)}.ts`);
    expect(namedByTests(root, [...names, 'scripts/target.mjs'])).toEqual([
      { file: 'scripts/target.mjs', test: 'tests/run.test.mjs' },
    ]);
  });

  it('pairs a file named by a URL built from import.meta.url', () => {
    const root = repo({
      'scripts/x.mjs': 'export const a = 1;\n',
      'tests/run.test.mjs': "const url = new URL('../scripts/x.mjs', import.meta.url);\n",
    });
    expect(namedByTests(root, ['scripts/x.mjs'])).toEqual([{ file: 'scripts/x.mjs', test: 'tests/run.test.mjs' }]);
  });

  it('does not pair a changed file with a longer name that ends in its name', () => {
    const root = repo({ 'tests/run.test.mjs': "const file = join(root, 'domain.py');\n" });
    expect(namedByTests(root, ['main.py'])).toEqual([]);
  });

  it('pairs a changed file named after a directory separator', () => {
    const root = repo({ 'tests/run.test.mjs': "const file = join(root, 'pkg/main.py');\n" });
    expect(namedByTests(root, ['main.py'])).toEqual([{ file: 'main.py', test: 'tests/run.test.mjs' }]);
  });

  it.each(['a.css', 'a.cjs', 'a.c-old'])('does not pair a changed a.c with a longer name that goes on with %s', name => {
    const root = repo({ 'tests/run.test.mjs': `const file = join(root, '${name}');\n` });
    expect(namedByTests(root, ['a.c'])).toEqual([]);
  });

  it('does not pair a changed file with a document that names it', () => {
    const root = repo({ 'docs/api.spec.md': 'Run main.py first.\n' });
    expect(namedByTests(root, ['main.py'])).toEqual([]);
  });
});

describe('planChecks scope', () => {
  it('runs vitest on the changed files with --changed <base>', () => {
    const root = repo({ 'package.json': packageJson({ test: 'vitest run' }), 'src/a.ts': 'export {};\n' });
    write(root, { 'src/a.ts': 'export const a = 1;\n' });
    const plan = planChecks(root);
    expect(plan.checks).toEqual([
      {
        name: 'tests',
        cwd: root,
        argv: ['npm', 'run', 'test', '--', '--changed', mainSha(root)],
        fullArgv: ['npm', 'run', 'test'],
        scope: 'related',
      },
    ]);
  });

  it('adds --run to a plain vitest script', () => {
    const root = repo({ 'package.json': packageJson({ test: 'vitest' }), 'src/a.ts': 'export {};\n' });
    write(root, { 'src/a.ts': 'export const a = 1;\n' });
    expect(planChecks(root).checks[0]?.argv).toEqual(['npm', 'run', 'test', '--', '--run', '--changed', mainSha(root)]);
  });

  it('runs a script with shell syntax in full', () => {
    const root = repo({ 'package.json': packageJson({ test: 'npm run build && vitest' }), 'src/a.ts': 'export {};\n' });
    write(root, { 'src/a.ts': 'export const a = 1;\n' });
    expect(planChecks(root).checks[0]).toMatchObject({ argv: ['npm', 'run', 'test'], scope: 'full' });
  });

  it('runs in full when a file was deleted', () => {
    const root = repo({ 'package.json': packageJson({ test: 'vitest run' }), 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' });
    unlinkSync(join(root, 'src/b.ts'));
    expect(planChecks(root).checks[0]).toMatchObject({ argv: ['npm', 'run', 'test'], scope: 'full' });
  });

  it('runs in full when a changed file is neither JS/TS nor a document', () => {
    const root = repo({ 'package.json': packageJson({ test: 'vitest run' }), 'data.json': '{}\n' });
    write(root, { 'data.json': '{"a":1}\n' });
    expect(planChecks(root).checks[0]).toMatchObject({ argv: ['npm', 'run', 'test'], scope: 'full' });
  });

  it('runs in full when a test runs the changed script by path', () => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'scripts/x.mjs': 'export const a = 1;\n',
      'tests/run.test.mjs': "const url = new URL('../scripts/x.mjs', import.meta.url);\n",
    });
    write(root, { 'scripts/x.mjs': 'export const a = 2;\n' });
    expect(planChecks(root).checks[0]).toMatchObject({ argv: ['npm', 'run', 'test'], scope: 'full' });
  });

  it('keeps the related run when tests only import the changed script', () => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'scripts/x.mjs': 'export const a = 1;\n',
      'tests/x.test.mjs': [
        "import { a } from '../scripts/x.mjs';",
        "const second = await import('../scripts/x.mjs');",
        "vi.mock('../scripts/x.mjs');",
        '',
      ].join('\n'),
    });
    write(root, { 'scripts/x.mjs': 'export const a = 2;\n' });
    expect(planChecks(root).checks[0]).toMatchObject({ scope: 'related' });
  });

  it('runs the root test command when a test reads a changed document by path', () => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'skills/demo/SKILL.md': '# demo\n',
      'tests/skill.test.mjs': "readFileSync(join(root, 'skills/demo/SKILL.md'));\n",
    });
    write(root, { 'skills/demo/SKILL.md': '# demo changed\n' });
    const plan = planChecks(root);
    expect(plan.checks).toContainEqual({
      name: 'tests',
      cwd: root,
      argv: ['npm', 'run', 'test'],
      fullArgv: ['npm', 'run', 'test'],
      scope: 'full',
    });
  });

  it('reports no-changes on a feature branch without changes', () => {
    const root = repo({ 'package.json': packageJson({ test: 'vitest run' }), 'a.ts': 'a\n' });
    expect(planChecks(root)).toMatchObject({ base: { full: false }, checks: [], status: 'no-changes' });
  });

  it('reports unknown after a commit on main when the root has no check command', () => {
    const root = repo({ 'a.ts': 'a\n' });
    git(root, ['checkout', '-q', 'main']);
    write(root, { 'a.ts': 'b\n' });
    git(root, ['commit', '-q', '-am', 'change']);
    const plan = planChecks(root);
    expect(plan).toMatchObject({ base: { full: true }, changed: [], checks: [], status: 'unknown' });
    expect(plan.notes.join('\n')).toContain('Pass --base <commit>.');
  });

  it('runs the lint script with only the changed files under its paths', () => {
    const root = repo({
      'package.json': packageJson({ lint: 'eslint src --max-warnings 0' }),
      'eslint.config.js': 'export default [];\n',
      'src/a.ts': 'a\n',
      'tools/b.ts': 'b\n',
    });
    write(root, { 'src/a.ts': 'a2\n', 'tools/b.ts': 'b2\n' });
    expect(planChecks(root).checks).toEqual([
      {
        name: 'lint',
        cwd: root,
        argv: ['npx', '--no-install', 'eslint', '--max-warnings', '0', '--no-warn-ignored', './src/a.ts'],
        fullArgv: ['npm', 'run', 'lint'],
        scope: 'related',
      },
    ]);
  });

  it.each(['App.vue', 'Widget.svelte'])('runs the whole lint script for a changed %s', file => {
    const root = repo({ 'package.json': packageJson({ lint: 'eslint .' }), [file]: '<template />\n' });
    write(root, { [file]: '<template><p /></template>\n' });
    const plan = planChecks(root);
    expect(plan.checks).toEqual([
      { name: 'lint', cwd: root, argv: ['npm', 'run', 'lint'], fullArgv: ['npm', 'run', 'lint'], scope: 'full' },
    ]);
    expect(plan.notes.join('\n')).not.toContain('No lint command');
  });

  it.each(["eslint 'src'", 'eslint --ext ".ts,.tsx" src'])('runs the whole lint script when it quotes its arguments (%s)', script => {
    const root = repo({ 'package.json': packageJson({ lint: script }), 'src/a.ts': 'a\n' });
    write(root, { 'src/a.ts': 'a2\n' });
    expect(planChecks(root).checks).toEqual([
      { name: 'lint', cwd: root, argv: ['npm', 'run', 'lint'], fullArgv: ['npm', 'run', 'lint'], scope: 'full' },
    ]);
  });

  it('leaves a changed file outside the paths of the lint script uncovered', () => {
    const root = repo({ 'package.json': packageJson({ lint: 'eslint src' }), 'src/a.ts': 'a\n', 'tools/b.ts': 'b\n' });
    write(root, { 'src/a.ts': 'a2\n', 'tools/b.ts': 'b2\n' });
    const plan = planChecks(root);
    expect(plan.checks.map(check => check.argv)).toEqual([['npx', '--no-install', 'eslint', './src/a.ts']]);
    expect(plan.uncovered).toEqual(['tools/b.ts']);
  });

  it('lists a changed Python file that the lint script of a JS project does not check as uncovered', () => {
    const root = repo({
      'package.json': packageJson({ lint: 'eslint .' }),
      'pyproject.toml': '[tool.ruff]\n',
      'app.py': 'x = 1\n',
    });
    write(root, { 'app.py': 'x = 2\n' });
    expect(planChecks(root).uncovered).toEqual(['app.py']);
  });

  it('does not count a root vitest run as the test of a changed Python file', () => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'api/requirements.txt': 'flask\n',
      'api/main.py': 'x = 1\n',
    });
    write(root, { 'api/main.py': 'x = 2\n' });
    expect(planChecks(root).uncovered).toEqual(['api/main.py']);
  });

  it('runs the root test command once for changed packages that the root covers', () => {
    const root = repo({
      'package.json': JSON.stringify({ workspaces: ['packages/*'], scripts: { test: 'vitest run' } }),
      'packages/a/package.json': '{"name":"a"}\n',
      'packages/b/package.json': '{"name":"b"}\n',
      'packages/a/x.ts': 'a\n',
      'packages/b/y.ts': 'b\n',
    });
    write(root, { 'packages/a/x.ts': 'a2\n', 'packages/b/y.ts': 'b2\n' });
    const plan = planChecks(root);
    expect(plan.checks).toEqual([
      {
        name: 'tests',
        cwd: root,
        argv: ['npm', 'run', 'test', '--', '--changed', mainSha(root)],
        fullArgv: ['npm', 'run', 'test'],
        scope: 'related',
      },
    ]);
  });

  it('honours a pnpm-workspace.yaml the same way as workspaces', () => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'packages/a/package.json': '{"name":"a"}\n',
      'packages/a/x.ts': 'a\n',
    });
    write(root, { 'packages/a/x.ts': 'a2\n' });
    expect(planChecks(root).checks.map(check => check.cwd)).toEqual([root]);
  });

  it('runs each changed package on its own when the root has no test command', () => {
    const root = repo({
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      'packages/a/package.json': packageJson({ test: 'vitest run' }),
      'packages/b/package.json': packageJson({ test: 'vitest run' }),
      'packages/a/x.ts': 'a\n',
      'packages/b/y.ts': 'b\n',
    });
    write(root, { 'packages/a/x.ts': 'a2\n', 'packages/b/y.ts': 'b2\n' });
    const plan = planChecks(root);
    expect(plan.checks.map(check => check.cwd)).toEqual([join(root, 'packages/a'), join(root, 'packages/b')]);
    expect(plan.notes).toContain(
      'The repository root has no tests command, so each changed package was checked on its own. Packages that depend on them were not checked.',
    );
  });

  it('gives no no-root-command note when the root test command does not run the changed package', () => {
    const root = repo({
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      'go.mod': 'module example\n',
      'packages/a/package.json': packageJson({ test: 'vitest run' }),
      'packages/a/x.ts': 'a\n',
    });
    write(root, { 'packages/a/x.ts': 'a2\n' });
    const plan = planChecks(root);
    expect(plan.checks.map(check => check.cwd)).toEqual([join(root, 'packages/a')]);
    expect(plan.notes.join('\n')).not.toContain('The repository root has no tests command');
  });

  it('lists a changed file that no command covers as uncovered', () => {
    const root = repo({
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      'packages/a/package.json': packageJson({ test: 'vitest run' }),
      'packages/b/package.json': packageJson({ build: 'tsc -b' }),
      'packages/a/x.ts': 'a\n',
      'packages/b/y.ts': 'b\n',
    });
    write(root, { 'packages/a/x.ts': 'a2\n', 'packages/b/y.ts': 'b2\n' });
    expect(planChecks(root).uncovered).toEqual(['packages/b/y.ts']);
  });

  it('runs pytest in a directory with a pytest config and the root test command is not run', () => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'api/pyproject.toml': '[tool.pytest.ini_options]\n',
      'api/x.py': 'x = 1\n',
    });
    write(root, { 'api/x.py': 'x = 2\n' });
    const plan = planChecks(root);
    expect(plan.checks).toEqual([
      { name: 'tests', cwd: join(root, 'api'), argv: ['pytest'], fullArgv: ['pytest'], scope: 'full' },
    ]);
    expect(plan.notes).toContain('The repository root checks did not run: no changed file belongs to them.');
  });

  it('also runs the root test command when a root test names the changed Python file', () => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'api/pyproject.toml': '[tool.pytest.ini_options]\n',
      'api/x.py': 'x = 1\n',
      'tests/x.test.ts': "spawnSync('python', [join(root, 'api/x.py')]);\n",
    });
    write(root, { 'api/x.py': 'x = 2\n' });
    const cwds = planChecks(root).checks.map(check => check.cwd);
    expect(cwds).toEqual(expect.arrayContaining([root, join(root, 'api')]));
  });

  it('runs a package test command in that package when the root does not cover it', () => {
    const root = repo({
      'package.json': JSON.stringify({ workspaces: ['packages/*'], scripts: { test: 'vitest run' } }),
      'web/package.json': packageJson({ test: 'vitest run' }),
      'web/x.ts': 'x\n',
    });
    write(root, { 'web/x.ts': 'x2\n' });
    expect(planChecks(root).checks.map(check => check.cwd)).toEqual([join(root, 'web')]);
  });

  it('runs the root command for a changed package whose package.json has no scripts', () => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'web/package.json': '{"type":"module"}\n',
      'web/x.ts': 'x\n',
    });
    write(root, { 'web/x.ts': 'x2\n' });
    expect(planChecks(root).checks.map(check => check.cwd)).toEqual([root]);
  });

  it('with full, runs the root command and names the separate projects it did not run', () => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'web/package.json': packageJson({ test: 'vitest run' }),
      'web/x.ts': 'x\n',
      'src/a.ts': 'a\n',
    });
    write(root, { 'src/a.ts': 'a2\n' });
    const plan = planChecks(root, { full: true });
    expect(plan.checks).toEqual([
      { name: 'tests', cwd: root, argv: ['npm', 'run', 'test'], fullArgv: ['npm', 'run', 'test'], scope: 'full' },
    ]);
    expect(plan.notes).toContain('Separate projects that did not run: web.');
  });

  it('runs cargo test --workspace at the root for a changed member of the Cargo workspace', () => {
    const root = repo({
      'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
      'crates/core/Cargo.toml': '[package]\nname = "core"\nversion = "0.1.0"\n',
      'crates/core/src/lib.rs': 'pub fn a() {}\n',
      'crates/cli/Cargo.toml': '[package]\nname = "cli"\nversion = "0.1.0"\n',
      'crates/cli/src/main.rs': 'fn main() {}\n',
    });
    write(root, { 'crates/core/src/lib.rs': 'pub fn b() {}\n' });
    const plan = planChecks(root);
    expect(plan.checks).toEqual([
      {
        name: 'tests',
        cwd: root,
        argv: ['cargo', 'test', '--workspace'],
        fullArgv: ['cargo', 'test', '--workspace'],
        scope: 'full',
      },
    ]);
    expect(plan.notes.join('\n')).not.toMatch(/did not run|no changed file belongs/);
    expect(planChecks(root, { full: true }).notes.join('\n')).not.toContain('Separate projects');
  });

  it('matches a workspace pattern with braces against the packages it names', () => {
    const root = repo({
      'package.json': JSON.stringify({ workspaces: ['{apps,packages}/*'], scripts: { test: 'vitest run' } }),
      'apps/web/package.json': packageJson({ test: 'vitest run' }),
      'apps/web/x.ts': 'x\n',
    });
    write(root, { 'apps/web/x.ts': 'x2\n' });
    expect(planChecks(root).checks.map(check => check.cwd)).toEqual([root]);
  });

  it('runs the whole lint script when the related arguments would overflow the Windows command line', () => {
    const files = Object.fromEntries(
      Array.from({ length: 150 }, (_, i) => [`src/feature-${i}-with-a-long-descriptive-name-for-the-check.ts`, 'a\n']),
    );
    const root = repo({ 'package.json': packageJson({ lint: 'eslint src' }), ...files });
    write(root, Object.fromEntries(Object.keys(files).map(path => [path, 'b\n'])));
    expect(planChecks(root).checks).toEqual([
      { name: 'lint', cwd: root, argv: ['npm', 'run', 'lint'], fullArgv: ['npm', 'run', 'lint'], scope: 'full' },
    ]);
  });

  it.each([
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lock', 'bun'],
    ['package-lock.json', 'npm'],
  ])('runs the test script with the package manager of the %s', (lockFile, manager) => {
    const root = repo({ 'package.json': packageJson({ test: 'vitest run' }), [lockFile]: '', 'src/a.ts': 'a\n' });
    write(root, { 'src/a.ts': 'b\n' });
    expect(planChecks(root).checks[0]).toMatchObject({ fullArgv: [manager, 'run', 'test'] });
  });

  it('takes the package manager from the packageManager field before a lock file', () => {
    const root = repo({
      'package.json': JSON.stringify({ packageManager: 'pnpm@9.0.0', scripts: { test: 'vitest run' } }),
      'yarn.lock': '',
      'src/a.ts': 'a\n',
    });
    write(root, { 'src/a.ts': 'b\n' });
    expect(planChecks(root).checks[0]).toMatchObject({ fullArgv: ['pnpm', 'run', 'test'] });
  });

  it('runs the eslint binary of a yarn project through yarn', () => {
    const root = repo({ 'package.json': packageJson({ lint: 'eslint src' }), 'yarn.lock': '', 'src/a.ts': 'a\n' });
    write(root, { 'src/a.ts': 'b\n' });
    expect(planChecks(root).checks[0]?.argv.slice(0, 2)).toEqual(['yarn', 'eslint']);
  });
});

describe('planChecks commands', () => {
  const crate = (name: string): string => `[package]\nname = "${name}"\nversion = "0.1.0"\n`;
  const cargoTest = { name: 'tests', argv: ['cargo', 'test', '--workspace'], fullArgv: ['cargo', 'test', '--workspace'] };

  it.each([
    ['a blank line above [workspace]', '\n[workspace]\nmembers = ["crates/core"]\n'],
    ['CRLF line endings', '[workspace]\r\nmembers = ["crates/core"]\r\n'],
    [
      'comments on the header and in the array',
      '[workspace] # the crates\nmembers = [\n  "crates/core", # the core crate\n  # "crates/gone",\n]\n',
    ],
  ])('reaches a Cargo member from the root with %s', (_label, cargoToml) => {
    const root = repo({
      'Cargo.toml': cargoToml,
      'crates/core/Cargo.toml': crate('core'),
      'crates/core/src/lib.rs': 'pub fn a() {}\n',
    });
    write(root, { 'crates/core/src/lib.rs': 'pub fn b() {}\n' });
    expect(planChecks(root).checks).toEqual([{ ...cargoTest, cwd: root, fullArgv: cargoTest.fullArgv, scope: 'full' }]);
  });

  it('does not read a member named only in a comment', () => {
    const root = repo({
      'Cargo.toml': '[workspace]\nmembers = [\n  "crates/core", # "crates/gone"\n]\n',
      'crates/core/Cargo.toml': crate('core'),
      'crates/core/src/lib.rs': 'pub fn a() {}\n',
      'crates/gone/Cargo.toml': crate('gone'),
      'crates/gone/src/lib.rs': 'pub fn a() {}\n',
    });
    write(root, { 'crates/gone/src/lib.rs': 'pub fn b() {}\n' });
    expect(planChecks(root).checks).toEqual([
      { name: 'tests', cwd: join(root, 'crates/gone'), argv: ['cargo', 'test'], fullArgv: ['cargo', 'test'], scope: 'full' },
    ]);
  });

  it('runs a Cargo member its own npm test script as well as the root cargo test', () => {
    const root = repo({
      'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
      'crates/core/Cargo.toml': crate('core'),
      'crates/core/package.json': packageJson({ test: 'vitest run' }),
      'crates/core/src/lib.rs': 'pub fn a() {}\n',
    });
    write(root, { 'crates/core/src/lib.rs': 'pub fn b() {}\n' });
    expect(planChecks(root).checks).toEqual([
      { ...cargoTest, cwd: root, fullArgv: cargoTest.fullArgv, scope: 'full' },
      { name: 'tests', cwd: join(root, 'crates/core'), argv: ['npm', 'run', 'test'], fullArgv: ['npm', 'run', 'test'], scope: 'full' },
    ]);
  });

  it('runs a Cargo member its own pytest as well as the root cargo test', () => {
    const root = repo({
      'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
      'crates/py/Cargo.toml': crate('py'),
      'crates/py/pyproject.toml': '[tool.pytest.ini_options]\n',
      'crates/py/x.py': 'x = 1\n',
    });
    write(root, { 'crates/py/x.py': 'x = 2\n' });
    expect(planChecks(root).checks).toEqual([
      { ...cargoTest, cwd: root, fullArgv: cargoTest.fullArgv, scope: 'full' },
      { name: 'tests', cwd: join(root, 'crates/py'), argv: ['pytest'], fullArgv: ['pytest'], scope: 'full' },
    ]);
  });

  it.each([
    { manager: 'npm', lockFile: null, before: ['npm', 'run', 'test', '--', '--changed'] },
    { manager: 'pnpm', lockFile: 'pnpm-lock.yaml', before: ['pnpm', 'run', 'test', '--changed'] },
    { manager: 'yarn', lockFile: 'yarn.lock', before: ['yarn', 'run', 'test', '--changed'] },
    { manager: 'bun', lockFile: 'bun.lock', before: ['bun', 'run', 'test', '--changed'] },
  ])('passes the related vitest arguments to $manager', ({ manager, lockFile, before }) => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      ...(lockFile === null ? {} : { [lockFile]: '' }),
      'src/a.ts': 'a\n',
    });
    write(root, { 'src/a.ts': 'b\n' });
    expect(planChecks(root).checks).toEqual([
      {
        name: 'tests',
        cwd: root,
        argv: [...before, mainSha(root)],
        fullArgv: [manager, 'run', 'test'],
        scope: 'related',
      },
    ]);
  });

  it('passes --changedSince to jest through pnpm without `--`', () => {
    const root = repo({ 'package.json': packageJson({ test: 'jest' }), 'pnpm-lock.yaml': '', 'src/a.ts': 'a\n' });
    write(root, { 'src/a.ts': 'b\n' });
    expect(planChecks(root).checks[0]).toMatchObject({
      argv: ['pnpm', 'run', 'test', `--changedSince=${mainSha(root)}`],
      scope: 'related',
    });
  });

  it('runs the related lint when the changed file outside the lint paths has an extension the script does not name', () => {
    const root = repo({
      'package.json': packageJson({ lint: 'eslint src --ext .js' }),
      'src/a.js': 'a\n',
      'tools/b.ts': 'b\n',
    });
    write(root, { 'src/a.js': 'a2\n', 'tools/b.ts': 'b2\n' });
    expect(planChecks(root).checks).toEqual([
      {
        name: 'lint',
        cwd: root,
        argv: ['npx', '--no-install', 'eslint', '--ext', '.js', './src/a.js'],
        fullArgv: ['npm', 'run', 'lint'],
        scope: 'related',
      },
    ]);
  });

  it('lists a changed non-JS file as uncovered when an eslint script is quoted', () => {
    const root = repo({ 'package.json': packageJson({ lint: "eslint 'src'" }), 'src/a.ts': 'a\n', 'src/x.rb': 'x\n' });
    write(root, { 'src/a.ts': 'a2\n', 'src/x.rb': 'x2\n' });
    expect(planChecks(root).uncovered).toEqual(['src/x.rb']);
  });

  it.each([
    { manager: 'npm', lockFile: null, bin: ['npx', '--no-install', 'eslint'] },
    { manager: 'pnpm', lockFile: 'pnpm-lock.yaml', bin: ['pnpm', 'exec', 'eslint'] },
    { manager: 'yarn', lockFile: 'yarn.lock', bin: ['yarn', 'eslint'] },
    { manager: 'bun', lockFile: 'bun.lock', bin: ['bunx', '--no-install', 'eslint'] },
  ])('runs the eslint binary of a $manager project through its package manager', ({ manager, lockFile, bin }) => {
    const root = repo({
      'package.json': packageJson({ lint: 'eslint src' }),
      ...(lockFile === null ? {} : { [lockFile]: '' }),
      'src/a.ts': 'a\n',
    });
    write(root, { 'src/a.ts': 'b\n' });
    expect(planChecks(root).checks).toEqual([
      { name: 'lint', cwd: root, argv: [...bin, './src/a.ts'], fullArgv: [manager, 'run', 'lint'], scope: 'related' },
    ]);
  });

  it('runs the eslint binary of a yarn project through yarn exec when a script has its name', () => {
    const root = repo({
      'package.json': packageJson({ lint: 'eslint src', eslint: 'eslint --version' }),
      'yarn.lock': '',
      'src/a.ts': 'a\n',
    });
    write(root, { 'src/a.ts': 'b\n' });
    expect(planChecks(root).checks).toEqual([
      {
        name: 'lint',
        cwd: root,
        argv: ['yarn', 'exec', 'eslint', './src/a.ts'],
        fullArgv: ['yarn', 'run', 'lint'],
        scope: 'related',
      },
    ]);
  });

  it.each(['src/b.js', 'src/c.mjs', 'src/d.cjs'])('leaves %s out of a bare tsc run without allowJs', file => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'tsconfig.json': '{}\n',
      '.gitignore': 'node_modules/\n',
      'node_modules/.bin/tsc': '',
      'src/a.ts': 'a\n',
      [file]: 'b\n',
    });
    write(root, { [file]: 'b2\n' });
    expect(planChecks(root).notes).toContain(`No types command covers: ${file}`);
  });

  it.each(['src/b.js', 'src/c.mjs', 'src/d.cjs'])('checks %s with tsc when allowJs is set', file => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'tsconfig.json': '{"compilerOptions":{"allowJs":true}}\n',
      '.gitignore': 'node_modules/\n',
      'node_modules/.bin/tsc': '',
      'src/a.ts': 'a\n',
      [file]: 'b\n',
    });
    write(root, { [file]: 'b2\n' });
    const plan = planChecks(root);
    expect(plan.notes.join('\n')).not.toContain('No types command covers');
    expect(plan.checks).toContainEqual({
      name: 'types',
      cwd: root,
      argv: ['npx', '--no-install', 'tsc', '--noEmit'],
      fullArgv: ['npx', '--no-install', 'tsc', '--noEmit'],
      scope: 'full',
    });
  });

  it.each(['src/App.vue', 'src/Widget.svelte'])('never checks %s with a bare tsc run, even with allowJs', file => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'tsconfig.json': '{"compilerOptions":{"allowJs":true}}\n',
      '.gitignore': 'node_modules/\n',
      'node_modules/.bin/tsc': '',
      [file]: '<template />\n',
    });
    write(root, { [file]: '<template><p /></template>\n' });
    expect(planChecks(root).notes).toContain(`No types command covers: ${file}`);
  });

  it('counts a changed file that a test runs in full as covered', () => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'lib/x.rb': 'x = 1\n',
      'tests/run.test.ts': "spawnSync('ruby', [join(root, 'lib/x.rb')]);\n",
    });
    write(root, { 'lib/x.rb': 'x = 2\n' });
    const plan = planChecks(root);
    expect(plan.uncovered).toEqual([]);
    expect(plan.notes.join('\n')).not.toContain('No tests command covers');
  });
});

describe('planChecks tsc', () => {
  it('checks JS files with tsc when only checkJs is set', () => {
    const root = tscRepo({ 'tsconfig.json': jsonFile({ compilerOptions: { checkJs: true } }) });
    expect(planChecks(root).notes.join('\n')).not.toContain('No types command covers');
  });

  it('lets allowJs decide over checkJs when both are set', () => {
    const root = tscRepo({ 'tsconfig.json': jsonFile({ compilerOptions: { allowJs: false, checkJs: true } }) });
    expect(planChecks(root).notes).toContain('No types command covers: src/b.js');
  });

  it('takes allowJs from the base config over checkJs of the extending one, as tsc does', () => {
    const root = tscRepo({
      'tsconfig.json': jsonFile({ extends: './tsconfig.base.json', compilerOptions: { checkJs: true } }),
      'tsconfig.base.json': jsonFile({ compilerOptions: { allowJs: false } }),
    });
    expect(planChecks(root).notes).toContain('No types command covers: src/b.js');
  });

  it('takes allowJs from the extending config over checkJs of the base one', () => {
    const root = tscRepo({
      'tsconfig.json': jsonFile({ extends: './tsconfig.base.json', compilerOptions: { allowJs: true } }),
      'tsconfig.base.json': jsonFile({ compilerOptions: { checkJs: false } }),
    });
    expect(planChecks(root).notes.join('\n')).not.toContain('No types command covers');
  });

  it('reads allowJs from the tsconfig it extends', () => {
    const root = tscRepo({
      'tsconfig.json': jsonFile({ extends: './tsconfig.base.json' }),
      'tsconfig.base.json': jsonFile({ compilerOptions: { allowJs: true } }),
    });
    expect(planChecks(root).notes.join('\n')).not.toContain('No types command covers');
  });

  it('lets the extending tsconfig turn allowJs off', () => {
    const root = tscRepo({
      'tsconfig.json': jsonFile({ extends: './tsconfig.base.json', compilerOptions: { allowJs: false } }),
      'tsconfig.base.json': jsonFile({ compilerOptions: { allowJs: true } }),
    });
    expect(planChecks(root).notes).toContain('No types command covers: src/b.js');
  });

  it.each(['./missing.json', '@tsconfig/node20/tsconfig.json'])(
    'leaves JS files out of tsc when the extends target %s cannot be read and nothing before it sets allowJs or checkJs',
    spec => {
      const root = tscRepo({ 'tsconfig.json': jsonFile({ extends: spec }) });
      expect(planChecks(root).notes).toContain('No types command covers: src/b.js');
    },
  );

  it.each(['./missing.json', '@tsconfig/node20/tsconfig.json'])(
    'keeps the local allowJs: false over the extends target %s that cannot be read',
    spec => {
      const root = tscRepo({ 'tsconfig.json': jsonFile({ extends: spec, compilerOptions: { allowJs: false } }) });
      expect(planChecks(root).notes).toContain('No types command covers: src/b.js');
    },
  );

  it.each(['./missing.json', '@tsconfig/node20/tsconfig.json'])(
    'checks JS files with tsc, and names the types check as uncertain, when the local allowJs: true is set and the extends target %s cannot be read',
    spec => {
      const root = tscRepo({ 'tsconfig.json': jsonFile({ extends: spec, compilerOptions: { allowJs: true } }) });
      const notes = planChecks(root).notes;
      expect(notes).not.toContain('No types command covers');
      expect(notes.filter(note => note.includes('is uncertain'))).toEqual([
        'The types check of the root is uncertain: its tsconfig chain sets include, exclude or files, or cannot be read.',
      ]);
    },
  );

  it('names the types check as uncertain once, not per changed TS file, when an include may leave a file out of tsc', () => {
    const root = tscRepo({ 'tsconfig.json': jsonFile({ include: ['src/other'] }) });
    expect(planChecks(root).notes.filter(note => note.includes('is uncertain'))).toEqual([
      'The types check of the root is uncertain: its tsconfig chain sets include, exclude or files, or cannot be read.',
    ]);
  });

  it.each(['include', 'exclude', 'files'])('notes that tsc coverage is uncertain when the tsconfig sets %s', key => {
    const root = tscRepo({ 'tsconfig.json': jsonFile({ [key]: ['src/a.ts'] }) });
    expect(planChecks(root).notes).toContain(
      'The types check of the root is uncertain: its tsconfig chain sets include, exclude or files, or cannot be read.',
    );
  });

  it('gives no uncertainty note for a tsconfig without include, exclude or files', () => {
    const root = tscRepo({ 'tsconfig.json': jsonFile({ compilerOptions: { allowJs: false } }) });
    expect(planChecks(root).notes.join('\n')).not.toContain('is uncertain');
  });
});

describe('planChecks coverage', () => {
  it.each([
    'npx vitest run',
    'cross-env CI=1 jest',
    'CI=1 mocha',
    'npx --no-install ava',
    'node --test',
    'playwright test',
    'yarn jest',
    'yarn exec jest',
    'pnpm vitest run',
    'pnpm exec vitest run',
    'bun test',
    'bunx --no-install vitest',
    'react-scripts test',
    'c8 mocha',
    'nyc mocha',
    'node --experimental-vm-modules node_modules/jest/bin/jest.js',
    'node node_modules/.bin/vitest run',
  ])('covers only JS and TS files with the test script %s', script => {
    const root = repo({ 'package.json': packageJson({ test: script }), 'src/a.ts': 'a\n', 'tools/b.py': 'b\n' });
    write(root, { 'src/a.ts': 'a2\n', 'tools/b.py': 'b2\n' });
    expect(planChecks(root).uncovered).toEqual(['tools/b.py']);
  });

  it.each([
    ['go test ./... && vitest run', 'main.go'],
    ['pytest && jest', 'tools/b.py'],
    ['cargo test && vitest run', 'src/lib.rs'],
    ['uv run pytest && vitest run', 'tools/b.py'],
    ['poetry run pytest && jest', 'tools/b.py'],
    ['pipenv run pytest && jest', 'tools/b.py'],
    ['coverage run -m pytest && jest', 'tools/b.py'],
  ])('covers a changed file of each language that the script runs (%s)', (script, file) => {
    const root = repo({ 'package.json': packageJson({ test: script }), 'src/a.ts': 'a\n', [file]: 'x\n' });
    write(root, { 'src/a.ts': 'a2\n', [file]: 'y\n' });
    expect(planChecks(root).uncovered).toEqual([]);
  });

  it.each([
    ['go test ./... && vitest run', 'tools/b.py'],
    ['pytest && jest', 'main.go'],
    ['cargo test && vitest run', 'tools/b.py'],
    ['uv run pytest && jest', 'main.go'],
    ['coverage run -m pytest && jest', 'main.go'],
    ['coverage run tools/b.py && jest', 'tools/b.py'],
  ])('leaves a changed file of a language that no segment runs uncovered (%s)', (script, file) => {
    const root = repo({ 'package.json': packageJson({ test: script }), 'src/a.ts': 'a\n', [file]: 'x\n' });
    write(root, { 'src/a.ts': 'a2\n', [file]: 'y\n' });
    expect(planChecks(root).uncovered).toEqual([file]);
  });

  it('keeps the former rule for a segment it does not recognize', () => {
    const root = repo({ 'package.json': packageJson({ test: 'tsc --noEmit && vitest run' }), 'tools/b.py': 'b\n' });
    write(root, { 'tools/b.py': 'b2\n' });
    expect(planChecks(root).uncovered).toEqual(['tools/b.py']);
  });

  it('covers every changed file with a test script that names a runner only as an argument', () => {
    const root = repo({
      'package.json': packageJson({ test: 'node scripts/check.mjs --runner vitest' }),
      'src/a.ts': 'a\n',
      'tools/b.py': 'b\n',
    });
    write(root, { 'src/a.ts': 'a2\n', 'tools/b.py': 'b2\n' });
    expect(planChecks(root).uncovered).toEqual([]);
  });

  it.each([
    'src/Main.java',
    'lib/x.kt',
    'web/x.php',
    'native/a.c',
    'native/binding.cpp',
    'native/a.cc',
    'native/a.h',
    'native/a.hpp',
    'src/Program.cs',
    'ios/App.swift',
    'src/Main.scala',
    'scripts/run.sh',
    'scripts/run.bash',
    'scripts/run.ps1',
  ])(
    'lists a changed %s as uncovered when no command checks it',
    file => {
      const root = repo({ 'package.json': packageJson({ test: 'vitest run' }), [file]: 'x\n' });
      write(root, { [file]: 'y\n' });
      expect(planChecks(root).uncovered).toEqual([file]);
    },
  );

  it('does not list a changed document or JSON file as uncovered', () => {
    const root = repo({ 'package.json': packageJson({ test: 'vitest run' }), 'docs/a.md': 'a\n', 'data.json': '{}\n' });
    write(root, { 'docs/a.md': 'b\n', 'data.json': '{"a":1}\n' });
    expect(planChecks(root).uncovered).toEqual([]);
  });

  it('does not count a test that the test command does not run as naming the changed file', () => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'lib/x.rb': 'x = 1\n',
      'tests/run.test.py': "spawnSync('ruby', [join(root, 'lib/x.rb')]);\n",
    });
    write(root, { 'lib/x.rb': 'x = 2\n' });
    expect(planChecks(root).uncovered).toEqual(['lib/x.rb']);
  });

  it.each(['App.vue', 'Widget.svelte'])('notes that the lint coverage of a changed %s is uncertain', file => {
    const root = repo({ 'package.json': packageJson({ lint: 'eslint .' }), [file]: '<template />\n' });
    write(root, { [file]: '<template><p /></template>\n' });
    expect(planChecks(root).notes).toContain(`Coverage of the lint command is uncertain for ${file}; the full command ran.`);
  });

  it('gives no uncertainty note for a lint script that checks every changed file', () => {
    const root = repo({ 'package.json': packageJson({ lint: 'eslint src' }), 'src/a.ts': 'a\n' });
    write(root, { 'src/a.ts': 'a2\n' });
    expect(planChecks(root).notes.join('\n')).not.toContain('is uncertain');
  });

  it.each<{ label: string; rootFiles: Record<string, string> }>([
    { label: 'go.mod', rootFiles: { 'go.mod': 'module example\n' } },
    { label: 'Cargo.toml', rootFiles: { 'Cargo.toml': '[package]\nname = "root"\nversion = "0.1.0"\n' } },
  ])('runs a workspace package test script when the root test command is $label', ({ rootFiles }) => {
    const root = repo({
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      ...rootFiles,
      'packages/a/package.json': packageJson({ test: 'vitest run' }),
      'packages/a/x.ts': 'a\n',
    });
    write(root, { 'packages/a/x.ts': 'a2\n' });
    expect(planChecks(root).checks.map(check => check.cwd)).toEqual([join(root, 'packages/a')]);
  });
});

describe('judgeRelated and ranTests', () => {
  it('judges a related run by its exit code and its output', () => {
    expect(judgeRelated(0, 'No test files found')).toBe('run-full');
    expect(judgeRelated(0, ' Tests  3 passed (3)')).toBe('passed');
    expect(judgeRelated(1, 'SyntaxError')).toBe('failed');
    expect(judgeRelated(1, 'No tests found, exiting with code 1')).toBe('run-full');
  });

  it('finds the tests line after the colours are removed', () => {
    expect(ranTests('\u001b[32m Tests  2 passed\u001b[39m')).toBe(true);
    expect(ranTests('Test Files  1 passed')).toBe(false);
  });
});
