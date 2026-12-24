/**
 * `omc review plan`: prints the review plan of the working change as JSON or text, writes it with --out, and refuses an
 * unknown or unsafe option.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
});
