import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const root = process.cwd();
const script = join(root, 'scripts', 'budget-gate.mjs');
const SESSION = 'sess-subagent-1';
const fixtures: string[] = [];

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/**
 * A git repo with the session transcript and one subagent transcript per agent id, in the layout of Claude Code:
 * <session>.jsonl next to <session>/subagents/agent-<id>.jsonl.
 */
function makeFixture(agents: Record<string, number>): { dir: string; transcript: string } {
  const dir = mkdtempSync(join(tmpdir(), 'omc-spend-subagent-'));
  fixtures.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  const transcript = join(dir, `${SESSION}.jsonl`);
  writeFileSync(transcript, '');
  const subagents = join(dir, SESSION, 'subagents');
  mkdirSync(subagents, { recursive: true });
  for (const [agentId, tokens] of Object.entries(agents)) {
    const line = JSON.stringify({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      message: { id: `${agentId}-msg-1`, model: 'm-x', usage: { input_tokens: tokens, output_tokens: 0 } },
    });
    writeFileSync(join(subagents, `agent-${agentId}.jsonl`), `${line}\n`);
  }
  return { dir, transcript };
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** The process environment without the spend, pricing and pool-folder variables of the developer's shell. */
function gateEnv(): Record<string, string> {
  const inherited: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^OMC_(SPEND_|PRICING_FILE$|JEV_LOG_DIR$|JEV_POOL$)/.test(key)) inherited[key] = value;
  }
  return inherited;
}

function runGate(fx: { dir: string; transcript: string }, payload: Record<string, unknown>, env: Record<string, string>): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      cwd: root,
      env: { ...gateEnv(), ...env },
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
    child.stdin.write(JSON.stringify({ cwd: fx.dir, session_id: SESSION, transcript_path: fx.transcript, ...payload }));
    child.stdin.end();
  });
}

const HARD = { OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_MODE: 'hard', OMC_SPEND_LAUNCH_BOUND_TOKENS: '1000' };

describe('budget-gate: hard launch bound for a subagent', () => {
  it('stops only the subagent that reached its bound', async () => {
    const fx = makeFixture({ a1: 1200, a2: 200 });
    const stopped = await runGate(fx, { tool_name: 'Bash', tool_input: { command: 'ls' }, agent_id: 'a1' }, HARD);
    const out = JSON.parse(stopped.stdout);
    expect(out.continue).toBe(false);
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('spend_launch_bound_exceeded');

    const running = await runGate(fx, { tool_name: 'Bash', tool_input: { command: 'ls' }, agent_id: 'a2' }, HARD);
    expect(running.code).toBe(0);
    expect(running.stderr).toBe('');
    expect(running.stdout.trim()).toBe('');
  });

  it('does not stop the main session by the subagent bound', async () => {
    const fx = makeFixture({ a1: 1200 });
    const result = await runGate(fx, { tool_name: 'Bash', tool_input: { command: 'ls' } }, HARD);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.trim()).toBe('');
  });

  it('does nothing without a launch bound', async () => {
    const fx = makeFixture({ a1: 1200 });
    const env = { OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_MODE: 'hard' };
    const result = await runGate(fx, { tool_name: 'Bash', tool_input: { command: 'ls' }, agent_id: 'a1' }, env);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.trim()).toBe('');
  });

  it('does nothing in soft mode', async () => {
    const fx = makeFixture({ a1: 1200 });
    const env = { ...HARD, OMC_SPEND_MODE: 'soft' };
    const result = await runGate(fx, { tool_name: 'Bash', tool_input: { command: 'ls' }, agent_id: 'a1' }, env);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.trim()).toBe('');
  });

  it('stops a subagent whose transcript cannot be read, with the unavailable reason', async () => {
    const fx = makeFixture({ a1: 1200 });
    // A directory where the transcript of agent x should be: it is found, and reading it fails.
    mkdirSync(join(fx.dir, SESSION, 'subagents', 'agent-x.jsonl'));
    const result = await runGate(fx, { tool_name: 'Bash', tool_input: { command: 'ls' }, agent_id: 'x' }, HARD);
    expect(result.code).toBe(0);
    const out = JSON.parse(result.stdout);
    expect(out.continue).toBe(false);
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('spend_launch_bound_unavailable');
  });

  it('does not stop a subagent by a USD ceiling, which has no token bound', async () => {
    const fx = makeFixture({ a1: 1200 });
    const env = { OMC_SPEND_CEILING_USD: '20', OMC_SPEND_MODE: 'hard', OMC_SPEND_LAUNCH_BOUND_TOKENS: '1000' };
    const result = await runGate(fx, { tool_name: 'Bash', tool_input: { command: 'ls' }, agent_id: 'a1' }, env);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe('');
  });
});
