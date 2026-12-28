import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { appendShadow, shadowPath, type ShadowRow } from '../../../hooks/memory-recall/log.js';
import { memoryRecallLogCommand } from '../memory-recall.js';

const FIRST: ShadowRow = {
  ts: '2026-12-21T10:00:00.000Z',
  session_id: 'sess-1',
  gate: 'pass',
  candidates: ['note:1'],
  verdicts: [],
  bytes: 120,
};
const SECOND: ShadowRow = {
  ts: '2026-12-21T10:05:00.000Z',
  session_id: 'sess-1',
  gate: 'skip',
  candidates: [],
  verdicts: [],
  bytes: 0,
};

describe('omc memory recall-log', () => {
  let tempDir: string;
  let project: string;
  let previousMode: string | undefined;
  let previousHome: string | undefined;
  let logs: string[];

  beforeEach(() => {
    previousMode = process.env.OMC_MEMORY_RECALL;
    previousHome = process.env.HOME;
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'recall-log-')));
    project = join(tempDir, 'project');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'project' }));
    process.env.HOME = join(tempDir, 'home');
    mkdirSync(process.env.HOME, { recursive: true });
    clearWorktreeCache();
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((message?: unknown) => {
      logs.push(String(message));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (previousMode === undefined) delete process.env.OMC_MEMORY_RECALL;
    else process.env.OMC_MEMORY_RECALL = previousMode;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    clearWorktreeCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('prints only the last --tail rows of the shadow log, oldest first', () => {
    process.env.OMC_MEMORY_RECALL = 'shadow';
    appendShadow(project, FIRST);
    appendShadow(project, SECOND);

    expect(memoryRecallLogCommand(project, { tail: '1' })).toBe(0);
    expect(logs).toEqual([JSON.stringify(SECOND)]);
  });

  it('prints up to 20 rows when --tail is not a positive whole number', () => {
    process.env.OMC_MEMORY_RECALL = 'shadow';
    appendShadow(project, FIRST);
    appendShadow(project, SECOND);

    expect(memoryRecallLogCommand(project, { tail: '0' })).toBe(0);
    expect(logs).toEqual([JSON.stringify(FIRST), JSON.stringify(SECOND)]);
  });

  it('names the log file when it has no rows', () => {
    process.env.OMC_MEMORY_RECALL = 'shadow';

    expect(memoryRecallLogCommand(project, {})).toBe(0);
    expect(logs).toEqual([`No shadow rows in ${shadowPath(project)}.`]);
  });

  it('says that recall is off before the rows when OMC_MEMORY_RECALL is unset', () => {
    delete process.env.OMC_MEMORY_RECALL;
    appendShadow(project, FIRST);

    expect(memoryRecallLogCommand(project, {})).toBe(0);
    expect(logs).toEqual([
      'OMC_MEMORY_RECALL is off; shadow rows are written only with OMC_MEMORY_RECALL=shadow.',
      JSON.stringify(FIRST),
    ]);
  });
});
