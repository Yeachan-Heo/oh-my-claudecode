import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readVisibleMetricCharts } from '../../hud/metric-charts.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

const SESSION = 'hud-metric-session';
const NOW = Date.parse('2026-12-19T12:00:00Z');
const MINUTE = 60_000;

let directory: string;
let stateRoot: string;

function sessionDir(): string {
  return join(stateRoot, 'state', 'sessions', SESSION);
}

// A chart file as the hook writes it: version 1, the agent, its last update and its charts.
function writeChart(agent: string, updatedAt: number): void {
  const dir = join(sessionDir(), 'metrics');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${agent}.json`), JSON.stringify({
    version: 1,
    agent,
    updated_at: updatedAt,
    charts: [{ title: `chart of ${agent}`, rows: [{ label: 'a', value: 1 }] }],
  }));
}

// The subagent tracker's file of the session: the completion time of each agent it still knows.
function writeTracker(agents: Array<{ agent_id: string; completed_at?: string }>): void {
  mkdirSync(sessionDir(), { recursive: true });
  writeFileSync(join(sessionDir(), 'subagent-tracking.json'), JSON.stringify({ agents }));
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hud-metric-charts-'));
  // With OMC_STATE_DIR set, the state root is a project directory under it: the same root the HUD reads.
  vi.stubEnv('OMC_STATE_DIR', join(directory, 'omc-state'));
  stateRoot = getOmcRoot(directory);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe('readVisibleMetricCharts (HUD)', () => {
  it('hides the charts of an agent that completed more than 10 minutes ago and shows one that completed recently', () => {
    writeChart('done-long-ago', NOW - 20 * MINUTE);
    writeChart('done-recently', NOW - 2 * MINUTE);
    writeTracker([
      { agent_id: 'done-long-ago', completed_at: new Date(NOW - 11 * MINUTE).toISOString() },
      { agent_id: 'done-recently', completed_at: new Date(NOW - 1 * MINUTE).toISOString() },
    ]);
    const shown = readVisibleMetricCharts(directory, SESSION, NOW).map((entry) => entry.agent);
    expect(shown).toEqual(['done-recently']);
  });

  it('shows a running agent that the tracker lists without a completion time', () => {
    writeChart('running', NOW - 1 * MINUTE);
    writeTracker([{ agent_id: 'running' }]);
    expect(readVisibleMetricCharts(directory, SESSION, NOW).map((entry) => entry.agent)).toEqual(['running']);
  });

  it('hides a pruned agent whose chart was last updated more than 10 minutes ago', () => {
    // The tracker keeps only its last 100 completed agents; an agent it no longer knows is judged by its own update time.
    writeChart('pruned', NOW - 11 * MINUTE);
    writeTracker([]);
    expect(readVisibleMetricCharts(directory, SESSION, NOW)).toEqual([]);
  });

  it('shows the main thread while its last update is within 30 minutes', () => {
    writeChart('main', NOW - 25 * MINUTE);
    writeTracker([]);
    expect(readVisibleMetricCharts(directory, SESSION, NOW).map((entry) => entry.agent)).toEqual(['main']);
  });
});
