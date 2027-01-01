import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { relatedTestCommand } from '../plan.js';

const SCRUBBED = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'];
const IDENTITY = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};
const roots: string[] = [];

beforeAll(() => {
  for (const key of SCRUBBED) delete process.env[key];
});

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENTITY } }).trim();
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** A repository with `files` committed on `main`. The changes a test makes afterwards in the working tree are the change. */
function repo(files: Record<string, string>): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'related-test-command-')));
  roots.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  write(root, files);
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '--no-gpg-sign', '-m', 'base']);
  return root;
}

const headOf = (root: string): string => git(root, ['rev-parse', 'HEAD']);
const shortOf = (root: string, sha: string): string => git(root, ['rev-parse', '--short', sha]);
const packageJson = (scripts: Record<string, string>): string => `${JSON.stringify({ name: 'x', scripts }, null, 2)}\n`;

describe('relatedTestCommand', () => {
  it('runs the Vitest script with --changed <short head> for a changed source file', () => {
    const root = repo({ 'package.json': packageJson({ test: 'vitest run' }), 'src/a.ts': 'export {};\n' });
    write(root, { 'src/a.ts': 'export const a = 1;\n' });
    expect(relatedTestCommand(root, 'test', headOf(root))).toBe(
      `npm run test -- --changed ${shortOf(root, headOf(root))}`,
    );
  });

  it('adds --run to a plain Vitest script', () => {
    const root = repo({ 'package.json': packageJson({ test: 'vitest' }), 'src/a.ts': 'export {};\n' });
    write(root, { 'src/a.ts': 'export const a = 1;\n' });
    expect(relatedTestCommand(root, 'test', headOf(root))).toBe(
      `npm run test -- --run --changed ${shortOf(root, headOf(root))}`,
    );
  });

  it('gives test:run the same --changed form as test', () => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run', 'test:run': 'vitest run' }),
      'src/a.ts': 'export {};\n',
    });
    write(root, { 'src/a.ts': 'export const a = 1;\n' });
    expect(relatedTestCommand(root, 'test:run', headOf(root))).toBe(
      `npm run test:run -- --changed ${shortOf(root, headOf(root))}`,
    );
  });

  it('uses --changedSince for a Jest script', () => {
    const root = repo({ 'package.json': packageJson({ test: 'jest' }), 'src/a.ts': 'export {};\n' });
    write(root, { 'src/a.ts': 'export const a = 1;\n' });
    expect(relatedTestCommand(root, 'test', headOf(root))).toBe(
      `npm run test -- --changedSince=${shortOf(root, headOf(root))}`,
    );
  });

  it('returns null without a head', () => {
    const root = repo({ 'package.json': packageJson({ test: 'vitest run' }), 'src/a.ts': 'export {};\n' });
    write(root, { 'src/a.ts': 'export const a = 1;\n' });
    expect(relatedTestCommand(root, 'test', undefined)).toBeNull();
  });

  it('returns null when the head is not a commit hash', () => {
    const root = repo({ 'package.json': packageJson({ test: 'vitest run' }), 'src/a.ts': 'export {};\n' });
    write(root, { 'src/a.ts': 'export const a = 1;\n' });
    expect(relatedTestCommand(root, 'test', 'HEAD')).toBeNull();
  });

  it('returns null when the head is not an ancestor of HEAD', () => {
    const root = repo({ 'package.json': packageJson({ test: 'vitest run' }), 'src/a.ts': 'export {};\n' });
    write(root, { 'src/a.ts': 'export const a = 1;\n' });
    git(root, ['add', '-A']);
    git(root, ['commit', '-q', '--no-gpg-sign', '-m', 'work']);
    const old = headOf(root);
    git(root, ['commit', '-q', '--amend', '--no-gpg-sign', '-m', 'amended']);
    write(root, { 'src/a.ts': 'export const a = 2;\n' });
    expect(relatedTestCommand(root, 'test', old)).toBeNull();
  });

  it('returns null when nothing changed since the head', () => {
    const root = repo({ 'package.json': packageJson({ test: 'vitest run' }), 'src/a.ts': 'export {};\n' });
    expect(relatedTestCommand(root, 'test', headOf(root))).toBeNull();
  });

  it('returns null when a changed code file lies outside the directory', () => {
    const root = repo({
      'pkg/package.json': packageJson({ test: 'vitest run' }),
      'pkg/src/a.ts': 'export {};\n',
      'other/src/b.ts': 'export {};\n',
    });
    write(root, { 'pkg/src/a.ts': 'export const a = 1;\n', 'other/src/b.ts': 'export const b = 1;\n' });
    expect(relatedTestCommand(join(root, 'pkg'), 'test', headOf(root))).toBeNull();
  });

  it('keeps the related run when every changed code file lies inside the directory', () => {
    const root = repo({
      'pkg/package.json': packageJson({ test: 'vitest run' }),
      'pkg/src/a.ts': 'export {};\n',
      'other/src/b.ts': 'export {};\n',
    });
    write(root, { 'pkg/src/a.ts': 'export const a = 1;\n' });
    expect(relatedTestCommand(join(root, 'pkg'), 'test', headOf(root))).toBe(
      `npm run test -- --changed ${shortOf(root, headOf(root))}`,
    );
  });

  it.each([
    [
      'a deleted file',
      (root: string) => {
        unlinkSync(join(root, 'src/a.ts'));
      },
    ],
    [
      'a changed Vitest config',
      (root: string) => {
        write(root, { 'vitest.config.ts': 'export default { test: {} };\n' });
      },
    ],
    [
      'a changed JSON file',
      (root: string) => {
        write(root, { 'data.json': '{}\n' });
      },
    ],
  ])('returns null for %s, which needs the full scope', (_name, change) => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'src/a.ts': 'export {};\n',
      'vitest.config.ts': 'export default {};\n',
      'data.json': '[]\n',
    });
    change(root);
    expect(relatedTestCommand(root, 'test', headOf(root))).toBeNull();
  });

  it('returns null when a test reads the changed file by path', () => {
    const root = repo({
      'package.json': packageJson({ test: 'vitest run' }),
      'src/a.ts': 'export {};\n',
      'tests/run.test.ts': "const file = new URL('../src/a.ts', import.meta.url);\n",
    });
    write(root, { 'src/a.ts': 'export const a = 1;\n' });
    expect(relatedTestCommand(root, 'test', headOf(root))).toBeNull();
  });

  it.each([
    ['a script that is not Vitest or Jest', { test: 'node --test' }, 'test'],
    ['a script with shell syntax', { test: 'vitest run && node scripts/check.js' }, 'test'],
    ['a script that is missing', { test: 'vitest run' }, 'test:run'],
    ['a script that is not a test script', { test: 'vitest run', lint: 'vitest run' }, 'lint'],
  ])('returns null for %s', (_name, scripts, script) => {
    const root = repo({ 'package.json': packageJson(scripts), 'src/a.ts': 'export {};\n' });
    write(root, { 'src/a.ts': 'export const a = 1;\n' });
    expect(relatedTestCommand(root, script, headOf(root))).toBeNull();
  });
});
