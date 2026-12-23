/**
 * `omc compress stats` reads the savings log of the tool-result compression (scripts/lib/compress-savings-log.mjs) as totals and
 * groups. `omc compress simulate` runs the cut on a file and writes nothing. The PostToolUse hook writes the log; the tests write
 * it directly, except the retention test, which goes through the writer.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import process from 'node:process';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { appendSavingsRows, savingsLogPath } from '../../scripts/lib/compress-savings-log.mjs';
import { compressSimulateCommand, compressStatsCommand } from '../cli/commands/compress.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 18, 10, 0, 0);

let stateDir = '';
let project = '';
let savedStateDir: string | undefined;

beforeAll(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'omc-compress-stats-state-'));
  project = mkdtempSync(join(tmpdir(), 'omc-compress-stats-project-'));
  savedStateDir = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = stateDir;
});

afterAll(() => {
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
});

const logPath = () => savingsLogPath(getOmcRoot(project));

// A savings row as the hook writes it; `fields` overrides any of them.
const row = (fields: Record<string, unknown>) => ({
  ts: new Date(NOW).toISOString(),
  session: 's1',
  agent: 'a1',
  tool: 'Bash',
  kind: 'log',
  rule: null,
  before: 0,
  after: 0,
  shadow: false,
  ...fields,
});

const rowAgedDays = (days: number, fields: Record<string, unknown>) =>
  row({ ts: new Date(NOW - days * DAY_MS).toISOString(), ...fields });

function writeLog(rows: object[]): void {
  mkdirSync(dirname(logPath()), { recursive: true });
  writeFileSync(logPath(), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

function readLog(): string[] {
  return readFileSync(logPath(), 'utf8').split('\n').filter((line) => line !== '');
}

// Runs a command with console output captured; returns its exit code and the printed text.
function capture(run: () => number): { code: number; out: string; err: string } {
  const out: string[] = [];
  const err: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.join(' ')); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { err.push(args.join(' ')); });
  try {
    const code = run();
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe('omc compress stats', () => {
  beforeEach(() => {
    rmSync(logPath(), { force: true });
  });

  it('totals the fresh rows and leaves out a row from 40 days ago', () => {
    writeLog([
      row({ tool: 'Bash', before: 60000, after: 6000 }),
      row({ tool: 'Grep', agent: 'a1', before: 20000, after: 18000 }),
      row({ tool: 'Bash', agent: 'a2', before: 5000, after: 5000 }),
      rowAgedDays(40, { tool: 'Bash', before: 40000, after: 1000 }),
    ]);

    const result = capture(() => compressStatsCommand({ json: true }, project, NOW));

    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ rows: 3, before: 85000, after: 29000, saved: 56000, pct: 65.9 });
  });

  it('counts shadow rows apart and leaves them out of the saved totals', () => {
    writeLog([
      row({ before: 60000, after: 6000 }),
      row({ before: 40000, after: 1000, shadow: true }),
    ]);

    const result = capture(() => compressStatsCommand({ json: true }, project, NOW));

    expect(JSON.parse(result.out)).toMatchObject({
      rows: 1,
      before: 60000,
      after: 6000,
      saved: 54000,
      shadow: 1,
      shadowBefore: 40000,
      shadowAfter: 1000,
      shadowSaved: 39000,
      shadowPct: 97.5,
    });
    const text = capture(() => compressStatsCommand({}, project, NOW));
    expect(text.out).toContain('shadow calls (not replaced, left out of the totals): 1, which would save 39000 B (97.5%)');
  });

  it('drops rows older than the retention when the log is next written', () => {
    writeLog([rowAgedDays(40, { before: 40000, after: 1000 }), row({ before: 6000, after: 1000 })]);

    appendSavingsRows(logPath(), [row({ before: 100, after: 50 })], NOW);

    const rows = readLog().map((line) => JSON.parse(line));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => Date.parse(r.ts) >= NOW - 30 * DAY_MS)).toBe(true);
  });

  it('groups the totals by the agent field with --by agent', () => {
    writeLog([
      row({ tool: 'Bash', agent: 'a1', before: 60000, after: 6000 }),
      row({ tool: 'Grep', agent: 'a1', before: 20000, after: 18000 }),
      row({ tool: 'Bash', agent: 'a2', before: 5000, after: 5000 }),
    ]);

    const result = capture(() => compressStatsCommand({ json: true, by: 'agent' }, project, NOW));

    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).groups).toEqual([
      { key: 'a1', rows: 2, before: 80000, after: 24000, saved: 56000, pct: 70, shadow: 0, shadowBefore: 0, shadowAfter: 0, shadowSaved: 0, shadowPct: 0 },
      { key: 'a2', rows: 1, before: 5000, after: 5000, saved: 0, pct: 0, shadow: 0, shadowBefore: 0, shadowAfter: 0, shadowSaved: 0, shadowPct: 0 },
    ]);
  });

  it('keeps only the rows of today with --since today, and of 7 days with the default window', () => {
    writeLog([row({ before: 1000, after: 100 }), rowAgedDays(2, { before: 9000, after: 900 })]);

    const today = capture(() => compressStatsCommand({ json: true, since: 'today' }, project, NOW));
    const week = capture(() => compressStatsCommand({ json: true }, project, NOW));

    expect(JSON.parse(today.out)).toMatchObject({ since: 'today', rows: 1, before: 1000 });
    expect(JSON.parse(week.out)).toMatchObject({ since: '7d', rows: 2, before: 10000 });
  });

  it('rejects a window beyond the retention and an unknown group field', () => {
    const window = capture(() => compressStatsCommand({ since: '40d' }, project, NOW));
    const group = capture(() => compressStatsCommand({ by: 'file' }, project, NOW));

    expect(window.code).toBe(1);
    expect(window.err).toContain('--since');
    expect(group.code).toBe(1);
    expect(group.err).toContain('--by');
  });

  it('takes the window edges 1d and 30d and rejects 0d, 31d, a bare number and an empty value', () => {
    for (const since of ['1d', '30d']) {
      expect(capture(() => compressStatsCommand({ since }, project, NOW)).code).toBe(0);
    }
    for (const since of ['0d', '31d', '7', 'd', '']) {
      const result = capture(() => compressStatsCommand({ since }, project, NOW));
      expect(result.code).toBe(1);
      expect(result.err).toContain('--since');
    }
  });

  it('skips a broken line and a row without numeric sizes, and counts the good rows only', () => {
    mkdirSync(dirname(logPath()), { recursive: true });
    writeFileSync(
      logPath(),
      [
        JSON.stringify(row({ before: 6000, after: 1000 })),
        '{"ts": "2026-12-18T09:00:00Z", "before": ',
        JSON.stringify(row({ before: 'many', after: 1 })),
        JSON.stringify(row({ before: 2000, after: 500 })),
        '',
      ].join('\n'),
    );

    const result = capture(() => compressStatsCommand({ json: true }, project, NOW));

    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ rows: 2, before: 8000, after: 1500, saved: 6500 });
  });

  it('reads a missing log as no calls and a zero percentage', () => {
    const empty = mkdtempSync(join(tmpdir(), 'omc-compress-stats-empty-'));
    try {
      const result = capture(() => compressStatsCommand({ json: true }, empty, NOW));

      expect(result.code).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({ rows: 0, before: 0, after: 0, saved: 0, pct: 0 });
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('prints the percentage as a byte ratio and says the tokens are approximate', () => {
    writeLog([row({ before: 85000, after: 29000 })]);

    const result = capture(() => compressStatsCommand({}, project, NOW));

    expect(result.code).toBe(0);
    expect(result.out).toMatch(/65\.9%/);
    expect(result.out).toMatch(/bytes \/ 4/);
    expect(result.out).toMatch(/approximate/);
  });
});

describe('omc compress simulate', () => {
  let dir = '';

  // A log of about 60 KB: 700 distinct lines, one error line and one summary line.
  const bigLog = () => {
    const lines = Array.from({ length: 700 }, (_, i) => `${i} ${'x'.repeat(80)} ok`);
    lines[350] = 'ERROR: connection refused on port 5432';
    lines[699] = '3 failed, 997 passed in 41.2s';
    return lines.join('\n');
  };

  // Every entry (path and size) under the given roots: a command that writes anything changes this list.
  const snapshot = (roots: string[]): string[] => {
    const entries: string[] = [];
    const walk = (root: string, path: string) => {
      for (const name of readdirSync(path).sort()) {
        const full = join(path, name);
        const info = statSync(full);
        entries.push(`${relative(root, full)} ${info.size}`);
        if (info.isDirectory()) walk(root, full);
      }
    };
    for (const root of roots) walk(root, root);
    return entries;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-compress-simulate-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports the kind and the sizes of a 60 KB log and writes nothing', () => {
    const file = join(dir, 'duzy.log');
    const text = bigLog();
    writeFileSync(file, text);
    const before = snapshot([dir, stateDir]);

    const result = capture(() => compressSimulateCommand(file, {}));

    expect(result.code).toBe(0);
    expect(result.out).toMatch(/kind=log/);
    expect(result.out).toContain(`before=${Buffer.byteLength(text, 'utf8')} B`);
    expect(snapshot([dir, stateDir])).toEqual(before);
    expect(readFileSync(file, 'utf8')).toBe(text);
  });

  it('gives the same numbers as JSON with --json', () => {
    const file = join(dir, 'duzy.log');
    const text = bigLog();
    writeFileSync(file, text);

    const result = capture(() => compressSimulateCommand(file, { json: true }));
    const parsed = JSON.parse(result.out);

    expect(result.code).toBe(0);
    expect(parsed).toMatchObject({ tool: 'Bash', kind: 'log', before: Buffer.byteLength(text, 'utf8') });
    expect(parsed.saved).toBeGreaterThan(40000);
    expect(parsed.after).toBe(parsed.before - parsed.saved);
  });

  it('reports a file under the threshold as kind none, saving nothing', () => {
    const file = join(dir, 'small.log');
    writeFileSync(file, 'ok\n'.repeat(100));

    const result = capture(() => compressSimulateCommand(file, { json: true }));

    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ kind: 'none', saved: 0 });
  });

  it('never cuts a Read result, whatever its size', () => {
    const file = join(dir, 'duzy.log');
    writeFileSync(file, bigLog());

    const result = capture(() => compressSimulateCommand(file, { tool: 'Read', json: true }));

    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ tool: 'Read', kind: 'none', saved: 0 });
  });

  it('cuts a JSON array as the hook does, although a JSON cut names a stored original', () => {
    const file = join(dir, 'rows.json');
    writeFileSync(file, JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({ id: i, name: `job-${i}`, status: 'ok' }))));

    const result = capture(() => compressSimulateCommand(file, { json: true }));

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.out);
    expect(parsed.kind).toBe('json');
    expect(parsed.saved).toBeGreaterThan(0);
  });

  it('fails with exit code 1 on a missing file', () => {
    const result = capture(() => compressSimulateCommand(join(dir, 'missing.log'), {}));

    expect(result.code).toBe(1);
    expect(result.err).toContain('missing.log');
  });
});

describe('omc compress stats without OMC_STATE_DIR', () => {
  it('reads the log the hook writes under the git root when run from a subdirectory', () => {
    const repo = mkdtempSync(join(tmpdir(), 'omc-compress-stats-repo-'));
    const savedStateDir = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    try {
      execFileSync('git', ['init', '-q', repo]);
      const sub = join(repo, 'pkg', 'inner');
      mkdirSync(sub, { recursive: true });
      // The hook writes its log under the git root, not under the directory it runs in.
      const file = savingsLogPath(getOmcRoot(repo));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(row({ before: 1000, after: 200 }))}\n`);

      const result = capture(() => compressStatsCommand({ json: true }, sub, NOW));

      expect(result.code).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({ rows: 1, before: 1000, after: 200, saved: 800 });
    } finally {
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
