import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GhRunner } from '../../factory/map-ingest.js';
import { renderGateCheck, runGateCheck } from '../commands/gate.js';

const START = 1_700_000_000_000;

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
});

/** A task list file holding the given items, and an empty runs root for the check. */
function listWith(items: unknown[]): { runsRoot: string; tasksFile: string } {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'omc-gate-gh-errors-'));
  roots.push(root);
  const runsRoot = join(root, 'runs');
  mkdirSync(runsRoot);
  const tasksFile = join(root, 'list.json');
  writeFileSync(tasksFile, JSON.stringify({ items }));
  return { runsRoot, tasksFile };
}

const failing: GhRunner = () => ({ status: 1, stdout: '', stderr: 'boom' });
const unavailable: GhRunner = () => ({ status: null, stdout: '', stderr: '' });

describe('omc gate check --tasks reports gh diagnoses of task gates', () => {
  it('names the failed gh call of a pull request gate and counts the task as open', () => {
    const { runsRoot, tasksFile } = listWith([
      { content: 'Merge the pull request', status: 'pending', gate: { type: 'gh_pr', number: 7 } },
    ]);

    const result = runGateCheck({ runsRoot, now: START, ghRunner: failing, tasksFile });

    expect(result.tasks).toEqual({
      file: tasksFile,
      satisfied: 0,
      open: 1,
      diagnoses: [{ task: 'Merge the pull request', diagnosis: 'gh call failed' }],
    });
    const text = renderGateCheck(result);
    expect(text).toContain('check failed: task Merge the pull request: gh call failed');
    expect(text).not.toContain('open, check failed: task');
  });

  it('names gh unavailable for a run gate when gh is not on PATH', () => {
    const { runsRoot, tasksFile } = listWith([
      { content: 'Wait for the run', status: 'pending', gate: { type: 'gh_run', id: '42' } },
    ]);

    const result = runGateCheck({ runsRoot, now: START, ghRunner: unavailable, tasksFile });

    expect(result.tasks?.diagnoses).toEqual([{ task: 'Wait for the run', diagnosis: 'gh unavailable' }]);
    expect(renderGateCheck(result)).toContain('check failed: task Wait for the run: gh unavailable');
  });

  it('adds no diagnosis when gh answers', () => {
    const { runsRoot, tasksFile } = listWith([
      { content: 'Merge the pull request', status: 'pending', gate: { type: 'gh_pr', number: 7 } },
    ]);
    const open: GhRunner = () => ({ status: 0, stdout: JSON.stringify({ state: 'OPEN', mergedAt: null }), stderr: '' });

    const result = runGateCheck({ runsRoot, now: START, ghRunner: open, tasksFile });

    expect(result.tasks).toEqual({ file: tasksFile, satisfied: 0, open: 1 });
    expect(renderGateCheck(result)).not.toContain('check failed');
  });
});
