/**
 * report_metric charts: which charts the HUD shows (by the agent's completion time and the main thread's last update),
 * and which files are removed at session end (the ending session's metrics, files older than 14 days elsewhere).
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  pruneReportMetricFiles,
  removeSessionReportMetrics,
  selectVisibleCharts,
} from '../../scripts/lib/report-metric.mjs';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = Date.parse('2026-12-18T10:00:00Z');
const chart = { title: 't', rows: [{ label: 'a', value: 1 }] };
const agent = (name, updatedAt) => ({ agent: name, updated_at: updatedAt, charts: [chart] });

describe('report_metric HUD visibility', () => {
  const completed = { done11: NOW - 11 * MIN, done9: NOW - 9 * MIN };
  const completedAt = (id) => completed[id];

  it('an agent completed more than 10 minutes ago gives no chart; one completed 9 minutes ago still does', () => {
    const agents = [agent('done11', NOW - MIN), agent('done9', NOW - MIN)];
    expect(selectVisibleCharts(agents, NOW, completedAt).map((a) => a.agent)).toEqual(['done9']);
  });

  it('a running agent (no completion time) and an agent unknown to the tracker stay visible', () => {
    const agents = [agent('running', NOW - MIN), agent('unknown', NOW - MIN)];
    expect(selectVisibleCharts(agents, NOW, completedAt).map((a) => a.agent)).toEqual(['running', 'unknown']);
  });

  it('the main thread expires 30 minutes after its last update: 31 minutes gives no chart, 29 minutes does', () => {
    expect(selectVisibleCharts([agent('main', NOW - 31 * MIN)], NOW, completedAt)).toEqual([]);
    expect(selectVisibleCharts([agent('main', NOW - 29 * MIN)], NOW, completedAt)).toHaveLength(1);
  });
});

describe('report_metric session-end cleanup', () => {
  let root;
  const sessionsOf = () => join(root, 'state', 'sessions');
  const write = (session, key, updatedAt, ageMs = 0) => {
    const dir = join(sessionsOf(), session, 'metrics');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${key}.json`);
    writeFileSync(path, JSON.stringify({ version: 1, agent: key, updated_at: updatedAt, charts: [chart] }));
    const when = new Date(NOW - ageMs);
    utimesSync(path, when, when);
    return path;
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-report-metric-retention-'));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('removes the metrics directory of the ending session only', () => {
    write('ending', 'main', NOW);
    write('ending', 'a1', NOW);
    write('other', 'main', NOW);
    removeSessionReportMetrics(join(sessionsOf(), 'ending'));
    expect(existsSync(join(sessionsOf(), 'ending', 'metrics'))).toBe(false);
    expect(existsSync(join(sessionsOf(), 'other', 'metrics', 'main.json'))).toBe(true);
  });

  it('prunes files older than 14 days in every session, and the empty metrics directory with them', () => {
    const old = write('stale', 'main', NOW - 15 * DAY, 15 * DAY);
    const fresh = write('recent', 'main', NOW - DAY, DAY);
    const removed = pruneReportMetricFiles(join(sessionsOf(), 'stale'), NOW);
    expect(removed).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(sessionsOf(), 'stale', 'metrics'))).toBe(false);
    pruneReportMetricFiles(join(sessionsOf(), 'recent'), NOW);
    expect(existsSync(fresh)).toBe(true);
  });
});
