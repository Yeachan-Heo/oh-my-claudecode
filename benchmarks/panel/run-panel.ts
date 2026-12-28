/**
 * Solo agent versus council panel on the same review tasks.
 *
 * Each fixture runs `runs` times in both modes:
 *   solo   claude -p --output-format json, the agent prompt as system prompt, the task and the code as the prompt
 *   panel  omc council run --goal review --depth standard --members 3 --context-file <fixture>, then the answer in chair.txt
 *
 * Usage:
 *   bench:panel [--runs N] [--max-calls N] [--fixture id[,id]] [--out DIR] [--yes]
 *   bench:panel --report DIR
 *
 * Without --yes the script prints the planned provider call count and calls no provider. A plan above --max-calls is
 * refused before the first call, even with --yes. Chair fallbacks of a panel are not planned and not counted.
 */

import { spawn } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { planPanel } from '../../scripts/lib/council/panel.mjs';
import { parseAgentOutput } from '../shared/parser.ts';
import { loadAgentPrompt, loadGroundTruth } from '../shared/runner.ts';
import { matchFindingsShared, scoreFixtureShared } from '../shared/scorer.ts';
import {
  buildReport,
  loadRuns,
  renderReport,
  type AnswerScore,
  type Cost,
  type PanelMode,
  type PanelReport,
  type RunMeta,
  type ScoredRun,
} from './report.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BENCH_ROOT = resolve(__dirname, '..');
const REPO_ROOT = resolve(__dirname, '..', '..');

const DEFAULT_RUNS = 3;
const DEFAULT_MAX_CALLS = 110;
const SOLO_BUDGET_USD = 1;
const SOLO_TIMEOUT_MS = 15 * 60 * 1000;
const COUNCIL_WAIT_SEC = 570;
const PANEL_MEMBERS = 3;
const PANEL_DEPTH = 'standard';
const PANEL_GOAL = 'review';
// Only sets the provider names of the planned seats; the call count does not depend on them.
const PLANNED_PROVIDERS = ['codex', 'gemini', 'claude'];

const TASK = 'Review the code for defects, security problems and missing cases. Give each finding its location and a one-line reason.';

export interface PanelFixture {
  id: string;
  /** Benchmark directory that holds the ground truth and, for the solo prompt, the agent prompt. */
  benchmark: 'code-reviewer' | 'harsh-critic';
  agentType: string;
  /** Path of the code, relative to the benchmark directory. */
  file: string;
}

export const PANEL_FIXTURES: PanelFixture[] = [
  { id: 'code-sql-injection', benchmark: 'code-reviewer', agentType: 'code-reviewer', file: 'fixtures/code/code-sql-injection.md' },
  { id: 'code-payment-refund', benchmark: 'code-reviewer', agentType: 'code-reviewer', file: 'fixtures/code/code-payment-refund.md' },
  { id: 'code-retry-handler', benchmark: 'code-reviewer', agentType: 'code-reviewer', file: 'fixtures/code/code-retry-handler.md' },
  { id: 'code-utils-clean', benchmark: 'harsh-critic', agentType: 'harsh-critic', file: 'fixtures/code/code-utils-clean.ts' },
];

function benchDirOf(fixture: PanelFixture): string {
  return join(BENCH_ROOT, fixture.benchmark);
}

function fixtureById(id: string): PanelFixture {
  const fixture = PANEL_FIXTURES.find((item) => item.id === id);
  if (!fixture) throw new Error(`unknown fixture: ${id}`);
  return fixture;
}

// ============================================================
// Scoring
// ============================================================

// Scores one answer against the fixture's ground truth with the shared scorer. Throws when the ground truth is missing.
export function scoreAnswer(answer: string, fixture: PanelFixture): AnswerScore {
  const groundTruth = loadGroundTruth(join(benchDirOf(fixture), 'ground-truth'), { id: fixture.id, domain: 'code' });
  if (!groundTruth) throw new Error(`missing ground truth for ${fixture.id}`);
  const parsed = parseAgentOutput(answer, fixture.agentType);
  const compositeScore = scoreFixtureShared(parsed, groundTruth).compositeScore;
  const match = matchFindingsShared(parsed, groundTruth);
  return {
    hits: match.matchedIds.length,
    misses: match.missedIds.length,
    falseAlarms: match.spuriousTexts.length,
    compositeScore,
  };
}

// ============================================================
// Cost
// ============================================================

function validCost(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// Sums the cost of the usage lines of one panel run. A line without a cost marks its provider as no data, so a total
// is never built from some seats only.
export function panelCost(entries: Array<{ provider?: unknown; cost_usd?: unknown }>): Cost {
  if (entries.length === 0) return { usd: null, reason: 'no data: usage.jsonl has no entries' };
  let usd = 0;
  const missing = new Set<string>();
  for (const entry of entries) {
    if (validCost(entry.cost_usd)) usd += entry.cost_usd;
    else missing.add(String(entry.provider ?? 'unknown provider'));
  }
  if (missing.size > 0) {
    return { usd: null, reason: `no data: cost missing for ${Array.from(missing).sort().join(', ')}` };
  }
  return { usd };
}

// The solo answer, or the error, and the cost of one `claude -p --output-format json` call. The cost is read on a failed call too:
// claude states total_cost_usd with is_error.
export function parseSoloOutput(stdout: string): { ok: true; text: string; cost: Cost } | { ok: false; error: string; cost: Cost } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, error: 'claude output is not JSON', cost: soloCostOf(undefined) };
  }
  const messages: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  const result = [...messages].reverse().find((item): item is Record<string, unknown> => (
    typeof item === 'object' && item !== null && (item as Record<string, unknown>).type === 'result'
  ));
  if (!result) return { ok: false, error: 'claude output has no result message', cost: soloCostOf(undefined) };
  const cost = soloCostOf(result);
  if (result.is_error === true) return { ok: false, error: `claude reported an error: ${String(result.subtype ?? 'error')}`, cost };
  if (typeof result.result !== 'string' || result.result.trim() === '') return { ok: false, error: 'claude result is empty', cost };
  return { ok: true, text: result.result, cost };
}

function soloCostOf(result: Record<string, unknown> | undefined): Cost {
  return result && validCost(result.total_cost_usd)
    ? { usd: result.total_cost_usd }
    : { usd: null, reason: 'no data: claude output has no total_cost_usd' };
}

// ============================================================
// Process helper
// ============================================================

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

function exec(command: string, args: string[], options: { input?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<ExecResult> {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number | null, note = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise({ code, stdout, stderr: stderr + note, ms: Date.now() - started });
    };
    const child = spawn(command, args, { env: options.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(null, `\n[bench] killed after ${options.timeoutMs} ms`);
      }, options.timeoutMs);
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.stdin.on('error', () => { /* the child may exit before it reads its input */ });
    child.on('error', (error) => finish(null, String(error.message)));
    child.on('close', (code) => finish(code));
    child.stdin.end(options.input ?? '');
  });
}

// ============================================================
// Records
// ============================================================

interface Outcome {
  answer: string | null;
  error: string | null;
  cost: Cost;
}

// Scores the answer, saves the record and prints one line. A run is completed only when its answer scores.
function settle(outDir: string, mode: PanelMode, fixture: PanelFixture, run: number, ms: number, outcome: Outcome, extra: Record<string, string>): void {
  let error = outcome.error;
  if (error === null && outcome.answer !== null) {
    try {
      scoreAnswer(outcome.answer, fixture);
    } catch (caught) {
      error = `score: ${caught instanceof Error ? caught.message : String(caught)}`;
    }
  }
  const meta: RunMeta = {
    mode,
    fixtureId: fixture.id,
    run,
    ok: error === null,
    ...(error === null ? {} : { error }),
    ms,
    cost: outcome.cost,
  };
  const dir = join(outDir, mode, fixture.id, `run-${run}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  if (outcome.answer !== null) writeFileSync(join(dir, 'answer.txt'), outcome.answer);
  for (const [name, text] of Object.entries(extra)) writeFileSync(join(dir, name), text);
  const status = error === null ? 'done' : `FAILED: ${error}`;
  console.log(`${mode} ${fixture.id} run ${run}: ${status} (${(ms / 1000).toFixed(1)} s)`);
}

// ============================================================
// Solo and panel runs
// ============================================================

async function runSolo(outDir: string, fixture: PanelFixture, run: number): Promise<void> {
  const benchDir = benchDirOf(fixture);
  const code = readFileSync(join(benchDir, fixture.file), 'utf8');
  const systemPrompt = loadAgentPrompt(fixture.agentType, benchDir, REPO_ROOT);
  const args = [
    '-p',
    '--output-format', 'json',
    '--max-budget-usd', String(SOLO_BUDGET_USD),
    '--no-session-persistence',
    '--append-system-prompt', systemPrompt,
  ];
  const proc = await exec('claude', args, { input: `${TASK}\n\n${code}`, timeoutMs: SOLO_TIMEOUT_MS });
  // The cost comes from stdout on every exit, so a failed claude call keeps the cost it stated.
  const parsed = parseSoloOutput(proc.stdout);
  if (proc.code !== 0) {
    settle(outDir, 'solo', fixture, run, proc.ms, { answer: null, error: `claude exited ${proc.code}: ${proc.stderr.trim()}`, cost: parsed.cost }, {});
    return;
  }
  if (!parsed.ok) {
    settle(outDir, 'solo', fixture, run, proc.ms, { answer: null, error: parsed.error, cost: parsed.cost }, { 'raw.json': proc.stdout });
    return;
  }
  settle(outDir, 'solo', fixture, run, proc.ms, { answer: parsed.text, error: null, cost: parsed.cost }, { 'raw.json': proc.stdout });
}

async function runPanel(outDir: string, fixture: PanelFixture, run: number): Promise<void> {
  const started = Date.now();
  const contextFile = join(benchDirOf(fixture), fixture.file);
  const env = { ...process.env, OMC_COUNCIL: '1' };
  const noCost: Cost = { usd: null, reason: 'no data: council run did not finish' };
  const fail = (error: string, extra: Record<string, string> = {}) => settle(outDir, 'panel', fixture, run, Date.now() - started, { answer: null, error, cost: noCost }, extra);

  const start = await exec('omc', [
    'council', 'run', TASK,
    '--context-file', contextFile,
    '--goal', PANEL_GOAL,
    '--depth', PANEL_DEPTH,
    '--members', String(PANEL_MEMBERS),
  ], { env });
  if (start.code !== 0) {
    fail(`council run exited ${start.code}: ${(start.stderr || start.stdout).trim()}`);
    return;
  }
  const runDir = start.stdout.split('\n')[0]?.trim() ?? '';
  if (runDir === '') {
    fail('council run printed no run directory');
    return;
  }
  const wait = await exec('omc', ['council', 'wait', '--run-dir', runDir, '--timeout', String(COUNCIL_WAIT_SEC)], { env });
  const extra: Record<string, string> = { 'council-run.txt': `${runDir}\n` };
  if (wait.code !== 0) {
    fail(`council wait exited ${wait.code}: ${(wait.stderr || wait.stdout).trim()}`, extra);
    return;
  }

  const usagePath = join(runDir, 'usage.jsonl');
  const usageText = existsSync(usagePath) ? readFileSync(usagePath, 'utf8') : '';
  if (usageText !== '') extra['usage.jsonl'] = usageText;
  let cost: Cost;
  try {
    const usage = usageText.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as { provider?: unknown; cost_usd?: unknown });
    cost = panelCost(usage);
  } catch {
    cost = { usd: null, reason: 'no data: usage.jsonl is not valid JSON lines' };
  }

  const chairPath = join(runDir, 'chair.txt');
  if (!existsSync(chairPath)) {
    settle(outDir, 'panel', fixture, run, Date.now() - started, { answer: null, error: 'no chair.txt in the council run directory', cost }, extra);
    return;
  }
  const answer = readFileSync(chairPath, 'utf8');
  if (answer.trim() === '') {
    settle(outDir, 'panel', fixture, run, Date.now() - started, { answer: null, error: 'chair.txt is empty', cost }, extra);
    return;
  }
  settle(outDir, 'panel', fixture, run, Date.now() - started, { answer, error: null, cost }, extra);
}

// ============================================================
// Call plan
// ============================================================

export interface CallPlan {
  /** Provider calls of one panel run, from the council's own planner. */
  panelCallsPerRun: number;
  solo: number;
  panel: number;
  total: number;
}

// One solo call per fixture run; one panel plan per fixture run. Chair fallbacks are not planned.
export function planCalls(fixtureCount: number, runs: number): CallPlan {
  const plan = planPanel({
    goal: PANEL_GOAL,
    depth: PANEL_DEPTH,
    members: PANEL_MEMBERS,
    personas: [],
    providers: PLANNED_PROVIDERS,
    maxCalls: Number.MAX_SAFE_INTEGER,
    researchFirst: false,
  });
  if (plan.issues.length > 0) throw new Error(`panel settings refused: ${plan.issues.join(' ')}`);
  const solo = fixtureCount * runs;
  const panel = fixtureCount * runs * plan.totalCalls;
  return { panelCallsPerRun: plan.totalCalls, solo, panel, total: solo + panel };
}

// ============================================================
// Report
// ============================================================

// Recomputes the report from the saved records and writes report.json and report.md into the directory.
export function reportDir(dir: string): PanelReport {
  const scored: ScoredRun[] = loadRuns(dir).map(({ meta, answer }) => {
    if (!meta.ok) return { meta, score: null };
    if (answer === null) throw new Error(`completed run has no answer: ${meta.mode} ${meta.fixtureId} run ${meta.run}`);
    return { meta, score: scoreAnswer(answer, fixtureById(meta.fixtureId)) };
  });
  const report = buildReport(scored);
  writeFileSync(join(dir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(dir, 'report.md'), renderReport(report));
  return report;
}

// ============================================================
// CLI
// ============================================================

interface CliOptions {
  runs: number;
  maxCalls: number;
  fixtures: string[] | null;
  out: string | null;
  yes: boolean;
  report: string | null;
}

function positiveInt(name: string, raw: string | undefined): number {
  const value = Number(raw);
  if (raw === undefined || !Number.isInteger(value) || value < 1) throw new Error(`${name} needs a positive integer`);
  return value;
}

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { runs: DEFAULT_RUNS, maxCalls: DEFAULT_MAX_CALLS, fixtures: null, out: null, yes: false, report: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--runs': options.runs = positiveInt(arg, argv[++i]); break;
      case '--max-calls': options.maxCalls = positiveInt(arg, argv[++i]); break;
      case '--fixture': {
        const ids = (argv[++i] ?? '').split(',').map((id) => id.trim()).filter((id) => id !== '');
        if (ids.length === 0) throw new Error('--fixture needs at least one id');
        for (const id of ids) fixtureById(id);
        options.fixtures = ids;
        break;
      }
      case '--out': options.out = argv[++i] ?? null; break;
      case '--yes': options.yes = true; break;
      case '--report': options.report = argv[++i] ?? null; break;
      default: throw new Error(`unknown option: ${arg}`);
    }
  }
  if (options.report !== null && (options.out !== null || options.yes || options.fixtures !== null)) {
    throw new Error('--report reads a finished run directory; it does not combine with --out, --yes or --fixture');
  }
  return options;
}

export async function runCli(argv: string[]): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  if (options.report !== null) {
    console.log(renderReport(reportDir(resolve(options.report))));
    return 0;
  }

  const fixtures = options.fixtures === null ? PANEL_FIXTURES : options.fixtures.map(fixtureById);
  const plan = planCalls(fixtures.length, options.runs);
  console.log(`Planned provider calls: ${plan.total} (solo ${plan.solo}, panel ${plan.panel}, ${plan.panelCallsPerRun} per panel run) against --max-calls ${options.maxCalls}.`);
  if (plan.total > options.maxCalls) {
    console.error('Refused before the first call: the planned calls exceed --max-calls. Raise --max-calls, or lower --runs or --fixture.');
    return 2;
  }
  if (!options.yes) {
    console.log('No provider was called. Re-run with --yes to start the paid run.');
    return 0;
  }

  const outDir = resolve(options.out ?? join(__dirname, 'results', new Date().toISOString().replace(/[:.]/g, '-')));
  mkdirSync(outDir, { recursive: true });
  for (const fixture of fixtures) {
    for (let run = 1; run <= options.runs; run++) {
      await runSolo(outDir, fixture, run);
      await runPanel(outDir, fixture, run);
    }
  }
  console.log(renderReport(reportDir(outDir)));
  console.log(`Saved to ${outDir}`);
  return 0;
}

// Runs the CLI when this file is the entry point, not when a test imports it.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
