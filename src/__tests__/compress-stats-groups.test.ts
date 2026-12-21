/**
 * `omc compress stats` with the day, week and month groups, the CSV output and `--discover`, which lists the Bash calls of
 * the session transcripts that no rule or filter cuts. The transcripts are written to temporary home directories.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

import { getOmcRoot } from '../lib/worktree-paths.js';
import { compressDiscoverCommand, compressStatsCommand } from '../cli/commands/compress.js';
import { savingsLogPath } from '../../scripts/lib/compress-savings-log.mjs';
import { claudeProjectDir, listBashCalls } from '../../scripts/lib/bash-history.mjs';

const NOW = Date.parse('2026-12-18T12:00:00Z');
let project = '';
let root = '';
let savedState: string | undefined;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-stats-'));
  project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  savedState = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = join(root, 'state');
});

afterAll(() => {
  if (savedState === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedState;
  rmSync(root, { recursive: true, force: true });
});

const row = (ts: string, before: number, after: number, rule: string | null = null) => ({
  ts, session: 's1', agent: null, tool: 'Bash', kind: 'text', rule, before, after, shadow: false,
});

const writeRows = (rows: unknown[]) => {
  const file = savingsLogPath(getOmcRoot(project));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rows.map((item) => JSON.stringify(item)).join('\n') + '\n');
};

const printed = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((args) => args.join(' ')).join('\n');

// The day, week and month groups are local (compress.ts), so the rows are made in local time: the same local day in any zone.
const local = (day: number, hour: number) => new Date(2026, 11, day, hour).toISOString();

// Two days of savings: 2026-12-16 has two calls, 2026-12-17 has one.
const TWO_DAYS = [
  row(local(16, 9), 1000, 400),
  row(local(16, 15), 2000, 1000, 'uv-sync'),
  row(local(17, 9), 500, 500),
];

describe('omc compress stats --by day|week|month --csv', () => {
  it('groups by day and prints the CSV header and one row per day', () => {
    writeRows(TWO_DAYS);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(compressStatsCommand({ by: 'day', csv: true, since: '7d' }, project, NOW)).toBe(0);
      expect(printed(log).split('\n')).toEqual([
        'day,before,after,saved,pct',
        '2026-12-16,3000,1400,1600,53.3',
        '2026-12-17,500,500,0,0',
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('groups by month and by week (the Monday that starts the week)', () => {
    writeRows(TWO_DAYS);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      compressStatsCommand({ by: 'month', csv: true, since: '30d' }, project, NOW);
      expect(printed(log).split('\n')[1]).toBe('2026-12,3500,1900,1600,45.7');
      log.mockClear();
      compressStatsCommand({ by: 'week', csv: true, since: '30d' }, project, NOW);
      expect(printed(log).split('\n')[0]).toBe('week,before,after,saved,pct');
      expect(printed(log).split('\n')[1]).toBe('2026-12-14,3500,1900,1600,45.7');
    } finally {
      log.mockRestore();
    }
  });

  it('refuses an unknown group field with exit code 1', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(compressStatsCommand({ by: 'hour', since: '7d' }, project, NOW)).toBe(1);
    } finally {
      error.mockRestore();
    }
  });
});

describe('omc compress stats --discover', () => {
  const transcriptLine = (record: unknown) => JSON.stringify(record);
  const bashCall = (id: string, command: string, timestamp: string) => transcriptLine({
    type: 'assistant', timestamp, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
  });
  const bashResult = (id: string, bytes: number, timestamp: string) => transcriptLine({
    type: 'user', timestamp, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(bytes) }] },
  });

  // Each test gets its own home directory, so no test reads the transcripts of another.
  let homes = 0;
  const freshHome = () => {
    homes += 1;
    const home = join(root, `home-${homes}`);
    mkdirSync(home, { recursive: true });
    return home;
  };
  const writeTranscript = (home: string, name: string, lines: string[]) => {
    const dir = claudeProjectDir(project, home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), lines.join('\n') + '\n');
  };
  // The savings window is relative to the real clock, so the savings rows of the fallback are recent.
  const recent = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

  it('lists the paired Bash calls without a rule or filter, largest first', async () => {
    const home = freshHome();
    writeTranscript(home, 'session-a.jsonl', [
      bashCall('t1', 'uv sync', '2026-12-17T10:00:00Z'),
      bashResult('t1', 4000, '2026-12-17T10:00:01Z'),
      bashCall('t2', 'zz-unfiltered-tool run', '2026-12-17T10:01:00Z'),
      bashResult('t2', 9000, '2026-12-17T10:01:01Z'),
      bashCall('t3', 'zz-other-tool task', '2026-12-17T10:01:30Z'),
      bashResult('t3', 2000, '2026-12-17T10:01:31Z'),
      bashCall('t4', 'echo hi', '2026-12-17T10:02:00Z'),
      bashResult('t4', 5, '2026-12-17T10:02:01Z'),
    ]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await compressDiscoverCommand({ json: true }, { cwd: project, home })).toBe(0);
      expect(JSON.parse(printed(log))).toEqual([
        { command: 'zz-unfiltered-tool run', calls: 1, bytes: 9000 },
        { command: 'zz-other-tool task', calls: 1, bytes: 2000 },
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('counts the bytes of a large result without keeping its text', async () => {
    const home = freshHome();
    writeTranscript(home, 'session-big.jsonl', [
      bashCall('big', 'zz-big-tool run', '2026-12-17T12:00:00Z'),
      bashResult('big', 300_000, '2026-12-17T12:00:01Z'),
    ]);
    const file = join(claudeProjectDir(project, home), 'session-big.jsonl');
    expect(await listBashCalls([file])).toEqual([
      { ts: '2026-12-17T12:00:00Z', session: 'session-big', command: 'zz-big-tool run', resultBytes: 300_000 },
    ]);
  });

  it('drops the calls without a result from the list and counts them on stderr', async () => {
    const home = freshHome();
    writeTranscript(home, 'session-c.jsonl', [
      bashCall('t5', 'zz-unfiltered-tool run', '2026-12-17T13:00:00Z'),
      bashResult('t5', 4000, '2026-12-17T13:00:01Z'),
      bashCall('t6', 'make build', '2026-12-17T13:01:00Z'),
    ]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await compressDiscoverCommand({ json: true }, { cwd: project, home })).toBe(0);
      expect(JSON.parse(printed(log))).toEqual([{ command: 'zz-unfiltered-tool run', calls: 1, bytes: 4000 }]);
      expect(printed(error)).toContain('1 Bash call without a result in its transcript left out');
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('falls back to the savings log rows with rule null when no call has a result', async () => {
    const home = freshHome();
    writeTranscript(home, 'session-b.jsonl', [bashCall('t9', 'make build', '2026-12-17T11:00:00Z')]);
    writeRows([row(recent(), 3000, 3000), row(recent(), 2000, 500, 'uv-sync')]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await compressDiscoverCommand({ json: true }, { cwd: project, home })).toBe(0);
      expect(JSON.parse(printed(log))).toEqual([{ command: null, calls: 1, bytes: 3000 }]);
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    [{ json: true, since: '7d' }],
    [{ json: true, by: 'day' }],
    [{ csv: true }],
  ])('refuses %j with exit code 1, since it takes only --json', async (options) => {
    const home = freshHome();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await compressDiscoverCommand(options, { cwd: project, home })).toBe(1);
      expect(log).not.toHaveBeenCalled();
      expect(printed(error)).toContain('--discover takes only --json');
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });
});

describe('the bash-history probe', () => {
  const MODULE = fileURLToPath(new URL('../../scripts/lib/bash-history.mjs', import.meta.url));

  it('prints the calls of a transcript when the module is started directly', () => {
    const file = join(root, 'probe.jsonl');
    writeFileSync(file, '');
    const output = execFileSync(process.execPath, [MODULE, '--list', file], { encoding: 'utf8', timeout: 20_000 });
    expect(JSON.parse(output)).toEqual({ paired: true, calls: [] });
  });

  // The options of scripts/build-cli.mjs: one CommonJS file, import.meta.url replaced by the file URL of that file.
  it('builds into a CommonJS bundle and does not run when that bundle starts', async () => {
    const bundle = join(realpathSync(root), 'cli.cjs');
    await esbuild.build({
      stdin: {
        contents: `import { claudeProjectDir } from ${JSON.stringify(MODULE)};\nconsole.log(claudeProjectDir('/a/b', '/h'));\n`,
        resolveDir: dirname(MODULE),
      },
      bundle: true,
      platform: 'node',
      target: 'node18',
      format: 'cjs',
      outfile: bundle,
      banner: { js: 'const importMetaUrl = require("url").pathToFileURL(__filename);' },
      define: { 'import.meta.url': 'importMetaUrl' },
      logLevel: 'silent',
    });
    const output = execFileSync(process.execPath, [bundle, '--version'], { encoding: 'utf8', timeout: 20_000 });
    expect(output.trim()).toBe(join('/h', '.claude', 'projects', '-a-b'));
  });
});
