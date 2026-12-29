/**
 * `omc review plan`: prints the review plan of the working change as JSON or text, writes it with --out, and refuses an
 * unknown or unsafe option.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { reviewCommand } from '../review.js';

describe('omc review plan', () => {
  let cwd: string;
  let logged: string[];
  let errored: string[];
  const originalCwd = process.cwd();

  const git = (...args: string[]): void => {
    execFileSync('git', ['-c', 'user.name=omc-test', '-c', 'user.email=omc-test@example.invalid', ...args], {
      cwd,
      stdio: 'pipe',
    });
  };

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-review-plan-cli-'));
    process.chdir(cwd);
    git('init', '-q');
    await writeFile(join(cwd, 'a.ts'), 'export const a = 1;\n');
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    await writeFile(join(cwd, 'a.ts'), 'export const a = 1;\nexport const b = 2;\n');
    logged = [];
    errored = [];
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
      logged.push(parts.join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      errored.push(parts.join(' '));
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    process.exitCode = undefined;
    await rm(cwd, { recursive: true, force: true });
  });

  it('prints the plan as JSON with the head, the units and the wrapper signal', async () => {
    await reviewCommand(['plan', '--json'], cwd);

    const plan = JSON.parse(logged.join('\n')) as {
      head: string;
      units: Array<{ files: string[] }>;
      excluded: unknown[];
      uncovered: string[];
      wrapperSignal: boolean;
    };
    expect(plan.head).toBe(execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim());
    expect(plan.units).toEqual([expect.objectContaining({ files: ['a.ts'] })]);
    expect(plan.excluded).toEqual([]);
    expect(plan.uncovered).toEqual([]);
    expect(plan.wrapperSignal).toBe(false);
    expect(process.exitCode).toBeUndefined();
  });

  it('writes the JSON plan to the file given by --out and reports where it went', async () => {
    await reviewCommand(['plan', '--out', 'plan.json'], cwd);

    const written = JSON.parse(await readFile(join(cwd, 'plan.json'), 'utf8')) as { units: unknown[] };
    expect(written.units).toHaveLength(1);
    expect(logged.join('\n')).toContain('plan.json');
    expect(process.exitCode).toBeUndefined();
  });

  it('exits non-zero for a --max-units that is not a positive whole number', async () => {
    await reviewCommand(['plan', '--max-units', '0'], cwd);

    expect(process.exitCode).toBe(1);
    expect(errored.join('\n')).toContain('--max-units');
  });

  it('refuses a --base that starts with a dash', async () => {
    await reviewCommand(['plan', '--base', '--output=x.txt'], cwd);

    expect(process.exitCode).toBe(1);
    expect(errored.join('\n')).toContain('base');
  });

  it('prints control characters of a file name as spaces in the text plan', async () => {
    await writeFile(join(cwd, 'bad\u001b[31mname.ts'), 'export const bad = 1;\n');

    await reviewCommand(['plan'], cwd);

    const out = logged.join('\n');
    expect(out).toContain('name.ts');
    expect(out).not.toContain('\u001b');
  });

  it('exits non-zero for an unknown plan option', async () => {
    await reviewCommand(['plan', '--frobnicate'], cwd);

    expect(process.exitCode).toBe(1);
  });

  describe('unit suggestion (OMC_REVIEW_SUGGEST_UNITS)', () => {
    const savedSwitch = process.env.OMC_REVIEW_SUGGEST_UNITS;

    // One new file per entry, with the given number of lines; the change is only these files.
    const writeFiles = async (sizes: Record<string, number>): Promise<void> => {
      for (const [path, lines] of Object.entries(sizes)) {
        await mkdir(dirname(join(cwd, path)), { recursive: true });
        await writeFile(join(cwd, path), 'export const v = 1;\n'.repeat(lines));
      }
    };
    const fortyFiles = (): Record<string, number> =>
      Object.fromEntries(
        Array.from({ length: 40 }, (_, index): [string, number] => [`dir-${index % 8}/file-${index}.ts`, 1]),
      );
    const sizedFiles = (sizes: number[]): Record<string, number> =>
      Object.fromEntries(sizes.map((lines, index): [string, number] => [`part-${index}.ts`, lines]));

    beforeEach(() => {
      // Put the tracked a.ts back, so the change holds only the files that each test writes.
      git('checkout', '--', 'a.ts');
    });

    afterEach(() => {
      if (savedSwitch === undefined) delete process.env.OMC_REVIEW_SUGGEST_UNITS;
      else process.env.OMC_REVIEW_SUGGEST_UNITS = savedSwitch;
    });

    it('suggests units for 40 files in 8 directories, and each file appears in one unit', async () => {
      process.env.OMC_REVIEW_SUGGEST_UNITS = '1';
      await writeFiles(fortyFiles());

      await reviewCommand(['plan', '--json'], cwd);

      const plan = JSON.parse(logged.join('\n')) as {
        units: Array<{ files: string[] }>;
        uncovered: string[];
        suggestUnits: boolean;
        extraPasses: number;
      };
      expect(plan.suggestUnits).toBe(true);
      expect(plan.extraPasses).toBe(plan.units.length * 2);
      expect(plan.uncovered).toEqual([]);
      expect(plan.units.flatMap((unit) => unit.files).sort()).toEqual(Object.keys(fortyFiles()).sort());
    });

    it('does not suggest for 29 files and 1499 changed lines', async () => {
      process.env.OMC_REVIEW_SUGGEST_UNITS = '1';
      await writeFiles(sizedFiles([...Array(28).fill(52), 43]));

      await reviewCommand(['plan', '--json'], cwd);

      const plan = JSON.parse(logged.join('\n')) as { suggestUnits: boolean; extraPasses: number };
      expect(plan.suggestUnits).toBe(false);
      expect(plan.extraPasses).toBe(0);
    });

    it('suggests for 29 files that reach 1500 changed lines', async () => {
      process.env.OMC_REVIEW_SUGGEST_UNITS = '1';
      await writeFiles(sizedFiles([...Array(28).fill(52), 44]));

      await reviewCommand(['plan', '--json'], cwd);

      expect((JSON.parse(logged.join('\n')) as { suggestUnits: boolean }).suggestUnits).toBe(true);
    });

    it('does not count excluded files toward the file or line limits', async () => {
      process.env.OMC_REVIEW_SUGGEST_UNITS = '1';
      await writeFiles({
        ...sizedFiles(Array(27).fill(1)),
        'package-lock.json': 3000,
        'node_modules/pkg/index.js': 1,
        'vendor/lib.ts': 1,
        '.omc/state/session.json': 1,
      });

      await reviewCommand(['plan', '--json'], cwd);

      const plan = JSON.parse(logged.join('\n')) as {
        excluded: Array<{ reason: string }>;
        suggestUnits: boolean;
      };
      expect(plan.excluded.map((entry) => entry.reason).sort()).toEqual(['lockfile', 'omc-state', 'vendored', 'vendored']);
      expect(plan.suggestUnits).toBe(false);
    });

    it('adds no suggestion keys to the JSON plan while the switch is off', async () => {
      delete process.env.OMC_REVIEW_SUGGEST_UNITS;
      await writeFiles(fortyFiles());

      await reviewCommand(['plan', '--json'], cwd);

      const plan = JSON.parse(logged.join('\n')) as Record<string, unknown>;
      expect(plan).not.toHaveProperty('suggestUnits');
      expect(plan).not.toHaveProperty('extraPasses');
    });

    it('adds no suggestion line to the text plan while the switch is off', async () => {
      delete process.env.OMC_REVIEW_SUGGEST_UNITS;
      await writeFiles(fortyFiles());

      await reviewCommand(['plan'], cwd);

      expect(logged.join('\n')).not.toContain('Suggest units');
    });

    it('prints the suggestion in the text plan while the switch is on', async () => {
      process.env.OMC_REVIEW_SUGGEST_UNITS = '1';
      await writeFiles(fortyFiles());

      await reviewCommand(['plan'], cwd);

      expect(logged.join('\n')).toMatch(/Suggest units: yes, \d+ extra passes/);
    });
  });
});
