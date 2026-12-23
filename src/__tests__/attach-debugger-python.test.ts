import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FRAGMENT = join(REPO_ROOT, 'skills', 'attach-debugger', 'references', 'python-pdb-debugpy.md');
const RECIPE = 'python3 -m pdb -c "b fix.py:3" -c c -c "p x" -c q fix.py';

const hasPython3 = spawnSync('python3', ['--version'], { encoding: 'utf8' }).status === 0;

describe('attach-debugger python-pdb-debugpy fragment', () => {
  it('documents the debugger client and the pdb recipe', () => {
    const text = readFileSync(FRAGMENT, 'utf8');
    expect(text).toContain(RECIPE);
    expect(text).toContain('debug');
    expect(text).toContain('attach');
  });

  it.skipIf(!hasPython3)('the literal pdb recipe prints the local value at the breakpoint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-pdb-recipe-'));
    try {
      // The value 42 is not in the source, so the pdb start line "-> x = 6 * 7" cannot satisfy the check.
      writeFileSync(join(dir, 'fix.py'), 'x = 6 * 7\ny = x + 1\nprint(y)\n');
      // Same argv as RECIPE in the fragment, without a shell.
      const run = spawnSync(
        'python3',
        ['-m', 'pdb', '-c', 'b fix.py:3', '-c', 'c', '-c', 'p x', '-c', 'q', 'fix.py'],
        { cwd: dir, encoding: 'utf8', timeout: 30_000 },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toMatch(/^42$/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
