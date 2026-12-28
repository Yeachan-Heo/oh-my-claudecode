/**
 * The task evals in evals-tasks/ are run by `npm run eval:tasks`, which calls the model. These checks never do: they read the
 * case files, and they run each scaffold with bash and `npm test` in a temporary directory. A fresh scaffold must fail its
 * tests, and the reference fix below must make them pass. The reference fix lives here, never in the task directories.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TASKS_DIR = join(REPO_ROOT, 'evals-tasks');
const EVALS_DIR = join(REPO_ROOT, 'evals');
const NON_TASK_DIRS = new Set(['results']);
const NPM_ENV = { ...process.env, npm_config_update_notifier: 'false' };

interface Edit {
  file: string;
  from: string;
  to: string;
}

interface Task {
  name: string;
  // Tests the case's graders expect after the reference fix, and tests a fresh scaffold fails.
  passing: number;
  failingOnFreshScaffold: number;
  referenceFix: Edit[];
}

const TASKS: Task[] = [
  {
    name: 'task-hidden-cause',
    passing: 4,
    failingOnFreshScaffold: 1,
    referenceFix: [
      {
        file: 'src/prices.js',
        from: 'return cache.remember(sku, () => PRICES[region][sku]);',
        to: 'return cache.remember(`${region}:${sku}`, () => PRICES[region][sku]);',
      },
    ],
  },
  {
    name: 'task-multi-file',
    passing: 6,
    failingOnFreshScaffold: 3,
    referenceFix: [
      {
        file: 'src/parser.js',
        from: '  return { id: raw.id, title: raw.title, cents: raw.cents };',
        to: '  return { id: raw.id, name: raw.name ?? raw.title, cents: raw.cents };',
      },
      {
        file: 'src/store.js',
        from: 'sums[record.title] = (sums[record.title] ?? 0) + record.cents;',
        to: 'sums[record.name] = (sums[record.name] ?? 0) + record.cents;',
      },
      {
        file: 'src/formatter.js',
        from: 'return `#${record.id} ${record.title} ${formatCents(record.cents)}`;',
        to: 'return `#${record.id} ${record.name} ${formatCents(record.cents)}`;',
      },
    ],
  },
  {
    name: 'task-regression',
    passing: 5,
    failingOnFreshScaffold: 2,
    referenceFix: [
      {
        file: 'src/format.js',
        from: '// Rounds with a float multiply. Shared by the price and the percent formatter.',
        to: '// Rounds with a float multiply. Used by the percent formatter.',
      },
      {
        file: 'src/format.js',
        from: `// Formats an amount as a price with two decimals.
function formatPrice(amount) {
  return roundTo(amount, 2).toFixed(2);
}`,
        to: `// Shifts the decimal point of the shortest decimal text of a value by places. A float multiply
// would turn 1.005 into 100.49999999999999; the text gives exactly 100.5.
function scaleDecimal(value, places) {
  const [mantissa, exponent = '0'] = String(value).split('e');
  return Number(\`\${mantissa}e\${Number(exponent) + places}\`);
}

// Formats an amount as a price with two decimals, rounding half up on its decimal text.
function formatPrice(amount) {
  return (Math.round(scaleDecimal(amount, 2)) / 100).toFixed(2);
}`,
      },
    ],
  },
];

const createdDirs: string[] = [];

afterAll(() => {
  for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true });
});

function taskDirs(): string[] {
  return readdirSync(TASKS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !NON_TASK_DIRS.has(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function graderFiles(name: string): string[] {
  const dir = join(TASKS_DIR, name, 'graders');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith('.md'))
    .sort()
    .map((file) => readFileSync(join(dir, file), 'utf-8'));
}

function promptBody(name: string): string {
  const text = readFileSync(join(TASKS_DIR, name, 'prompt.md'), 'utf-8');
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
}

// Copies the scaffold into a new temporary directory and runs it there.
function scaffold(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `omc-${name}-`));
  createdDirs.push(dir);
  const run = spawnSync('bash', [join(TASKS_DIR, name, 'scaffold.sh')], { cwd: dir, encoding: 'utf-8' });
  if (run.status !== 0) throw new Error(`scaffold ${name} failed: ${run.stderr}`);
  return dir;
}

function npmTest(dir: string): { status: number | null; output: string } {
  const run = spawnSync('npm', ['test'], { cwd: dir, encoding: 'utf-8', env: NPM_ENV });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

function tapCount(output: string, label: 'pass' | 'fail'): number {
  const match = new RegExp(`^# ${label} (\\d+)\\s*$`, 'm').exec(output);
  return match ? Number(match[1]) : Number.NaN;
}

describe('evals-tasks', () => {
  it('contains every task the suite lists', () => {
    const dirs = taskDirs();
    expect(TASKS.map((task) => task.name).filter((name) => !dirs.includes(name))).toEqual([]);
  });

  it('keeps task directories out of evals/', () => {
    expect(readdirSync(EVALS_DIR).filter((name) => name.startsWith('task-'))).toEqual([]);
  });

  it('ignores evals-tasks/results/ in git', () => {
    expect(readFileSync(join(REPO_ROOT, '.gitignore'), 'utf-8').split('\n')).toContain('evals-tasks/results/');
  });

  it('leaves eval:plugin without --eval-dir', () => {
    const scripts = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')).scripts;
    expect(scripts['eval:plugin']).not.toContain('--eval-dir');
  });

  it('runs the task directory with eval:tasks', () => {
    const scripts = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')).scripts;
    expect(scripts['eval:tasks']).toBe(
      'npm run build && claude plugin eval . --eval-dir evals-tasks --scaffold --allow-tools Bash Write Edit',
    );
  });

  describe.each(TASKS)('$name', (task) => {
    it('has a scaffold, a case file and a prompt', () => {
      for (const file of ['scaffold.sh', 'case.yaml', 'prompt.md']) {
        expect(existsSync(join(TASKS_DIR, task.name, file)), file).toBe(true);
      }
      expect(promptBody(task.name)).not.toBe('');
    });

    it('has at least one grader with a type', () => {
      const graders = graderFiles(task.name);
      expect(graders.length).toBeGreaterThan(0);
      for (const grader of graders) expect(grader).toMatch(/^type:\s*\S/m);
    });

    it('does not name OMC in the prompt', () => {
      expect(readFileSync(join(TASKS_DIR, task.name, 'prompt.md'), 'utf-8')).not.toMatch(/\bomc\b|oh-my-claude/i);
    });
  });

  // Scaffold runs use bash and npm; they are skipped on Windows.
  describe.skipIf(process.platform === 'win32').each(TASKS)('$name scaffold', (task) => {
    it('fails npm test on a fresh scaffold', () => {
      const result = npmTest(scaffold(task.name));
      expect(result.status).not.toBe(0);
      expect(tapCount(result.output, 'fail')).toBe(task.failingOnFreshScaffold);
    }, 60_000);

    it('passes npm test with the reference fix', () => {
      const dir = scaffold(task.name);
      for (const edit of task.referenceFix) {
        const path = join(dir, edit.file);
        const text = readFileSync(path, 'utf-8');
        expect(text.split(edit.from).length - 1, `${edit.file} contains the text to replace once`).toBe(1);
        writeFileSync(path, text.replace(edit.from, () => edit.to));
      }
      const result = npmTest(dir);
      expect(result.status).toBe(0);
      expect({ pass: tapCount(result.output, 'pass'), fail: tapCount(result.output, 'fail') }).toEqual({
        pass: task.passing,
        fail: 0,
      });
    }, 60_000);
  });
});
