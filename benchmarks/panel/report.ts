/**
 * Report of the solo-versus-panel benchmark. Reads the saved run records and computes hits, false alarms,
 * time, cost and spread. Pure except for loadRuns, which only reads the files that run-panel.ts wrote.
 */

import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';

export const PANEL_MODES = ['solo', 'panel'] as const;
export type PanelMode = (typeof PANEL_MODES)[number];

export type Cost = { usd: number } | { usd: null; reason: string };

export interface RunMeta {
  mode: PanelMode;
  fixtureId: string;
  run: number;
  ok: boolean;
  error?: string;
  ms: number;
  cost: Cost;
}

export interface AnswerScore {
  /** Ground-truth findings matched by the answer. */
  hits: number;
  /** Ground-truth findings the answer did not match. */
  misses: number;
  /** Parsed findings that match no ground-truth finding. A clean fixture has none to match, so all its findings count here. */
  falseAlarms: number;
  compositeScore: number;
}

export interface ScoredRun {
  meta: RunMeta;
  /** Null for a failed run. */
  score: AnswerScore | null;
}

export interface LoadedRun {
  meta: RunMeta;
  answer: string | null;
}

export interface ModeSummary {
  runs: number;
  completed: number;
  failed: number;
  failures: string[];
  hits: number;
  misses: number;
  falseAlarms: number;
  meanCompositeScore: number | null;
  meanMs: number | null;
  cost: Cost;
  /** Mean over fixtures of the largest minus the smallest composite score across the completed runs. */
  spread: number | null;
}

export interface FixtureSummary {
  mode: PanelMode;
  fixtureId: string;
  completed: number;
  hits: number;
  falseAlarms: number;
  meanCompositeScore: number | null;
  spread: number | null;
}

export interface PanelReport {
  schema: 1;
  modes: Record<PanelMode, ModeSummary>;
  fixtures: FixtureSummary[];
}

type CompletedRun = ScoredRun & { score: AnswerScore };

function mean(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

// Spread of one fixture: the largest minus the smallest composite score. Needs two completed runs.
function spreadOf(runs: CompletedRun[]): number | null {
  if (runs.length < 2) return null;
  const scores = runs.map((run) => run.score.compositeScore);
  return Math.max(...scores) - Math.min(...scores);
}

// A total is known only when every run has its cost; otherwise it reads as no data, with the reasons. Failed runs count too: they spent money.
function sumCost(costs: Cost[]): Cost {
  if (costs.length === 0) return { usd: null, reason: 'no runs' };
  const missing = costs.filter((cost): cost is { usd: null; reason: string } => cost.usd === null);
  if (missing.length > 0) {
    const reasons = Array.from(new Set(missing.map((cost) => cost.reason))).sort();
    return { usd: null, reason: reasons.join('; ') };
  }
  return { usd: costs.reduce((sum, cost) => sum + (cost.usd ?? 0), 0) };
}

function byKey(a: ScoredRun, b: ScoredRun): number {
  return a.meta.mode.localeCompare(b.meta.mode)
    || a.meta.fixtureId.localeCompare(b.meta.fixtureId)
    || a.meta.run - b.meta.run;
}

function summarizeMode(mode: PanelMode, runs: ScoredRun[]): ModeSummary {
  const completed = runs.filter((run): run is CompletedRun => run.score !== null);
  const failures = runs
    .filter((run) => run.score === null)
    .map((run) => `${run.meta.fixtureId} run ${run.meta.run}: ${run.meta.error ?? 'failed'}`);
  const byFixture = new Map<string, CompletedRun[]>();
  for (const run of completed) {
    const list = byFixture.get(run.meta.fixtureId) ?? [];
    list.push(run);
    byFixture.set(run.meta.fixtureId, list);
  }
  const spreads = Array.from(byFixture.values()).map(spreadOf).filter((value): value is number => value !== null);
  return {
    runs: runs.length,
    completed: completed.length,
    failed: failures.length,
    failures,
    hits: completed.reduce((sum, run) => sum + run.score.hits, 0),
    misses: completed.reduce((sum, run) => sum + run.score.misses, 0),
    falseAlarms: completed.reduce((sum, run) => sum + run.score.falseAlarms, 0),
    meanCompositeScore: mean(completed.map((run) => run.score.compositeScore)),
    meanMs: mean(completed.map((run) => run.meta.ms)),
    cost: sumCost(runs.map((run) => run.meta.cost)),
    spread: mean(spreads),
  };
}

// Builds the report from scored runs. The order of the input does not matter: the runs are sorted first.
export function buildReport(runs: ScoredRun[]): PanelReport {
  const sorted = [...runs].sort(byKey);
  const modes = {} as Record<PanelMode, ModeSummary>;
  for (const mode of PANEL_MODES) {
    modes[mode] = summarizeMode(mode, sorted.filter((run) => run.meta.mode === mode));
  }
  const fixtures: FixtureSummary[] = [];
  for (const mode of PANEL_MODES) {
    const modeRuns = sorted.filter((run) => run.meta.mode === mode);
    const ids = Array.from(new Set(modeRuns.map((run) => run.meta.fixtureId))).sort();
    for (const fixtureId of ids) {
      const fixtureRuns = modeRuns.filter((run): run is CompletedRun => run.meta.fixtureId === fixtureId && run.score !== null);
      fixtures.push({
        mode,
        fixtureId,
        completed: fixtureRuns.length,
        hits: fixtureRuns.reduce((sum, run) => sum + run.score.hits, 0),
        falseAlarms: fixtureRuns.reduce((sum, run) => sum + run.score.falseAlarms, 0),
        meanCompositeScore: mean(fixtureRuns.map((run) => run.score.compositeScore)),
        spread: spreadOf(fixtureRuns),
      });
    }
  }
  return { schema: 1, modes, fixtures };
}

// Reads the records that run-panel.ts wrote: <dir>/<mode>/<fixtureId>/run-<n>/meta.json and answer.txt.
export function loadRuns(dir: string): LoadedRun[] {
  const loaded: LoadedRun[] = [];
  for (const mode of PANEL_MODES) {
    const modeDir = join(dir, mode);
    if (!existsSync(modeDir)) continue;
    for (const fixtureId of readdirSync(modeDir).sort()) {
      const fixtureDir = join(modeDir, fixtureId);
      for (const runName of readdirSync(fixtureDir).sort()) {
        const runDir = join(fixtureDir, runName);
        const metaPath = join(runDir, 'meta.json');
        if (!existsSync(metaPath)) continue;
        const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as RunMeta;
        const answerPath = join(runDir, 'answer.txt');
        loaded.push({ meta, answer: existsSync(answerPath) ? readFileSync(answerPath, 'utf8') : null });
      }
    }
  }
  return loaded;
}

function fmtCost(cost: Cost): string {
  return cost.usd === null ? 'no data' : `$${cost.usd.toFixed(2)}`;
}

function fmtNumber(value: number | null, digits: number): string {
  return value === null ? 'no data' : value.toFixed(digits);
}

function fmtSeconds(ms: number | null): string {
  return ms === null ? 'no data' : `${(ms / 1000).toFixed(1)} s`;
}

// Markdown view of the report. Plain text only: the numbers come from buildReport.
export function renderReport(report: PanelReport): string {
  const lines: string[] = [
    '# Solo versus panel',
    '',
    '| Mode | Runs | Completed | Failed | Hits | Misses | False alarms | Mean score | Mean time | Cost | Spread |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const mode of PANEL_MODES) {
    const m = report.modes[mode];
    lines.push(`| ${mode} | ${m.runs} | ${m.completed} | ${m.failed} | ${m.hits} | ${m.misses} | ${m.falseAlarms} | ${fmtNumber(m.meanCompositeScore, 3)} | ${fmtSeconds(m.meanMs)} | ${fmtCost(m.cost)} | ${fmtNumber(m.spread, 3)} |`);
  }
  lines.push('', '## Per fixture', '', '| Mode | Fixture | Completed | Hits | False alarms | Mean score | Spread |', '|---|---|---|---|---|---|---|');
  for (const f of report.fixtures) {
    lines.push(`| ${f.mode} | ${f.fixtureId} | ${f.completed} | ${f.hits} | ${f.falseAlarms} | ${fmtNumber(f.meanCompositeScore, 3)} | ${fmtNumber(f.spread, 3)} |`);
  }
  const failures = PANEL_MODES.flatMap((mode) => report.modes[mode].failures.map((line) => `- ${mode}: ${line}`));
  if (failures.length > 0) lines.push('', '## Failed runs', '', ...failures);
  const costReasons = PANEL_MODES
    .map((mode) => report.modes[mode].cost)
    .filter((cost): cost is { usd: null; reason: string } => cost.usd === null)
    .map((cost) => cost.reason);
  if (costReasons.length > 0) lines.push('', `Cost: no data (${Array.from(new Set(costReasons)).join('; ')}).`);
  return `${lines.join('\n')}\n`;
}
