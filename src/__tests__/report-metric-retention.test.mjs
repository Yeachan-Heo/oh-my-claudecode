/**
 * report_metric charts: which charts the HUD shows (by the agent's completion time and the main thread's last update), what
 * the HUD reader returns from the files the hook writes, and which files are removed at session end (the ending session's
 * metrics, files older than 14 days elsewhere).
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  metricsDir,
  pruneReportMetricFiles,
  readReportMetricCharts,
  recordReportMetric,
  REPORT_METRIC_FILE_MAX_BYTES,
  removeSessionReportMetrics,
  selectVisibleCharts,
} from '../../scripts/lib/report-metric.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = Date.parse('2026-12-18T10:00:00Z');
const chart = { title: 't', rows: [{ label: 'a', value: 1 }] };
const agent = (name, updatedAt) => ({ agent: name, updated_at: updatedAt, charts: [chart] });

describe('report_metric HUD visibility', () => {
  // The tracker's answer per agent: a completion time, null for an agent it lists as running, undefined for one it no longer lists.
  const tracked = { done11: NOW - 11 * MIN, done9: NOW - 9 * MIN, running: null, 'running-stale': null };
  const completedAt = (id) => tracked[id];

  it('an agent completed more than 10 minutes ago gives no chart; one completed 9 minutes ago still does', () => {
    const agents = [agent('done11', NOW - MIN), agent('done9', NOW - MIN)];
    expect(selectVisibleCharts(agents, NOW, completedAt).map((a) => a.agent)).toEqual(['done9']);
  });

  it('an agent the tracker no longer lists is judged by its own update: shown at 9 minutes of silence, hidden at 11', () => {
    const agents = [agent('pruned-recent', NOW - 9 * MIN), agent('pruned-old', NOW - 11 * MIN)];
    expect(selectVisibleCharts(agents, NOW, completedAt).map((a) => a.agent)).toEqual(['pruned-recent']);
  });

  it('a running agent keeps its chart through 11 minutes of silence and loses it after 30', () => {
    expect(selectVisibleCharts([agent('running', NOW - 11 * MIN)], NOW, completedAt)).toHaveLength(1);
    expect(selectVisibleCharts([agent('running-stale', NOW - 31 * MIN)], NOW, completedAt)).toEqual([]);
  });

  it('the main thread expires 30 minutes after its last update: 31 minutes gives no chart, 29 minutes does', () => {
    expect(selectVisibleCharts([agent('main', NOW - 31 * MIN)], NOW, completedAt)).toEqual([]);
    expect(selectVisibleCharts([agent('main', NOW - 29 * MIN)], NOW, completedAt)).toHaveLength(1);
  });
});

describe('report_metric HUD reader', () => {
  let root;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-report-metric-reader-'));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns the charts the hook wrote, the main thread first, and the file of an agent after it', async () => {
    vi.stubEnv('OMC_STATE_DIR', join(root, 'central'));
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', undefined);
    const cwd = join(root, 'repo');
    mkdirSync(cwd, { recursive: true });
    const omcRoot = await resolveOmcStateRoot(cwd);
    const mainChart = { title: 'main', rows: [{ label: 'a', value: 1 }] };
    const agentChart = { title: 'sub', rows: [{ label: 'b', value: 2 }] };
    const tool = 'mcp__plugin_oh-my-claudecode_t__report_metric';
    expect(await recordReportMetric({ tool_name: tool, tool_input: agentChart, session_id: 'rt-session', cwd, agent_id: 'a1' }, NOW)).toBe(true);
    expect(await recordReportMetric({ tool_name: tool, tool_input: mainChart, session_id: 'rt-session', cwd }, NOW)).toBe(true);
    expect(readReportMetricCharts(omcRoot, 'rt-session')).toEqual([
      { agent: 'main', updated_at: NOW, charts: [mainChart] },
      { agent: 'a1', updated_at: NOW, charts: [agentChart] },
    ]);
  });

  it('skips an oversized file, a file of another version, a damaged file, a file without an update time and a refused chart', () => {
    const omcRoot = join(root, 'skip');
    const dir = metricsDir(omcRoot, 'skip-session');
    mkdirSync(dir, { recursive: true });
    const good = { version: 1, agent: 'main', updated_at: NOW, charts: [chart] };
    const files = {
      'main.json': good,
      'big.json': { ...good, agent: 'big', pad: 'x'.repeat(REPORT_METRIC_FILE_MAX_BYTES) },
      'old.json': { ...good, agent: 'old', version: 2 },
      'no-time.json': { version: 1, agent: 'no-time', charts: [chart] },
      'refused.json': { ...good, agent: 'refused', charts: [{ title: 't', rows: [{ label: 'a', value: -1 }] }] },
    };
    for (const [name, record] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(record));
    writeFileSync(join(dir, 'broken.json'), '{not json');
    expect(readReportMetricCharts(omcRoot, 'skip-session')).toEqual([{ agent: 'main', updated_at: NOW, charts: [chart] }]);
  });

  it('returns nothing for an unsafe session id or a session without metrics', () => {
    const omcRoot = join(root, 'empty');
    expect(readReportMetricCharts(omcRoot, 'no-such-session')).toEqual([]);
    expect(readReportMetricCharts(omcRoot, '../x')).toEqual([]);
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

describe('report_metric writer lock', () => {
  const TOOL = 'mcp__plugin_oh-my-claudecode_t__report_metric';
  let root;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-report-metric-lock-'));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function setup(name) {
    vi.stubEnv('OMC_STATE_DIR', join(root, 'central'));
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', undefined);
    const cwd = join(root, name);
    mkdirSync(cwd, { recursive: true });
    const omcRoot = await resolveOmcStateRoot(cwd);
    return { cwd, omcRoot };
  }

  it('does not write an agent file while another writer holds its lock, and writes it after the lock is released', async () => {
    const { cwd, omcRoot } = await setup('held');
    const sessionId = 'lock-held-session';
    const dir = metricsDir(omcRoot, sessionId);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'a1.json');
    const lock = `${file}.lock`;
    const held = { title: 'held', rows: [{ label: 'a', value: 1 }] };
    writeFileSync(lock, '');
    const pending = recordReportMetric({ tool_name: TOOL, tool_input: held, session_id: sessionId, cwd, agent_id: 'a1' }, NOW);
    await delay(50);
    expect(existsSync(file)).toBe(false);
    rmSync(lock);
    expect(await pending).toBe(true);
    expect(readReportMetricCharts(omcRoot, sessionId)).toEqual([{ agent: 'a1', updated_at: NOW, charts: [held] }]);
  });

  it('takes over a lock left by a writer that stopped, so the chart is still written', async () => {
    const { cwd, omcRoot } = await setup('stale');
    const sessionId = 'lock-stale-session';
    const dir = metricsDir(omcRoot, sessionId);
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, 'a2.json.lock');
    writeFileSync(lock, '');
    const minuteAgo = (Date.now() - 60_000) / 1000;
    utimesSync(lock, minuteAgo, minuteAgo);
    const chart = { title: 'stale', rows: [{ label: 'a', value: 2 }] };
    expect(await recordReportMetric({ tool_name: TOOL, tool_input: chart, session_id: sessionId, cwd, agent_id: 'a2' }, NOW)).toBe(true);
    expect(readReportMetricCharts(omcRoot, sessionId)).toEqual([{ agent: 'a2', updated_at: NOW, charts: [chart] }]);
    expect(existsSync(lock)).toBe(false);
  });
});
