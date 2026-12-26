import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { setRunCostLimit } from '../../src/cli/commands/budget.js';
import { runLimitFileApplies, runLimitsOf } from '../../scripts/lib/run-budget.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { activeUnattendedRun } from '../../scripts/lib/unattended-mode.mjs';

const root = process.cwd();
const fixtures: string[] = [];
// An empty Claude config dir, so a developer's own settings never reach these runs.
const claudeConfig = mkdtempSync(join(tmpdir(), 'omc-run-limit-config-'));
fixtures.push(claudeConfig);

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

const now = (): string => new Date().toISOString();

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

// A git repo with an empty state root; the state root is the one the hooks resolve for it.
async function project(): Promise<{ dir: string; stateRoot: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'omc-run-limit-'));
  fixtures.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  const stateRoot = await resolveOmcStateRoot(dir);
  mkdirSync(join(stateRoot, 'state'), { recursive: true });
  return { dir, stateRoot };
}

function writeRalph(stateRoot: string, startedAt: string, active = true): void {
  writeJson(join(stateRoot, 'state', 'ralph-state.json'), { active, started_at: startedAt, updated_at: now() });
}

function writeGraphRun(stateRoot: string, runId: string, pid: number, active = true, startedAt = now()): void {
  writeJson(join(stateRoot, 'state', 'graph-runs', `${runId}.json`), {
    active,
    run_id: runId,
    pid,
    started_at: startedAt,
    updated_at: now(),
    spent_usd: 0,
  });
}

function sleeper(): { pid: number; exited: Promise<void>; kill: () => void } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  return {
    pid: child.pid as number,
    exited,
    kill: () => child.kill('SIGKILL'),
  };
}

describe('graph runs: one state file per run, a dead pid never counts', () => {
  it('counts a live run and stops counting it once its process is killed', async () => {
    const { stateRoot } = await project();
    const child = sleeper();
    writeGraphRun(stateRoot, 'run-a', child.pid);
    expect((await activeUnattendedRun(stateRoot, 'sess-1'))?.mode).toBe('graph');
    child.kill();
    await child.exited;
    expect(await activeUnattendedRun(stateRoot, 'sess-1')).toBeNull();
  });

  it('with two runs at once, killing one leaves the other counted', async () => {
    const { stateRoot } = await project();
    const first = sleeper();
    const second = sleeper();
    const secondStarted = '2026-12-20T09:00:00.000Z';
    writeGraphRun(stateRoot, 'run-first', first.pid);
    writeGraphRun(stateRoot, 'run-second', second.pid, true, secondStarted);
    first.kill();
    await first.exited;
    expect(await activeUnattendedRun(stateRoot, 'sess-1')).toEqual({ mode: 'graph', startedAt: secondStarted });
    second.kill();
    await second.exited;
    expect(await activeUnattendedRun(stateRoot, 'sess-1')).toBeNull();
  });

  it('a run that cleared its active flag never counts, even with a live pid', async () => {
    const { stateRoot } = await project();
    writeGraphRun(stateRoot, 'run-done', process.pid, false);
    expect(await activeUnattendedRun(stateRoot, 'sess-1')).toBeNull();
  });
});

describe('run limit file: applies only to the active run it was set for', () => {
  const started = '2026-12-01T00:00:00.000Z';

  it('applies to the active run of the same mode', async () => {
    const { stateRoot } = await project();
    writeRalph(stateRoot, started);
    writeJson(join(stateRoot, 'state', 'run-limit.json'), { usd: 0.2, mode: 'ralph', session_id: null, started_at: now() });
    const limits = await runLimitsOf({}, stateRoot, 'sess-1');
    expect(limits.usdBudget).toBe(0.2);
    expect(limits.enforce).toBe('hard');
  });

  it('is ignored for another mode of the same run', async () => {
    const { stateRoot } = await project();
    writeRalph(stateRoot, started);
    writeJson(join(stateRoot, 'state', 'run-limit.json'), { usd: 0.2, mode: 'autopilot', session_id: null, started_at: now() });
    expect((await runLimitsOf({}, stateRoot, 'sess-1')).usdBudget).toBeNull();
  });

  it('is ignored in another session', async () => {
    const { stateRoot } = await project();
    writeRalph(stateRoot, started);
    writeJson(join(stateRoot, 'state', 'run-limit.json'), { usd: 0.2, mode: 'ralph', session_id: 'sess-2', started_at: now() });
    expect((await runLimitsOf({}, stateRoot, 'sess-1')).usdBudget).toBeNull();
  });

  it('is ignored once the run has finished', async () => {
    const { stateRoot } = await project();
    writeRalph(stateRoot, started, false);
    writeJson(join(stateRoot, 'state', 'run-limit.json'), { usd: 0.2, mode: 'ralph', session_id: null, started_at: now() });
    expect((await runLimitsOf({}, stateRoot, 'sess-1')).usdBudget).toBeNull();
  });

  it('is ignored when it was set before the start of a later run of the same mode', async () => {
    const { stateRoot } = await project();
    writeRalph(stateRoot, started);
    writeJson(join(stateRoot, 'state', 'run-limit.json'), { usd: 0.2, mode: 'ralph', session_id: null, started_at: '2026-11-01T00:00:00.000Z' });
    expect((await runLimitsOf({}, stateRoot, 'sess-1')).usdBudget).toBeNull();
  });

  it('keeps an explicit OMC_BUDGET_ENFORCE over the hard default of a run limit file', async () => {
    const { stateRoot } = await project();
    writeRalph(stateRoot, started);
    writeJson(join(stateRoot, 'state', 'run-limit.json'), { usd: 0.2, mode: 'ralph', session_id: null, started_at: now() });
    expect((await runLimitsOf({ OMC_BUDGET_ENFORCE: 'off' }, stateRoot, 'sess-1')).enforce).toBe('off');
  });

  it('accepts a file set shortly before the run start (the skill may set it first)', () => {
    const file = { usd: 1, mode: 'ralph', session_id: null, started_at: '2026-12-01T00:05:00.000Z' };
    const run = { mode: 'ralph', startedAt: '2026-12-01T00:10:00.000Z' };
    expect(runLimitFileApplies(file, run, 'sess-1')).toBe(true);
    expect(runLimitFileApplies({ ...file, started_at: '2026-11-30T23:59:00.000Z' }, run, 'sess-1')).toBe(false);
  });
});

describe('Stop: at the limit one block per run, shared by the Stop hooks', () => {
  it('blocks once in 40 consecutive Stops at 150% of the token limit', async () => {
    const { dir, stateRoot } = await project();
    writeRalph(stateRoot, '2026-12-01T00:00:00.000Z');
    const transcript = join(dir, 'transcript.jsonl');
    writeFileSync(
      transcript,
      `${JSON.stringify({ type: 'assistant', timestamp: now(), message: { id: 'm-1', model: 'm-x', usage: { input_tokens: 1500, output_tokens: 0 } } })}\n`,
    );
    const payload = JSON.stringify({ cwd: dir, session_id: 'sess-stop', transcript_path: transcript, hook_event_name: 'Stop' });
    const env = {
      ...process.env,
      CLAUDE_CONFIG_DIR: claudeConfig,
      OMC_BUDGET_ENFORCE: 'hard',
      OMC_RUN_BUDGET_TOKENS: '1000',
      OMC_RUN_BUDGET_USD: '',
    };
    let blocks = 0;
    for (let i = 0; i < 40; i += 1) {
      const persistent = spawnSync(process.execPath, [join(root, 'scripts', 'persistent-mode.mjs')], { input: payload, env, encoding: 'utf8' });
      const guard = spawnSync(process.execPath, [join(root, 'scripts', 'budget-guard.mjs')], { input: payload, env, encoding: 'utf8' });
      if (persistent.stdout.includes('"decision":"block"')) blocks += 1;
      if (guard.status === 2) blocks += 1;
    }
    expect(blocks).toBe(1);
  }, 120_000);
});

describe('omc budget usd: the amount is per run', () => {
  it('writes the limit for the active run and removes it at 0', async () => {
    const { stateRoot } = await project();
    writeRalph(stateRoot, '2026-12-01T00:00:00.000Z');
    const record = setRunCostLimit('5', stateRoot);
    expect(record.usd).toBe(5);
    expect(record.mode).toBe('ralph');
    const path = join(stateRoot, 'state', 'run-limit.json');
    expect(JSON.parse(readFileSync(path, 'utf8')).usd).toBe(5);
    setRunCostLimit('0', stateRoot);
    expect(existsSync(path)).toBe(false);
  });

  it('accepts only a decimal amount', async () => {
    const { stateRoot } = await project();
    writeRalph(stateRoot, '2026-12-01T00:00:00.000Z');
    expect(() => setRunCostLimit('0x10', stateRoot)).toThrow();
    expect(() => setRunCostLimit('', stateRoot)).toThrow();
    expect(() => setRunCostLimit('-5', stateRoot)).toThrow();
  });

  it('refuses when no unattended run is active', async () => {
    const { stateRoot } = await project();
    expect(() => setRunCostLimit('5', stateRoot)).toThrow('no active unattended run');
  });

  it('says so when the environment sets a different amount or a different enforcement', async () => {
    const { stateRoot } = await project();
    writeRalph(stateRoot, '2026-12-01T00:00:00.000Z');
    const saved = { usd: process.env.OMC_RUN_BUDGET_USD, enforce: process.env.OMC_BUDGET_ENFORCE };
    process.env.OMC_RUN_BUDGET_USD = '2';
    process.env.OMC_BUDGET_ENFORCE = 'off';
    try {
      const record = setRunCostLimit('5', stateRoot) as { notes: string[] };
      expect(record.notes).toHaveLength(2);
    } finally {
      for (const [name, value] of [['OMC_RUN_BUDGET_USD', saved.usd], ['OMC_BUDGET_ENFORCE', saved.enforce]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
