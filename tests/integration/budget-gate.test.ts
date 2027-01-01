import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { writeBudgetPlan } from '../../scripts/lib/budget-plan.mjs';
import { stopVerdict } from '../../scripts/lib/run-budget.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { callSignature } from '../../scripts/tool-loop-warning.mjs';

const root = process.cwd();
const script = join(root, 'scripts', 'budget-gate.mjs');
const fixtures: string[] = [];
const SESSION = 'sess-gate-1';
// An empty Claude config dir: the hook reads the settings env block from it, so a developer's own settings never leak into the runs.
const claudeConfig = mkdtempSync(join(tmpdir(), 'omc-budget-config-'));
fixtures.push(claudeConfig);

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  dir: string;
  transcript: string;
}

// A git repo with an active ralph state and a transcript whose assistant messages carry the given input tokens.
function makeFixture(inputTokens: number[]): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'omc-budget-gate-'));
  fixtures.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  const statePath = join(dir, '.omc', 'state', 'ralph-state.json');
  mkdirSync(join(statePath, '..'), { recursive: true });
  // The run started before the transcript rows, and was touched now: a live run for the spend counted from its start.
  writeFileSync(statePath, JSON.stringify({ active: true, started_at: '2026-12-01T00:00:00.000Z', updated_at: new Date().toISOString() }));
  const transcript = join(dir, 'transcript.jsonl');
  const lines = inputTokens.map((input, i) => JSON.stringify({
    type: 'assistant',
    timestamp: new Date(Date.UTC(2026, 11, 18, 10, 0, i)).toISOString(),
    message: { id: `msg-${i}`, model: 'm-x', usage: { input_tokens: input, output_tokens: 0 } },
  }));
  writeFileSync(transcript, `${lines.join('\n')}\n`);
  return { dir, transcript };
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runHook(payload: Record<string, unknown>, env: Record<string, string>): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [script], {
      cwd: root,
      env: { ...process.env, CLAUDE_CONFIG_DIR: claudeConfig, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

function base(fx: Fixture, extra: Record<string, unknown>): Record<string, unknown> {
  return { cwd: fx.dir, session_id: SESSION, transcript_path: fx.transcript, ...extra };
}

function decisionOf(stdout: string): { permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string } {
  if (!stdout.trim()) return {};
  return JSON.parse(stdout).hookSpecificOutput;
}

const HARD = { OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_TOKENS: '1000' };

describe('budget-gate hook: hard token budget', () => {
  it('denies a Bash call at 100% with a reason under 400 bytes', async () => {
    const fx = makeFixture([1200]);
    const result = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), HARD);
    const decision = decisionOf(result.stdout);
    expect(decision.permissionDecision).toBe('deny');
    expect(decision.permissionDecisionReason).toContain('Run budget exhausted');
    expect(Buffer.byteLength(decision.permissionDecisionReason ?? '', 'utf8')).toBeLessThanOrEqual(400);
  });

  it('lets Read through at 100%', async () => {
    const fx = makeFixture([1200]);
    const result = await runHook(base(fx, { tool_name: 'Read', tool_input: { file_path: 'a.md' } }), HARD);
    expect(result.stdout.trim()).toBe('');
  });

  it('lets a Write of the budget report through and denies any other Write', async () => {
    const fx = makeFixture([1200]);
    const report = await runHook(base(fx, { tool_name: 'Write', tool_input: { file_path: join(fx.dir, '.omc', 'state', 'budget-report.md') } }), HARD);
    expect(report.stdout.trim()).toBe('');
    const other = await runHook(base(fx, { tool_name: 'Write', tool_input: { file_path: join(fx.dir, 'notes.md') } }), HARD);
    expect(decisionOf(other.stdout).permissionDecision).toBe('deny');
  });

  it('adds one additionalContext at 90% and nothing on the next call', async () => {
    const fx = makeFixture([950]);
    const payload = base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    const first = decisionOf((await runHook(payload, HARD)).stdout);
    expect(first.additionalContext).toContain('95%');
    const second = await runHook(payload, HARD);
    expect(second.stdout.trim()).toBe('');
  });

  it('only logs in shadow mode', async () => {
    const fx = makeFixture([1200]);
    const result = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), { OMC_BUDGET_ENFORCE: 'shadow', OMC_RUN_BUDGET_TOKENS: '1000' });
    expect(result.stdout.trim()).toBe('');
    const log = readFileSync(join(fx.dir, '.omc', 'state', 'enforcement', 'shadow.jsonl'), 'utf8');
    expect(log).toContain('"rule":"budget-deny"');
  });

  it('does nothing without an active unattended mode', async () => {
    const fx = makeFixture([1200]);
    writeFileSync(join(fx.dir, '.omc', 'state', 'ralph-state.json'), JSON.stringify({ active: false }));
    const result = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), HARD);
    expect(result.stdout.trim()).toBe('');
  });
  it('keeps the report path whole under OMC_STATE_DIR when a USD note follows it', async () => {
    const fx = makeFixture([1200]);
    const customDir = join(fx.dir, 'd'.repeat(150));
    const env = { ...HARD, OMC_RUN_BUDGET_USD: '0.5', OMC_PRICING_FILE: join(fx.dir, 'missing.json'), OMC_STATE_DIR: customDir };
    // Under OMC_STATE_DIR the hook reads the unattended mode from the centralized root, not from <fixture>/.omc,
    // so the active ralph state must be written there; otherwise the hook allows the call and prints no reason.
    vi.stubEnv('OMC_STATE_DIR', customDir);
    const central = await resolveOmcStateRoot(fx.dir);
    vi.unstubAllEnvs();
    mkdirSync(join(central, 'state'), { recursive: true });
    writeFileSync(join(central, 'state', 'ralph-state.json'), JSON.stringify({ active: true }));
    const result = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), env);
    const reason = decisionOf(result.stdout).permissionDecisionReason ?? '';
    expect(Buffer.byteLength(reason, 'utf8')).toBeLessThanOrEqual(400);
    const reportPath = /Write the budget report to (\S+budget-report\.md) and stop/.exec(reason)?.[1] ?? '';
    expect(reportPath.startsWith(customDir)).toBe(true);
    const write = await runHook(base(fx, { tool_name: 'Write', tool_input: { file_path: reportPath } }), env);
    expect(write.stdout.trim()).toBe('');
  });
});

describe('budget-gate hook: budget plan from a subdirectory', () => {
  it('denies a call from a subdirectory under the plan written at the project root', async () => {
    const fx = makeFixture([]);
    const sub = join(fx.dir, 'pkg', 'api');
    mkdirSync(sub, { recursive: true });
    writeBudgetPlan(join(fx.dir, '.omc'), { total: 1000, goals: {}, paused: true });
    const result = await runHook(base(fx, { cwd: sub, tool_name: 'Bash', tool_input: { command: 'ls' } }), { OMC_BUDGET_ENFORCE: 'hard' });
    const decision = decisionOf(result.stdout);
    expect(decision.permissionDecision).toBe('deny');
    expect(decision.permissionDecisionReason).toContain('Budget plan');
  });
});

describe('budget-gate hook: spend of the whole session', () => {
  it('denies at 100% when the spend is in a subagent transcript', async () => {
    const fx = makeFixture([]);
    const subagents = join(fx.dir, 'transcript', 'subagents');
    mkdirSync(subagents, { recursive: true });
    writeFileSync(join(subagents, 'agent-a1.jsonl'), `${JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T10:00:00.000Z', message: { id: 'sub-1', model: 'm-x', usage: { input_tokens: 1200, output_tokens: 0 } } })}\n`);
    const result = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), HARD);
    expect(decisionOf(result.stdout).permissionDecision).toBe('deny');
  });

  it('enforces the USD limit past a <synthetic> row with no tokens', async () => {
    const fx = makeFixture([]);
    const prices = join(fx.dir, 'prices.json');
    writeFileSync(prices, JSON.stringify({ 'm-x': { input: 1000 } }));
    writeFileSync(fx.transcript, `${[
      JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T10:00:00.000Z', message: { id: 'syn-1', model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } } }),
      JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T10:00:01.000Z', message: { id: 'p-1', model: 'm-x', usage: { input_tokens: 1000, output_tokens: 0 } } }),
    ].join('\n')}\n`);
    const result = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), { OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_USD: '0.5', OMC_PRICING_FILE: prices });
    expect(decisionOf(result.stdout).permissionDecision).toBe('deny');
  });

  it('logs a lower-bound USD note for a model without a price, and denies with the pricing fix when the pricing file is broken', async () => {
    const fx = makeFixture([]);
    writeFileSync(fx.transcript, `${JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T10:00:00.000Z', message: { id: 'u-1', model: 'm-unknown', usage: { input_tokens: 1200, output_tokens: 0 } } })}\n`);
    const unpriced = await runHook(base(fx, { tool_name: 'Read', tool_input: { file_path: 'a.md' } }), { OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_USD: '0.5', OMC_PRICING_FILE: join(fx.dir, 'missing.json') });
    expect(unpriced.code).toBe(0);
    const log = readFileSync(join(fx.dir, '.omc', 'state', 'enforcement', 'shadow.jsonl'), 'utf8');
    expect(log).toContain('pricing file unreadable');
    const tokens = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), { OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_TOKENS: '1000', OMC_RUN_BUDGET_USD: '0.5', OMC_PRICING_FILE: join(fx.dir, 'missing.json') });
    expect(decisionOf(tokens.stdout).permissionDecision).toBe('deny');
    expect(decisionOf(tokens.stdout).permissionDecisionReason).toContain('fix OMC_PRICING_FILE');
  });
  it('states the USD lower bound when a model has no price and the pricing file is valid', async () => {
    const fx = makeFixture([]);
    const prices = join(fx.dir, 'prices.json');
    writeFileSync(prices, JSON.stringify({ 'm-x': { input: 1000 } }));
    writeFileSync(fx.transcript, `${JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T10:00:00.000Z', message: { id: 'u-1', model: 'm-unknown', usage: { input_tokens: 1200, output_tokens: 0 } } })}\n`);
    await runHook(base(fx, { tool_name: 'Read', tool_input: { file_path: 'a.md' } }), { OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_USD: '0.5', OMC_PRICING_FILE: prices });
    const log = readFileSync(join(fx.dir, '.omc', 'state', 'enforcement', 'shadow.jsonl'), 'utf8');
    expect(log).toContain('no price for m-unknown; USD is a lower bound');
  });

  it('logs the USD note once per session, not on every call', async () => {
    const fx = makeFixture([]);
    const prices = join(fx.dir, 'prices.json');
    writeFileSync(prices, JSON.stringify({ 'm-x': { input: 1000 } }));
    writeFileSync(fx.transcript, `${JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T10:00:00.000Z', message: { id: 'u-1', model: 'm-unknown', usage: { input_tokens: 1200, output_tokens: 0 } } })}\n`);
    const payload = base(fx, { tool_name: 'Read', tool_input: { file_path: 'a.md' } });
    const env = { OMC_BUDGET_ENFORCE: 'shadow', OMC_RUN_BUDGET_USD: '0.5', OMC_PRICING_FILE: prices };
    await runHook(payload, env);
    await runHook(payload, env);
    const log = readFileSync(join(fx.dir, '.omc', 'state', 'enforcement', 'shadow.jsonl'), 'utf8');
    expect(log.split('\n').filter((line) => line.includes('"rule":"budget-usd"'))).toHaveLength(1);
  });
});

describe('budget-gate hook: subagent step limit', () => {
  it('denies the call after N calls of the same agent only', async () => {
    const fx = makeFixture([]);
    const env = { OMC_AGENT_MAX_STEPS: '3' };
    const call = (agent: string) => runHook(base(fx, { tool_name: 'Bash', tool_input: { command: `echo ${agent}` }, agent_id: agent }), env);
    for (let i = 0; i < 3; i += 1) expect((await call('a1')).stdout.trim()).toBe('');
    expect(decisionOf((await call('a1')).stdout).permissionDecision).toBe('deny');
    expect((await call('a2')).stdout.trim()).toBe('');
    const main = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), env);
    expect(main.stdout.trim()).toBe('');
  });
});

describe('budget-gate hook: repeated call action', () => {
  function loopState(fx: Fixture, loopCount: number, command: string): void {
    const dir = join(fx.dir, '.omc', 'state', 'sessions', SESSION);
    mkdirSync(dir, { recursive: true });
    const signature = callSignature('Bash', { command });
    writeFileSync(join(dir, 'tool-loop-main.json'), JSON.stringify({
      loopPair: 'x',
      loopTool: 'Bash',
      loopCount,
      sequence: [{ s: signature, t: 'Bash' }],
      cyclePeriod: null,
      calls: loopCount,
    }));
  }

  it('denies the repeated call with OMC_LOOP_ACTION=deny and leaves other calls alone', async () => {
    const fx = makeFixture([]);
    loopState(fx, 3, 'ls');
    const env = { OMC_LOOP_ACTION: 'deny' };
    const repeated = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), env);
    expect(decisionOf(repeated.stdout).permissionDecision).toBe('deny');
    const other = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'pwd' } }), env);
    expect(other.stdout.trim()).toBe('');
  });

  it('asks with OMC_LOOP_ACTION=ask', async () => {
    const fx = makeFixture([]);
    loopState(fx, 3, 'ls');
    const result = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), { OMC_LOOP_ACTION: 'ask' });
    expect(decisionOf(result.stdout).permissionDecision).toBe('ask');
    expect(existsSync(join(fx.dir, '.omc', 'state', 'sessions', SESSION, 'tool-loop-main.json'))).toBe(true);
  });

  it('denies, never asks, a repeated call once the budget is exhausted', async () => {
    const fx = makeFixture([1200]);
    loopState(fx, 3, 'ls');
    const result = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), { ...HARD, OMC_LOOP_ACTION: 'ask' });
    expect(decisionOf(result.stdout).permissionDecision).toBe('deny');
  });
});

describe('budget-gate hook: OMC_BUDGET_ENFORCE=off turns off only the budget judgment', () => {
  const OFF = { OMC_BUDGET_ENFORCE: 'off', OMC_RUN_BUDGET_TOKENS: '1000' };

  function writeLoop(fx: Fixture, command: string): void {
    const dir = join(fx.dir, '.omc', 'state', 'sessions', SESSION);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'tool-loop-main.json'), JSON.stringify({
      loopPair: 'x',
      loopTool: 'Bash',
      loopCount: 3,
      sequence: [{ s: callSignature('Bash', { command }), t: 'Bash' }],
      cyclePeriod: null,
      calls: 3,
    }));
  }

  it('still denies a subagent call past its step limit, and passes the main session over the token limit', async () => {
    const fx = makeFixture([1200]);
    const env = { ...OFF, OMC_AGENT_MAX_STEPS: '2' };
    const call = (agent: string) => runHook(base(fx, { tool_name: 'Bash', tool_input: { command: `echo ${agent}` }, agent_id: agent }), env);
    expect((await call('a1')).stdout.trim()).toBe('');
    expect((await call('a1')).stdout.trim()).toBe('');
    expect(decisionOf((await call('a1')).stdout).permissionDecision).toBe('deny');
    const main = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), env);
    expect(main.stdout.trim()).toBe('');
  });

  it('still denies a repeated call with OMC_LOOP_ACTION=deny, and leaves the others alone', async () => {
    const fx = makeFixture([1200]);
    writeLoop(fx, 'ls');
    const env = { ...OFF, OMC_LOOP_ACTION: 'deny' };
    const repeated = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), env);
    expect(decisionOf(repeated.stdout).permissionDecision).toBe('deny');
    const other = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'pwd' } }), env);
    expect(other.stdout.trim()).toBe('');
  });

  it('passes a call over the token limit with nothing else set, reading no input', async () => {
    const fx = makeFixture([1200]);
    expect((await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), OFF)).stdout.trim()).toBe('');
  });

  it('passes a call over the run limit from the env and from the run limit file, while hard still denies the file', async () => {
    const fx = makeFixture([]);
    priced(fx, 'claude-sonnet-4-5', 1500);
    const env = { OMC_BUDGET_ENFORCE: 'off', OMC_RUN_BUDGET_USD: '0.001' };
    expect((await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), env)).stdout.trim()).toBe('');
    // Set after the run start and before the priced row, so the row counts.
    writeFileSync(join(fx.dir, '.omc', 'state', 'run-limit.json'), JSON.stringify({ usd: 0.001, mode: 'ralph', session_id: null, started_at: '2026-12-02T00:00:00.000Z' }));
    expect((await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), { OMC_BUDGET_ENFORCE: 'off' })).stdout.trim()).toBe('');
    const hard = await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), {});
    expect(decisionOf(hard.stdout).permissionDecision).toBe('deny');
  });

  it('writes no tool activity record under off, and writes one under hard', async () => {
    const fx = makeFixture([]);
    const activity = join(fx.dir, '.omc', 'state', 'sessions', SESSION, 'tool-activity.json');
    await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), { OMC_BUDGET_ENFORCE: 'off', OMC_AGENT_MAX_STEPS: '5' });
    expect(existsSync(activity)).toBe(false);
    await runHook(base(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }), { OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_TOKENS: '1000' });
    expect(existsSync(activity)).toBe(true);
  });
});

// One assistant message of the given model and input tokens, as the only row of the session.
function priced(fx: Fixture, model: string, inputTokens: number): void {
  writeFileSync(fx.transcript, `${JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T10:00:00.000Z', message: { id: 'p-1', model, usage: { input_tokens: inputTokens, output_tokens: 0 } } })}\n`);
}

describe('budget-gate hook: run cost limit in USD', () => {
  const USD = { OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_USD: '0.20' };
  const bash = { tool_name: 'Bash', tool_input: { command: 'ls' } };

  it('prices an Anthropic model from the bundled table when OMC_PRICING_FILE is not set', async () => {
    const fx = makeFixture([]);
    priced(fx, 'claude-opus-4-8-20260528', 1_000_000);
    const result = await runHook(base(fx, bash), USD);
    expect(decisionOf(result.stdout).permissionDecision).toBe('deny');
    const log = readFileSync(join(fx.dir, '.omc', 'state', 'enforcement', 'shadow.jsonl'), 'utf8');
    expect(log).toContain('5.0000 USD/0.2 (2500%)');
  });

  it('warns at 90% with a systemMessage for the user and additionalContext for the model', async () => {
    const fx = makeFixture([]);
    priced(fx, 'claude-opus-4-8', 38_000);
    const result = await runHook(base(fx, bash), USD);
    expect(JSON.parse(result.stdout).systemMessage).toContain('95%');
    expect(decisionOf(result.stdout).additionalContext).toContain('95%');
  });

  it('at 100% denies tools, and under .omc/state lets only the budget report through', async () => {
    const fx = makeFixture([]);
    priced(fx, 'claude-opus-4-8', 40_000);
    expect(decisionOf((await runHook(base(fx, bash), USD)).stdout).permissionDecision).toBe('deny');
    const state = join(fx.dir, '.omc', 'state');
    const report = await runHook(base(fx, { tool_name: 'Write', tool_input: { file_path: join(state, 'budget-report.md') } }), USD);
    expect(report.stdout.trim()).toBe('');
    const notes = await runHook(base(fx, { tool_name: 'Edit', tool_input: { file_path: join(state, 'notes.md') } }), USD);
    expect(decisionOf(notes.stdout).permissionDecision).toBe('deny');
    const mode = await runHook(base(fx, { tool_name: 'Write', tool_input: { file_path: join(state, 'ralph-state.json') } }), USD);
    expect(decisionOf(mode.stdout).permissionDecision).toBe('deny');
    const outside = await runHook(base(fx, { tool_name: 'Write', tool_input: { file_path: join(fx.dir, 'notes.md') } }), USD);
    expect(decisionOf(outside.stdout).permissionDecision).toBe('deny');
  });

  it('at 100% denies Write and Edit of the budget files and of the run state, and a new started_at through state_write', async () => {
    const fx = makeFixture([]);
    priced(fx, 'claude-opus-4-8', 40_000);
    const omc = join(fx.dir, '.omc');
    const state = join(omc, 'state');
    const denied = [
      { tool_name: 'Write', tool_input: { file_path: join(state, 'run-limit.json') } },
      { tool_name: 'Write', tool_input: { file_path: join(omc, 'usage', `${SESSION}.jsonl`) } },
      { tool_name: 'Write', tool_input: { file_path: join(omc, 'usage', `${SESSION}.cursor.json`) } },
      { tool_name: 'Write', tool_input: { file_path: join(state, 'budget-gate', `${SESSION}.json`) } },
      { tool_name: 'Edit', tool_input: { file_path: join(state, 'budget', 'plan.json') } },
      { tool_name: 'Write', tool_input: { file_path: join(state, 'RUN-LIMIT.json') } },
      { tool_name: 'Write', tool_input: { file_path: join(state, 'ralph-state.json') } },
      { tool_name: 'Write', tool_input: { file_path: join(state, 'sessions', SESSION, 'ralph-state.json') } },
      { tool_name: 'Write', tool_input: { file_path: join(state, 'sessions', SESSION, 'tool-activity.json') } },
      { tool_name: 'Write', tool_input: { file_path: join(state, 'graph-runs', 'r-1.json') } },
      { tool_name: 'Edit', tool_input: { file_path: join(state, 'notes.md') } },
      { tool_name: 'Write', tool_input: { file_path: join(fx.dir, 'prd.json') } },
      { tool_name: 'mcp__t__state_write', tool_input: { mode: 'ralph', session_id: SESSION, active: true, started_at: '2026-12-26T00:00:00.000Z' } },
    ];
    for (const call of denied) {
      const result = await runHook(base(fx, call), USD);
      expect(decisionOf(result.stdout).permissionDecision).toBe('deny');
    }
  });

  it('at 100% lets the budget report, a session prd.json and progress.txt, state_write with active false and state_clear through', async () => {
    const fx = makeFixture([]);
    priced(fx, 'claude-opus-4-8', 40_000);
    const state = join(fx.dir, '.omc', 'state');
    const allowed = [
      { tool_name: 'Write', tool_input: { file_path: join(state, 'budget-report.md') } },
      { tool_name: 'Write', tool_input: { file_path: join(state, 'sessions', SESSION, 'prd.json') } },
      { tool_name: 'Edit', tool_input: { file_path: join(state, 'sessions', SESSION, 'progress.txt') } },
      { tool_name: 'mcp__t__state_write', tool_input: { mode: 'autopilot', session_id: SESSION, active: false, state: { workflowRunId: 'run-1' } } },
      { tool_name: 'mcp__t__state_clear', tool_input: { mode: 'ralph', session_id: SESSION } },
    ];
    for (const call of allowed) {
      const result = await runHook(base(fx, call), USD);
      expect(result.stdout.trim()).toBe('');
    }
  });

  it('names a model without a price and denies at 100% when there is no token limit', async () => {
    const fx = makeFixture([]);
    priced(fx, 'm-unknown', 1200);
    const result = await runHook(base(fx, bash), USD);
    const reason = decisionOf(result.stdout).permissionDecisionReason ?? '';
    expect(decisionOf(result.stdout).permissionDecision).toBe('deny');
    expect(reason).toContain('no price for m-unknown');
    expect(reason).toContain('set OMC_RUN_BUDGET_TOKENS');
    expect(reason).not.toContain('omc budget usd');
  });

  it('applies the token limit to a model without a price', async () => {
    const fx = makeFixture([]);
    priced(fx, 'm-unknown', 1200);
    const result = await runHook(base(fx, bash), { ...USD, OMC_RUN_BUDGET_TOKENS: '1000' });
    expect(decisionOf(result.stdout).permissionDecisionReason).toContain('Run budget exhausted (120%)');
  });

  it('denies on the USD limit when the price file is broken, though the token limit is not reached', async () => {
    const fx = makeFixture([]);
    priced(fx, 'claude-opus-4-8', 1200);
    const result = await runHook(base(fx, bash), { ...USD, OMC_RUN_BUDGET_TOKENS: '100000', OMC_PRICING_FILE: join(fx.dir, 'missing.json') });
    const decision = decisionOf(result.stdout);
    expect(decision.permissionDecision).toBe('deny');
    expect(decision.permissionDecisionReason).toContain('pricing file unreadable');
    expect(decision.permissionDecisionReason).toContain('fix OMC_PRICING_FILE');
    expect(decision.permissionDecisionReason).not.toContain('omc budget usd');
  });

  it('names the pricing file, not a raised limit, when the USD limit is the only limit and the pricing file is broken', async () => {
    const fx = makeFixture([]);
    priced(fx, 'claude-opus-4-8', 1200);
    const result = await runHook(base(fx, bash), { ...USD, OMC_PRICING_FILE: join(fx.dir, 'missing.json') });
    const reason = decisionOf(result.stdout).permissionDecisionReason ?? '';
    expect(decisionOf(result.stdout).permissionDecision).toBe('deny');
    expect(reason).toContain('fix OMC_PRICING_FILE');
    expect(reason).not.toContain('OMC_RUN_BUDGET_TOKENS');
    expect(reason).not.toContain('omc budget usd');
  });

  it('keeps a model without a price as a lower bound while the token limit stands', async () => {
    const fx = makeFixture([]);
    priced(fx, 'm-unknown', 1200);
    const result = await runHook(base(fx, bash), { ...USD, OMC_RUN_BUDGET_TOKENS: '100000' });
    expect(result.stdout.trim()).toBe('');
  });

  it('counts a graph run as an unattended mode', async () => {
    const fx = makeFixture([1200]);
    writeFileSync(join(fx.dir, '.omc', 'state', 'ralph-state.json'), JSON.stringify({ active: false }));
    mkdirSync(join(fx.dir, '.omc', 'state', 'graph-runs'), { recursive: true });
    writeFileSync(join(fx.dir, '.omc', 'state', 'graph-runs', 'r-1.json'), JSON.stringify({ active: true, run_id: 'r-1', pid: process.pid, started_at: '2026-12-01T00:00:00.000Z' }));
    const result = await runHook(base(fx, bash), { OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_TOKENS: '1000' });
    expect(decisionOf(result.stdout).permissionDecisionReason).toContain('in graph');
  });
});

describe('budget-gate hook: run limit scope, run limit file and Stop reminder', () => {
  const bash = { tool_name: 'Bash', tool_input: { command: 'ls' } };
  const RUN_START = '2026-12-01T00:00:00.000Z';

  function setRalph(fx: Fixture, state: Record<string, unknown>): void {
    writeFileSync(join(fx.dir, '.omc', 'state', 'ralph-state.json'), JSON.stringify(state));
  }

  function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
    const saved = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
    Object.assign(process.env, vars);
    return fn().finally(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
  }

  it('does not count spend from before the run started', async () => {
    const fx = makeFixture([]);
    priced(fx, 'claude-opus-4-8', 40_000); // a row dated 2026-12-18
    setRalph(fx, { active: true, started_at: '2026-12-25T00:00:00.000Z', updated_at: new Date().toISOString() });
    const result = await runHook(base(fx, bash), { OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_USD: '0.20' });
    expect(result.stdout.trim()).toBe('');
  });

  it('ignores a run that was not touched for more than two hours', async () => {
    const fx = makeFixture([]);
    priced(fx, 'claude-opus-4-8', 40_000);
    const old = new Date(Date.now() - 3 * 3_600_000).toISOString();
    setRalph(fx, { active: true, started_at: RUN_START, updated_at: old, last_checked_at: old });
    const result = await runHook(base(fx, bash), { OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_USD: '0.20' });
    expect(result.stdout.trim()).toBe('');
  });

  it('enforces a run limit file without an env amount, and applies it to its own session only', async () => {
    const fx = makeFixture([]);
    priced(fx, 'claude-opus-4-8', 40_000);
    setRalph(fx, { active: true, started_at: RUN_START, updated_at: new Date().toISOString() });
    const file = join(fx.dir, '.omc', 'state', 'run-limit.json');
    writeFileSync(file, JSON.stringify({ usd: 0.2, mode: 'ralph', session_id: null, started_at: RUN_START }));
    expect(decisionOf((await runHook(base(fx, bash), {})).stdout).permissionDecision).toBe('deny');
    writeFileSync(file, JSON.stringify({ usd: 0.2, mode: 'ralph', session_id: 'another-session', started_at: RUN_START }));
    expect((await runHook(base(fx, bash), {})).stdout.trim()).toBe('');
  });

  it('gives a run at its limit one Stop reminder, then releases the next Stop', async () => {
    const fx = makeFixture([]);
    priced(fx, 'claude-opus-4-8', 40_000);
    setRalph(fx, { active: true, started_at: RUN_START, updated_at: new Date().toISOString() });
    const stateRoot = await resolveOmcStateRoot(fx.dir);
    await withEnv({ OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_USD: '0.20', CLAUDE_CONFIG_DIR: claudeConfig }, async () => {
      const first = await stopVerdict({ stateRoot, sessionId: SESSION, transcriptPath: fx.transcript });
      expect(first?.remind).toBe(true);
      expect(first?.reason).toContain('omc budget usd <amount>');
      const second = await stopVerdict({ stateRoot, sessionId: SESSION, transcriptPath: fx.transcript });
      expect(second?.remind).toBe(false);
    });
  });

  it('gives the Stop reminder the pricing fix, not a raised limit, when the pricing file is broken', async () => {
    const fx = makeFixture([]);
    priced(fx, 'claude-opus-4-8', 40_000);
    setRalph(fx, { active: true, started_at: RUN_START, updated_at: new Date().toISOString() });
    const stateRoot = await resolveOmcStateRoot(fx.dir);
    await withEnv({ OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_USD: '0.20', OMC_PRICING_FILE: join(fx.dir, 'missing.json'), CLAUDE_CONFIG_DIR: claudeConfig }, async () => {
      const verdict = await stopVerdict({ stateRoot, sessionId: SESSION, transcriptPath: fx.transcript });
      expect(verdict?.reason).toContain('fix OMC_PRICING_FILE');
      expect(verdict?.reason).not.toContain('omc budget usd');
    });
  });

  it('does not count a graph run whose process is gone', async () => {
    const fx = makeFixture([1200]);
    writeFileSync(join(fx.dir, '.omc', 'state', 'ralph-state.json'), JSON.stringify({ active: false }));
    mkdirSync(join(fx.dir, '.omc', 'state', 'graph-runs'), { recursive: true });
    writeFileSync(join(fx.dir, '.omc', 'state', 'graph-runs', 'r-1.json'), JSON.stringify({ active: true, run_id: 'r-1', pid: 999999999, started_at: RUN_START }));
    const result = await runHook(base(fx, bash), { OMC_BUDGET_ENFORCE: 'hard', OMC_RUN_BUDGET_TOKENS: '1000' });
    expect(result.stdout.trim()).toBe('');
  });
});
