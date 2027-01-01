import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import {
  appendRecallFailed,
  appendShadow,
  readShadowTail,
  recallFailedLogPath,
  shadowPath,
  type ShadowRow,
} from '../../../hooks/memory-recall/log.js';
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
  let home: string;
  let previousMode: string | undefined;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let logs: string[];

  beforeEach(() => {
    previousMode = process.env.OMC_MEMORY_RECALL;
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'recall-log-')));
    project = join(tempDir, 'project');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'project' }));
    // The home directory of the test on every platform: os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
    home = join(tempDir, 'home');
    mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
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
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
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

  describe('under OMC_MEMORY=1, each folder without git keeps its own recall log', () => {
    let previousMemory: string | undefined;

    function folder(name: string): string {
      const dir = join(tempDir, name);
      mkdirSync(dir);
      return dir;
    }

    beforeEach(() => {
      previousMemory = process.env.OMC_MEMORY;
      process.env.OMC_MEMORY = '1';
      process.env.OMC_MEMORY_RECALL = 'shadow';
    });

    afterEach(() => {
      if (previousMemory === undefined) delete process.env.OMC_MEMORY;
      else process.env.OMC_MEMORY = previousMemory;
    });

    it('writes the shadow rows of a folder to its own .omc, which another folder does not read', () => {
      const a = folder('a');
      const b = folder('b');
      appendShadow(a, FIRST);

      expect(shadowPath(a)).toBe(join(a, '.omc', 'state', 'memory-recall', 'shadow.jsonl'));
      expect(readShadowTail(a, 10)).toEqual([FIRST]);
      expect(readShadowTail(b, 10)).toEqual([]);
      expect(existsSync(shadowPath(b))).toBe(false);

      expect(memoryRecallLogCommand(b, {})).toBe(0);
      expect(logs).toEqual([`No shadow rows in ${shadowPath(b)}.`]);
    });

    it('writes the recall-failed rows of a folder to its own .omc only', () => {
      const a = folder('a');
      const b = folder('b');
      appendRecallFailed(a, { ts: FIRST.ts, session_id: 'sess-1', event: 'recall_failed', reason: 'timeout' });

      expect(recallFailedLogPath(a)).toBe(join(a, '.omc', 'state', 'memory-recall', 'recall-failed.jsonl'));
      expect(existsSync(recallFailedLogPath(a))).toBe(true);
      expect(existsSync(recallFailedLogPath(b))).toBe(false);
    });

    it('refuses the home directory with its reason, before it creates anything', () => {
      expect(() => appendShadow(home, FIRST)).toThrow(/^Memory location refused: /);
      expect(() =>
        appendRecallFailed(home, { ts: FIRST.ts, session_id: 'sess-1', event: 'recall_failed', reason: 'timeout' }),
      ).toThrow(/^Memory location refused: /);
      expect(readdirSync(home)).toEqual([]);
    });
  });
});
