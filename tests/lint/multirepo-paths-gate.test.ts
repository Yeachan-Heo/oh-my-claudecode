/**
 * Regression coverage for scripts/ci/check-multirepo-paths.mjs, the script the
 * "Multi-repo Path Gate (AST-grep)" CI job runs.
 *
 * The gate is otherwise only exercised by CI, so a raw `<home>/.omc` join in a
 * new source file (src/features/sandbox/local-worktree.ts did exactly that)
 * only surfaces after a push. These tests pin both directions:
 *   - the repository tree is gate-clean;
 *   - the gate still reports violations when pointed at a fixture tree, so a
 *     passing repo run cannot be confused with a vacuous gate.
 */

import { describe, expect, it } from 'vitest';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));
const GATE = join(REPO_ROOT, 'scripts', 'ci', 'check-multirepo-paths.mjs');
const FIXTURE_ROOT = join('tests', 'fixtures', 'multirepo');

function runGate(args: string[]) {
  return spawnSync(process.execPath, [GATE, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
}

describe('multi-repo path gate', () => {
  it('passes on the repository tree', () => {
    const result = runGate([]);
    const output = `${result.stdout}${result.stderr}`;
    expect(output).toContain('multirepo-paths gate: OK');
    expect(result.status).toBe(0);
  }, 120_000);

  it('reports raw .omc constructions when pointed at the drift fixture', () => {
    const result = runGate(['--root', FIXTURE_ROOT]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('3 raw .omc construction(s) found');
    for (const line of ['drift-fixture.mjs:19', 'drift-fixture.mjs:24', 'drift-fixture.mjs:29']) {
      expect(result.stderr).toContain(line);
    }
  }, 120_000);
});