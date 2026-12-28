import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { setRunCostLimit } from '../../src/cli/commands/budget.js';
import { runLimitFileApplies, runLimitsOf } from '../../scripts/lib/run-budget.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { activeUnattendedRun, unattendedRuns } from '../../scripts/lib/unattended-mode.mjs';

const root = process.cwd();
const fixtures: string[] = [];
// An empty Claude config dir, so a developer's own settings never reach these runs.
const claudeConfig = mkdtempSync(join(tmpdir(), 'omc-run-limit-config-'));
fixtures.push(claudeConfig);
// Preloaded into each hook process (NODE_OPTIONS): Date.now() moves by PROBE_OFFSET_MS, so a call made hours later sees the run as it would then.
const clockFile = join(claudeConfig, 'clock.mjs');
writeFileSync(clockFile, 'const offset = Number(process.env.PROBE_OFFSET_MS || 0);\nconst real = Date.now.bind(Date);\nDate.now = () => real() + offset;\n');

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

const HOUR_MS = 60 * 60 * 1000;
const agoIso = (ms: number): string => new Date(Date.now() - ms).toISOString();

// A session's mode state, as the session writes it (scoped under state/sessions/<id>).
function writeSession(stateRoot: string, sessionId: string, mode: string, stamp: string): void {
  writeJson(join(stateRoot, 'state', 'sessions', sessionId, `${mode}-state.json`), {
    active: true,
    session_id: sessionId,
    started_at: stamp,
    updated_at: stamp,
    last_checked_at: stamp,
  });
}

function writeMode(stateRoot: string, mode: string, startedAt: string): void {
  writeJson(join(stateRoot, 'state', `${mode}-state.json`), { active: true, started_at: startedAt, updated_at: now() });
}

function transcriptWith(dir: string, tokens: number): string {
  const transcript = join(dir, 'transcript.jsonl');
  writeFileSync(
    transcript,
    `${JSON.stringify({ type: 'assistant', timestamp: now(), message: { id: `m-${tokens}`, model: 'm-x', usage: { input_tokens: tokens, output_tokens: 0 } } })}\n`,
  );
  return transcript;
}

// The environment of a hook process: token limit 1000, hard enforcement, and Date.now moved by offsetMs.
function hookEnv(offsetMs: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAUDE_CONFIG_DIR: claudeConfig,
    OMC_BUDGET_ENFORCE: 'hard',
    OMC_RUN_BUDGET_TOKENS: '1000',
    OMC_RUN_BUDGET_USD: '',
    NODE_OPTIONS: `--import ${pathToFileURL(clockFile).href}`,
    PROBE_OFFSET_MS: String(offsetMs),
  };
}

// One PreToolUse call through the real budget gate hook, token limit 1000. Returns the permission decision, or null when it passes.
function gateCall(dir: string, sessionId: string, transcript: string, offsetMs = 0): string | null {
  const payload = JSON.stringify({
    cwd: dir,
    session_id: sessionId,
    transcript_path: transcript,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
  });
  const out = spawnSync(process.execPath, [join(root, 'scripts', 'budget-gate.mjs')], { input: payload, env: hookEnv(offsetMs), encoding: 'utf8' });
  const text = out.stdout.trim();
  return text === '' ? null : (JSON.parse(text).hookSpecificOutput?.permissionDecision ?? null);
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
    const record = setRunCostLimit('5', stateRoot, null);
    expect(record.usd).toBe(5);
    expect(record.mode).toBe('ralph');
    const path = join(stateRoot, 'state', 'run-limit.json');
    expect(JSON.parse(readFileSync(path, 'utf8')).usd).toBe(5);
    setRunCostLimit('0', stateRoot, null);
    expect(existsSync(path)).toBe(false);
  });

  it('accepts only a decimal amount', async () => {
    const { stateRoot } = await project();
    writeRalph(stateRoot, '2026-12-01T00:00:00.000Z');
    expect(() => setRunCostLimit('0x10', stateRoot, null)).toThrow();
    expect(() => setRunCostLimit('', stateRoot, null)).toThrow();
    expect(() => setRunCostLimit('-5', stateRoot, null)).toThrow();
  });

  it('refuses when no unattended run is active', async () => {
    const { stateRoot } = await project();
    expect(() => setRunCostLimit('5', stateRoot, null)).toThrow('no active unattended run');
  });

  it('says so when the environment sets a different amount or a different enforcement', async () => {
    const { stateRoot } = await project();
    writeRalph(stateRoot, '2026-12-01T00:00:00.000Z');
    const saved = { usd: process.env.OMC_RUN_BUDGET_USD, enforce: process.env.OMC_BUDGET_ENFORCE };
    process.env.OMC_RUN_BUDGET_USD = '2';
    process.env.OMC_BUDGET_ENFORCE = 'off';
    try {
      const record = setRunCostLimit('5', stateRoot, null) as { notes: string[] };
      expect(record.notes).toHaveLength(2);
    } finally {
      for (const [name, value] of [['OMC_RUN_BUDGET_USD', saved.usd], ['OMC_BUDGET_ENFORCE', saved.enforce]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe('a tool call keeps its session run live, the run of another session never blocks', () => {
  const STEP = 30 * 60 * 1000;

  function stopCall(dir: string, sessionId: string, transcript: string, offsetMs = 0): string {
    const payload = JSON.stringify({ cwd: dir, session_id: sessionId, transcript_path: transcript, hook_event_name: 'Stop' });
    const out = spawnSync(process.execPath, [join(root, 'scripts', 'budget-guard.mjs')], { input: payload, env: hookEnv(offsetMs), encoding: 'utf8' });
    return out.status === 2 ? 'block' : 'pass';
  }

  function promptCall(dir: string, sessionId: string, offsetMs: number): void {
    const payload = JSON.stringify({ cwd: dir, session_id: sessionId, prompt: 'status check', hook_event_name: 'UserPromptSubmit' });
    spawnSync(process.execPath, [join(root, 'scripts', 'keyword-detector.mjs')], { input: payload, env: hookEnv(offsetMs), encoding: 'utf8' });
  }

  it('keeps denying through tool calls every 30 min for 5 h, with no state write', async () => {
    const { dir, stateRoot } = await project();
    writeSession(stateRoot, 'sess-busy', 'ralph', now());
    const tx = transcriptWith(dir, 1500);
    const decisions = Array.from({ length: 11 }, (_, i) => gateCall(dir, 'sess-busy', tx, i * STEP));
    expect(decisions).toEqual(Array(11).fill('deny'));
  });

  it('denies through the hook when autopilot runs beside ralph', async () => {
    const { dir, stateRoot } = await project();
    writeSession(stateRoot, 'sess-p', 'ralph', now());
    writeSession(stateRoot, 'sess-p', 'autopilot', now());
    expect(gateCall(dir, 'sess-p', transcriptWith(dir, 1500))).toBe('deny');
  });

  it('a stale run with no tool activity passes its tool calls and its Stop, for a 3 h and a 7 day state, own or without session_id', async () => {
    const cases: Array<[string, number, boolean]> = [
      ['own 3 h', 3 * HOUR_MS, true],
      ['own 7 days', 7 * 24 * HOUR_MS, true],
      ['no session_id 3 h', 3 * HOUR_MS, false],
      ['no session_id 7 days', 7 * 24 * HOUR_MS, false],
    ];
    for (const [label, age, ownSession] of cases) {
      const { dir, stateRoot } = await project();
      if (ownSession) writeSession(stateRoot, 'sess-s', 'ralph', agoIso(age));
      else writeJson(join(stateRoot, 'state', 'ralph-state.json'), { active: true, started_at: agoIso(age), updated_at: agoIso(age), last_checked_at: agoIso(age) });
      const tx = transcriptWith(dir, 1500);
      expect([gateCall(dir, 'sess-s', tx), gateCall(dir, 'sess-s', tx), gateCall(dir, 'sess-s', tx)], label).toEqual([null, null, null]);
      expect(stopCall(dir, 'sess-s', tx), label).toBe('pass');
    }
  });

  it('a new user prompt ends the turn: the run is then live by its own state only', async () => {
    const { dir, stateRoot } = await project();
    writeSession(stateRoot, 'sess-lt', 'ralph', now());
    const tx = transcriptWith(dir, 1500);
    const turn = Array.from({ length: 8 }, (_, i) => gateCall(dir, 'sess-lt', tx, i * STEP));
    expect(turn).toEqual(Array(8).fill('deny'));
    const fourHours = 4 * HOUR_MS;
    promptCall(dir, 'sess-lt', fourHours);
    expect(gateCall(dir, 'sess-lt', tx, fourHours)).toBeNull();
    expect(stopCall(dir, 'sess-lt', tx, fourHours)).toBe('pass');
  });

  it('counts spend from the fresh autopilot when an abandoned 7 day ralph of the same session is still on disk', async () => {
    const { dir, stateRoot } = await project();
    writeSession(stateRoot, 'sess-mix', 'ralph', agoIso(7 * 24 * HOUR_MS));
    writeSession(stateRoot, 'sess-mix', 'autopilot', now());
    const before = join(dir, 'before.jsonl');
    writeFileSync(before, `${JSON.stringify({ type: 'assistant', timestamp: agoIso(HOUR_MS), message: { id: 'old', model: 'm-x', usage: { input_tokens: 1500, output_tokens: 0 } } })}\n`);
    expect(gateCall(dir, 'sess-mix', before)).toBeNull();
    const after = join(dir, 'after.jsonl');
    writeFileSync(after, `${readFileSync(before, 'utf8')}${JSON.stringify({ type: 'assistant', timestamp: now(), message: { id: 'new', model: 'm-x', usage: { input_tokens: 1500, output_tokens: 0 } } })}\n`);
    expect(gateCall(dir, 'sess-mix', after)).toBe('deny');
  });

  it('a run of its own session that made no tool call and is 3 h stale is not live', async () => {
    const { stateRoot } = await project();
    writeSession(stateRoot, 'sess-idle', 'ralph', agoIso(3 * HOUR_MS));
    expect(unattendedRuns(stateRoot, 'sess-idle')).toEqual([]);
  });

  it('a run of another session abandoned 7 days ago does not block this session', async () => {
    const { dir, stateRoot } = await project();
    writeSession(stateRoot, 'sess-old', 'ralph', agoIso(7 * 24 * HOUR_MS));
    expect(gateCall(dir, 'sess-new', transcriptWith(dir, 1500))).toBeNull();
  });
});

describe('the run limit file follows its own mode beside other live modes', () => {
  for (const mode of ['autopilot', 'team']) {
    it(`applies to a ${mode} run while a ralph state is live beside it`, async () => {
      const { stateRoot } = await project();
      writeMode(stateRoot, 'ralph', '2026-12-01T00:00:00.000Z');
      writeMode(stateRoot, mode, '2026-12-01T00:00:00.000Z');
      writeJson(join(stateRoot, 'state', 'run-limit.json'), { usd: 0.2, mode, session_id: null, started_at: now() });
      const limits = await runLimitsOf({}, stateRoot, 'sess-1');
      expect(limits.usdBudget).toBe(0.2);
      expect(limits.run?.mode).toBe(mode);
    });
  }
});

describe('omc budget usd: the run it pins is a live one', () => {
  it('ignores a run abandoned 7 days ago and pins the live one', async () => {
    const { stateRoot } = await project();
    writeSession(stateRoot, 'sess-old', 'ralph', agoIso(7 * 24 * HOUR_MS));
    writeSession(stateRoot, 'sess-new', 'autopilot', now());
    expect(setRunCostLimit('5', stateRoot, null)).toMatchObject({ mode: 'autopilot', session_id: 'sess-new' });
  });

  it('with the session id known, pins that session even when another one is live', async () => {
    const { stateRoot } = await project();
    writeSession(stateRoot, 'sess-a', 'ralph', now());
    writeSession(stateRoot, 'sess-b', 'ralph', now());
    expect(setRunCostLimit('5', stateRoot, 'sess-b')).toMatchObject({ mode: 'ralph', session_id: 'sess-b' });
  });

  it('with two live runs and no session id, errors and lists both', async () => {
    const { stateRoot } = await project();
    writeSession(stateRoot, 'sess-a', 'ralph', now());
    writeSession(stateRoot, 'sess-b', 'team', now());
    let message = '';
    try {
      setRunCostLimit('5', stateRoot, null);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('2 live unattended runs');
    expect(message).toContain('sess-a');
    expect(message).toContain('sess-b');
  });

  it('a stale run is not pinned, even after a tool call of its session through the hook', async () => {
    const { dir, stateRoot } = await project();
    writeSession(stateRoot, 'sess-busy', 'ralph', agoIso(3 * HOUR_MS));
    expect(gateCall(dir, 'sess-busy', transcriptWith(dir, 1500))).toBeNull();
    expect(() => setRunCostLimit('5', stateRoot, 'sess-busy')).toThrow('no active unattended run in session sess-busy');
  });
});
