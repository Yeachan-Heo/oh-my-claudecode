/**
 * `omc review plan`: splits a change into at most six review units, leaves lockfiles, generated, vendored and binary files
 * out with a reason, and raises the wrapper signal from the paths and added lines of the reviewed files.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { planReview, readReviewPlan, type ChangedFile } from '../index.js';

const HEAD = 'a'.repeat(40);

function file(path: string, added: number, extra: Partial<ChangedFile> = {}): ChangedFile {
  return { path, added, removed: 0, binary: false, generated: false, addedLines: [], ...extra };
}

describe('planReview', () => {
  it('leaves out lockfile, binary, generated and vendored files with a reason and keeps a test with its file', () => {
    const plan = planReview(HEAD, [
      file('package-lock.json', 50),
      file('src/a.ts', 120, { addedLines: ['export const a = 1;'] }),
      file('src/a.test.ts', 80, { addedLines: ['test("a", () => {});'] }),
      file('src/b/CachedProvider.ts', 100, { addedLines: ['export class CachedProvider {}'] }),
      file('logo.png', 0, { binary: true }),
      file('gen/x.ts', 10, { generated: true }),
      file('vendor/lib/util.js', 5),
    ]);

    expect(plan.head).toBe(HEAD);
    expect(plan.excluded).toEqual([
      { path: 'package-lock.json', reason: 'lockfile' },
      { path: 'logo.png', reason: 'binary' },
      { path: 'gen/x.ts', reason: 'generated' },
      { path: 'vendor/lib/util.js', reason: 'vendored' },
    ]);
    const unitOfA = plan.units.find((unit) => unit.files.includes('src/a.ts'));
    expect(unitOfA?.files).toEqual(['src/a.test.ts', 'src/a.ts']);
    expect(unitOfA?.changedLines).toBe(200);
    expect(plan.wrapperSignal).toBe(true);
    expect(plan.uncovered).toEqual([]);
  });

  it('puts a README-only change in one unit with no wrapper signal', () => {
    const plan = planReview(HEAD, [file('README.md', 3, { addedLines: ['Install with npm.'] })]);

    expect(plan.units).toEqual([{ name: 'unit-1', files: ['README.md'], changedLines: 3 }]);
    expect(plan.excluded).toEqual([]);
    expect(plan.wrapperSignal).toBe(false);
  });

  it('caps 40 files of 200 lines in 8 directories at six units and covers every file once', () => {
    const paths = Array.from({ length: 40 }, (_, index) => `module-${index % 8}/file-${index}.ts`);
    const plan = planReview(
      HEAD,
      paths.map((path) => file(path, 200)),
    );

    expect(plan.units.length).toBeGreaterThanOrEqual(1);
    expect(plan.units.length).toBeLessThanOrEqual(6);
    expect(plan.units.flatMap((unit) => unit.files).sort()).toEqual([...paths].sort());
    expect(plan.uncovered).toEqual([]);
  });

  it('merges units down to maxUnits and keeps every file in a unit', () => {
    const plan = planReview(HEAD, [file('one/a.ts', 10), file('two/b.ts', 10), file('three/c.ts', 10)], 1);

    expect(plan.units).toHaveLength(1);
    expect(plan.units[0].files).toEqual(['one/a.ts', 'three/c.ts', 'two/b.ts']);
    expect(plan.units[0].changedLines).toBe(30);
  });

  it('raises the wrapper signal for an added line, not for a removed one', () => {
    const removedOnly = planReview(HEAD, [file('src/plain.ts', 1, { removed: 1, addedLines: ['const value = 2;'] })]);
    const added = planReview(HEAD, [file('src/plain.ts', 1, { addedLines: ['const proxy = makeProxy();'] })]);

    expect(removedOnly.wrapperSignal).toBe(false);
    expect(added.wrapperSignal).toBe(true);
  });

  it('raises the wrapper signal for a wrapper file name even when no added line spells it', () => {
    const plan = planReview(HEAD, [file('src/CachedStore.ts', 2, { addedLines: ['export const x = 1;'] })]);

    expect(plan.wrapperSignal).toBe(true);
  });

  it('does not let an excluded file raise the wrapper signal', () => {
    const plan = planReview(HEAD, [
      file('vendor/lib/CachedClient.ts', 5, { addedLines: ['export class CachedClient {}'] }),
      file('src/index.ts', 2, { addedLines: ['export {};'] }),
    ]);

    expect(plan.excluded).toEqual([{ path: 'vendor/lib/CachedClient.ts', reason: 'vendored' }]);
    expect(plan.wrapperSignal).toBe(false);
  });
  it('leaves OMC state out of the plan and keeps the skills under .omc/skills', () => {
    const plan = planReview(HEAD, [
      file('.omc/state/session.json', 4),
      file('sub/.omc/notepad.md', 2),
      file('.omc/skills/review.md', 3, { addedLines: ['# review'] }),
    ]);

    expect(plan.excluded).toEqual([
      { path: '.omc/state/session.json', reason: 'omc-state' },
      { path: 'sub/.omc/notepad.md', reason: 'omc-state' },
    ]);
    expect(plan.units.flatMap((unit) => unit.files)).toEqual(['.omc/skills/review.md']);
  });
});

describe('readReviewPlan', () => {
  let repo: string | undefined;

  afterEach(() => {
    if (repo !== undefined) rmSync(repo, { recursive: true, force: true });
    repo = undefined;
  });

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=omc-test', '-c', 'user.email=omc-test@example.invalid', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    });

  it('reads a committed change against its base and finds the @generated marker in the file itself', () => {
    repo = mkdtempSync(join(tmpdir(), 'omc-review-plan-'));
    mkdirSync(join(repo, 'src'));
    mkdirSync(join(repo, 'gen'));
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, 'gen', 'x.ts'), 'export const x = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');

    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\nexport const b = 2;\n');
    writeFileSync(join(repo, 'src', 'CachedStore.ts'), 'export class CachedStore {}\n');
    writeFileSync(join(repo, 'gen', 'x.ts'), '// @generated\nexport const x = 2;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'change');

    const plan = readReviewPlan({ cwd: repo, base: 'HEAD~1', maxUnits: 6 });

    expect(plan.head).toBe(git(repo, 'rev-parse', 'HEAD').trim());
    expect(plan.excluded).toEqual([{ path: 'gen/x.ts', reason: 'generated' }]);
    expect(plan.units.flatMap((unit) => unit.files).sort()).toEqual(['src/CachedStore.ts', 'src/a.ts']);
    expect(plan.wrapperSignal).toBe(true);
  });

  it('counts an untracked file as added with its lines and leaves out an ignored one', () => {
    repo = mkdtempSync(join(tmpdir(), 'omc-review-plan-'));
    mkdirSync(join(repo, 'src'));
    git(repo, 'init', '-q');
    writeFileSync(join(repo, '.gitignore'), 'build/\n');
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');

    // Neither file is staged: the tracked edit and the new file both belong to the uncommitted change.
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\nexport const b = 2;\n');
    writeFileSync(join(repo, 'src', 'fresh.ts'), 'const proxy = 1;\n');
    mkdirSync(join(repo, 'build'));
    writeFileSync(join(repo, 'build', 'out.ts'), 'export const out = 1;\n');

    const plan = readReviewPlan({ cwd: repo, base: 'HEAD', maxUnits: 6 });

    expect(plan.units.flatMap((unit) => unit.files).sort()).toEqual(['src/a.ts', 'src/fresh.ts']);
    expect(plan.units.reduce((sum, unit) => sum + unit.changedLines, 0)).toBe(2);
    expect(plan.wrapperSignal).toBe(true);
    expect(plan.uncovered).toEqual([]);

    // From a subdirectory the paths stay relative to the repository root, as they are for the tracked diff.
    const fromSubdir = readReviewPlan({ cwd: join(repo, 'src'), base: 'HEAD', maxUnits: 6 });
    expect(fromSubdir.units.flatMap((unit) => unit.files).sort()).toEqual(['src/a.ts', 'src/fresh.ts']);
  });

  it('refuses a base that starts with a dash so that it cannot be read as a git option', () => {
    repo = mkdtempSync(join(tmpdir(), 'omc-review-plan-'));
    git(repo, 'init', '-q');

    expect(() => readReviewPlan({ cwd: repo as string, base: '--output=/tmp/x', maxUnits: 6 })).toThrow(/base/);
  });

  it('diffs against the merge-base when the base has moved on, so the base commits stay out of the plan', () => {
    repo = mkdtempSync(join(tmpdir(), 'omc-review-plan-'));
    mkdirSync(join(repo, 'src'));
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    const baseBranch = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim();

    git(repo, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(repo, 'src', 'feat.ts'), 'export const feat = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'feature');

    git(repo, 'checkout', '-q', baseBranch);
    writeFileSync(join(repo, 'src', 'other.ts'), 'export const other = 1;\nexport const more = 2;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base moves on');
    git(repo, 'checkout', '-q', 'feature');

    const plan = readReviewPlan({ cwd: repo, base: baseBranch, maxUnits: 6 });

    expect(plan.units.flatMap((unit) => unit.files)).toEqual(['src/feat.ts']);
    expect(plan.excluded).toEqual([]);
  });

  it('raises the wrapper signal from an added line of a tracked file, not from a removed one', () => {
    repo = mkdtempSync(join(tmpdir(), 'omc-review-plan-'));
    mkdirSync(join(repo, 'src'));
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'src', 'plain.ts'), 'const proxy = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    writeFileSync(join(repo, 'src', 'plain.ts'), 'const value = 2;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'removes the proxy line');

    expect(readReviewPlan({ cwd: repo, base: 'HEAD~1', maxUnits: 6 }).wrapperSignal).toBe(false);

    writeFileSync(join(repo, 'src', 'plain.ts'), 'const value = 2;\nconst proxy = 3;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'adds a proxy line');

    expect(readReviewPlan({ cwd: repo, base: 'HEAD~1', maxUnits: 6 }).wrapperSignal).toBe(true);
  });

  it('reads the added lines of a tracked file whose path has a space or non-ASCII characters', () => {
    repo = mkdtempSync(join(tmpdir(), 'omc-review-plan-'));
    mkdirSync(join(repo, 'src', 'my dir'), { recursive: true });
    mkdirSync(join(repo, 'src', 'café'));
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'src', 'my dir', 'plain.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, 'src', 'café', 'plain.ts'), 'export const b = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    writeFileSync(join(repo, 'src', 'my dir', 'plain.ts'), 'export const a = 1;\nexport const proxy = 2;\n');
    writeFileSync(join(repo, 'src', 'café', 'plain.ts'), 'export const b = 1;\nexport const proxy = 2;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'change');

    const plan = readReviewPlan({ cwd: repo, base: 'HEAD~1', maxUnits: 6 });

    expect(plan.units.flatMap((unit) => unit.files).sort()).toEqual(['src/café/plain.ts', 'src/my dir/plain.ts']);
    expect(plan.wrapperSignal).toBe(true);
  });

  it('reads the added lines whatever the user has set for diff prefixes and colour', () => {
    repo = mkdtempSync(join(tmpdir(), 'omc-review-plan-'));
    mkdirSync(join(repo, 'src'));
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'src', 'plain.ts'), 'const value = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    git(repo, 'config', 'diff.noprefix', 'true');
    git(repo, 'config', 'color.diff', 'always');
    writeFileSync(join(repo, 'src', 'plain.ts'), 'const value = 1;\nconst proxy = 2;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'change');

    expect(readReviewPlan({ cwd: repo, base: 'HEAD~1', maxUnits: 6 }).wrapperSignal).toBe(true);
  });

  it('counts an untracked binary and generated file as excluded and an empty and a CRLF file as lines', () => {
    repo = mkdtempSync(join(tmpdir(), 'omc-review-plan-'));
    mkdirSync(join(repo, 'src'));
    mkdirSync(join(repo, 'bin'));
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');

    writeFileSync(join(repo, 'bin', 'data.bin'), Buffer.from([0x89, 0x50, 0x00, 0x47]));
    writeFileSync(join(repo, 'src', 'gen.ts'), '// @generated by a tool\nexport const g = 1;\n');
    writeFileSync(join(repo, 'src', 'empty.ts'), '');
    writeFileSync(join(repo, 'src', 'crlf.ts'), 'one\r\ntwo\r\n');

    const plan = readReviewPlan({ cwd: repo, base: 'HEAD', maxUnits: 6 });

    expect(plan.excluded).toHaveLength(2);
    expect(plan.excluded).toEqual(
      expect.arrayContaining([
        { path: 'bin/data.bin', reason: 'binary' },
        { path: 'src/gen.ts', reason: 'generated' },
      ]),
    );
    expect(plan.units.flatMap((unit) => unit.files).sort()).toEqual(['src/crlf.ts', 'src/empty.ts']);
    expect(plan.units.reduce((sum, unit) => sum + unit.changedLines, 0)).toBe(2);
  });

  it('counts an untracked symlink as its target path and never reads the target', () => {
    const outside = mkdtempSync(join(tmpdir(), 'omc-review-plan-outside-'));
    try {
      writeFileSync(join(outside, 'target.ts'), 'const proxy = 1;\n');
      repo = mkdtempSync(join(tmpdir(), 'omc-review-plan-'));
      mkdirSync(join(repo, 'src'));
      git(repo, 'init', '-q');
      writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'base');
      symlinkSync(join(outside, 'target.ts'), join(repo, 'src', 'link.ts'));

      const plan = readReviewPlan({ cwd: repo, base: 'HEAD', maxUnits: 6 });

      expect(plan.excluded).toEqual([]);
      expect(plan.units.flatMap((unit) => unit.files)).toEqual(['src/link.ts']);
      expect(plan.units[0].changedLines).toBe(1);
      expect(plan.wrapperSignal).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('excludes an untracked nested repository and an oversized file as unreadable instead of failing', () => {
    repo = mkdtempSync(join(tmpdir(), 'omc-review-plan-'));
    mkdirSync(join(repo, 'src'));
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');

    mkdirSync(join(repo, 'nested'));
    execFileSync('git', ['init', '-q'], { cwd: join(repo, 'nested'), stdio: 'pipe' });
    // One byte over the 1 MiB limit for an untracked file that is read whole.
    writeFileSync(join(repo, 'src', 'big.ts'), Buffer.alloc(1024 * 1024 + 1, 0x61));

    const plan = readReviewPlan({ cwd: repo, base: 'HEAD', maxUnits: 6 });

    expect(plan.excluded).toEqual([
      { path: 'nested/', reason: 'unreadable' },
      { path: 'src/big.ts', reason: 'unreadable' },
    ]);
  });

  it('lists the tracked change of the whole repository from a subdirectory when diff.relative is set', () => {
    repo = mkdtempSync(join(tmpdir(), 'omc-review-plan-'));
    mkdirSync(join(repo, 'src'));
    mkdirSync(join(repo, 'docs'));
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, 'docs', 'guide.md'), 'Guide\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\nexport const b = 2;\n');
    writeFileSync(join(repo, 'docs', 'guide.md'), 'Guide\nMore\n');
    git(repo, 'config', 'diff.relative', 'true');

    const plan = readReviewPlan({ cwd: join(repo, 'src'), base: 'HEAD', maxUnits: 6 });

    expect(plan.units.flatMap((unit) => unit.files).sort()).toEqual(['docs/guide.md', 'src/a.ts']);
  });
});
