/**
 * The exit code of a refused `omc refine` step: a rubric change without a correction is 4 for every step that checks the rubric
 * (judge and record), any other refusal is 1.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initRun } from '../../../refine/ledger.js';

const state = vi.hoisted(() => ({ omcRoot: '' }));

vi.mock('../../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/worktree-paths.js')>('../../../lib/worktree-paths.js');
  return { ...actual, getOmcRoot: () => state.omcRoot };
});

import { refineCommand } from '../refine.js';

let root: string;
let runId: string;
let candidate: string;
const savedExitCode = process.exitCode;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'refine-exit-'));
  state.omcRoot = join(root, '.omc');
  candidate = join(root, 'plan.md');
  writeFileSync(candidate, '# Plan\n');
  const run = initRun({ runsRoot: join(state.omcRoot, 'refine'), target: candidate, profile: 'plan', now: new Date('2026-12-18T10:00:00.000Z') });
  runId = basename(run.dir);
  // The first criterion no longer matches rubric.lock.
  const rubricFile = join(run.dir, 'rubric.json');
  const rubric = JSON.parse(readFileSync(rubricFile, 'utf8')) as { criteria: Array<{ name: string }> };
  rubric.criteria[0].name = 'A criterion renamed after the baseline';
  writeFileSync(rubricFile, JSON.stringify(rubric));
  process.exitCode = undefined;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.exitCode = savedExitCode;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

async function run(words: string[]): Promise<void> {
  const program = new Command();
  refineCommand(program);
  await program.parseAsync(['refine', ...words], { from: 'user' });
}

describe('omc refine exit codes when the rubric changed', () => {
  it('exits 4 for judge, as the header and the skill say', async () => {
    await run(['judge', runId, 'p0', '--candidate', candidate]);
    expect(process.exitCode).toBe(4);
  });

  it('exits 4 for record, the same as judge', async () => {
    const assessment = join(root, 'a.json');
    writeFileSync(assessment, JSON.stringify({ pairId: 'p0', sha256: 'abc', judges: [] }));
    await run(['record', runId, assessment, '--round', '0', '--candidate', candidate, '--guards', 'pass']);
    expect(process.exitCode).toBe(4);
  });

  it('exits 1 for a round below 0 in record, which the rubric check does not reach', async () => {
    const assessment = join(root, 'a.json');
    writeFileSync(assessment, JSON.stringify({ pairId: 'p0', sha256: 'abc', judges: [] }));
    await run(['record', runId, assessment, '--round=-1', '--candidate', candidate, '--guards', 'pass']);
    expect(process.exitCode).toBe(1);
  });

  it('exits 1 for another refusal of judge, such as an unknown run', async () => {
    await run(['judge', 'no-such-run', 'p0', '--candidate', candidate]);
    expect(process.exitCode).toBe(1);
  });
});
