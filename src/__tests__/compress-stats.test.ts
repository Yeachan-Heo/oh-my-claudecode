/**
 * `omc compress stats` with the day, week and month groups, the CSV output and `--discover`, which lists the Bash calls of
 * the session transcripts that no rule or filter cuts. The transcripts are written to a temporary home directory.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { getOmcRoot } from '../lib/worktree-paths.js';
import { compressDiscoverCommand, compressStatsCommand } from '../cli/commands/compress.js';
// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { savingsLogPath } from '../../scripts/lib/compress-savings-log.mjs';
// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { claudeProjectDir } from '../../scripts/lib/bash-history.mjs';

const NOW = Date.parse('2026-12-18T12:00:00Z');
let project = '';
let home = '';
let savedState: string | undefined;

beforeAll(() => {
  const root = mkdtempSync(join(tmpdir(), 'omc-stats-'));
  project = join(root, 'project');
  home = join(root, 'home');
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  savedState = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = join(root, 'state');
});

afterAll(() => {
  if (savedState === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedState;
  rmSync(dirname(project), { recursive: true, force: true });
});

const row = (ts: string, before: number, after: number, rule: string | null = null) => ({
  ts, session: 's1', agent: null, tool: 'Bash', kind: 'text', rule, before, after, shadow: false,
});

const writeRows = (rows: unknown[]) => {
  const file = savingsLogPath(getOmcRoot(project));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rows.map((item) => JSON.stringify(item)).join('\n') + '\n');
};

const printed = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.map((args) => args.join(' ')).join('\n');

// Two days of savings: 2026-12-16 has two calls, 2026-12-17 has one.
const TWO_DAYS = [
  row('2026-12-16T09:00:00Z', 1000, 400),
  row('2026-12-16T15:00:00Z', 2000, 1000, 'uv-sync'),
  row('2026-12-17T09:00:00Z', 500, 500),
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

  const writeTranscript = (name: string, lines: string[]) => {
    const dir = claudeProjectDir(project, home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), lines.join('\n') + '\n');
  };

  it('lists the paired Bash calls without a rule or filter, largest first', async () => {
    writeTranscript('session-a.jsonl', [
      bashCall('t1', 'uv sync', '2026-12-17T10:00:00Z'),
      bashResult('t1', 4000, '2026-12-17T10:00:01Z'),
      bashCall('t2', 'terraform plan', '2026-12-17T10:01:00Z'),
      bashResult('t2', 9000, '2026-12-17T10:01:01Z'),
      bashCall('t3', 'echo hi', '2026-12-17T10:02:00Z'),
      bashResult('t3', 5, '2026-12-17T10:02:01Z'),
    ]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await compressDiscoverCommand({ json: true }, { cwd: project, home })).toBe(0);
      expect(JSON.parse(printed(log))).toEqual([{ command: 'terraform plan', calls: 1, bytes: 9000 }]);
    } finally {
      log.mockRestore();
    }
  });

  it('falls back to the savings log rows with rule null when a call has no result', async () => {
    const other = mkdtempSync(join(tmpdir(), 'omc-stats-unpaired-'));
    try {
      writeTranscript('session-b.jsonl', [bashCall('t9', 'make build', '2026-12-17T11:00:00Z')]);
      writeRows([row('2026-12-17T11:00:00Z', 3000, 3000), row('2026-12-17T11:01:00Z', 2000, 500, 'uv-sync')]);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        expect(await compressDiscoverCommand({ json: false }, { cwd: project, home })).toBe(0);
        expect(printed(log)).toContain('savings log');
      } finally {
        log.mockRestore();
      }
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});
