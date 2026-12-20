import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const root = process.cwd();
const script = join(root, 'scripts', 'pre-tool-enforcer.mjs');
const trackerScript = join(root, 'scripts', 'subagent-tracker.mjs');
const failureScript = join(root, 'scripts', 'post-tool-use-failure.mjs');
const SESSION = 'sess-spend-1';
const fixtures: string[] = [];

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  dir: string;
  transcript: string;
  poolDir: string;
}

/** A git repo whose ledger holds `tokens` tokens in the last hour, and an empty session transcript. */
function makeFixture(tokens: number): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'omc-spend-hook-'));
  fixtures.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  const transcript = join(dir, 'transcript.jsonl');
  writeFileSync(transcript, '');
  if (tokens > 0) {
    mkdirSync(join(dir, '.omc', 'usage'), { recursive: true });
    const row = {
      ts: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      id: 'seed-1',
      agent: 'main',
      model: 'm-x',
      input: tokens,
      output: 0,
      cacheCreation: 0,
      cacheRead: 0,
    };
    writeFileSync(join(dir, '.omc', 'usage', `${SESSION}.jsonl`), `${JSON.stringify(row)}\n`);
  }
  return { dir, transcript, poolDir: join(dir, '.omc', 'state', 'jev') };
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs one hook script with the payload on stdin, in the fixture repo, with the pool switch off. */
function runEvent(file: string, args: string[], fx: Fixture, env: Record<string, string>, payload: Record<string, unknown>): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file, ...args], {
      cwd: fx.dir,
      env: { ...process.env, OMC_JEV_POOL: '', ...env },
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
    child.stdin.write(JSON.stringify({ cwd: fx.dir, session_id: SESSION, ...payload }));
    child.stdin.end();
  });
}

function runHook(fx: Fixture, env: Record<string, string>, toolUseId = 'tu-1'): Promise<RunResult> {
  return runEvent(script, [], fx, env, {
    hook_event_name: 'PreToolUse',
    tool_name: 'Agent',
    tool_use_id: toolUseId,
    tool_input: { subagent_type: 'executor', description: 'fix it', prompt: 'fix the bug' },
    transcript_path: fx.transcript,
  });
}

function hookOutput(stdout: string): { permissionDecision?: string; permissionDecisionReason?: string; additionalContext?: string } {
  const text = stdout.trim();
  if (!text) return {};
  return JSON.parse(text).hookSpecificOutput ?? {};
}

function reservations(dir: string): Array<{ bound_tokens?: number; state: string }> {
  const folder = join(dir, 'pool-agents');
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')));
}

const SOFT_CEILING = { OMC_SPEND_CEILING_TOKENS: '1000000' };

describe('PreToolUse admission of an Agent call against the spend ceiling', () => {
  it('denies a launch whose bound would pass the ceiling, with no reservation', async () => {
    const fx = makeFixture(900000);
    const result = await runHook(fx, { ...SOFT_CEILING, OMC_SPEND_LAUNCH_BOUND_TOKENS: '150000' });
    const output = hookOutput(result.stdout);
    expect(output.permissionDecision).toBe('deny');
    expect(output.permissionDecisionReason).toContain('[SPEND] spend_ceiling_exceeded');
    expect(Buffer.byteLength(output.permissionDecisionReason ?? '', 'utf8')).toBeLessThanOrEqual(300);
    expect(reservations(fx.poolDir)).toEqual([]);
  });

  it('admits a launch under the ceiling and reserves its bound', async () => {
    const fx = makeFixture(900000);
    const result = await runHook(fx, { ...SOFT_CEILING, OMC_SPEND_LAUNCH_BOUND_TOKENS: '50000' });
    expect(hookOutput(result.stdout).permissionDecision).toBeUndefined();
    const rows = reservations(fx.poolDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: 'pending', bound_tokens: 50000 });
  });

  it('lets exactly one of two parallel launches take the last slot', async () => {
    const fx = makeFixture(800000);
    const env = { ...SOFT_CEILING, OMC_SPEND_LAUNCH_BOUND_TOKENS: '150000' };
    const [first, second] = await Promise.all([runHook(fx, env, 'tu-a'), runHook(fx, env, 'tu-b')]);
    const decisions = [first, second].map((result) => hookOutput(result.stdout).permissionDecision);
    expect(decisions.filter((decision) => decision === 'deny')).toHaveLength(1);
    expect(reservations(fx.poolDir)).toHaveLength(1);
  });

  it('refuses a launch without a bound in hard mode', async () => {
    const fx = makeFixture(0);
    const result = await runHook(fx, { ...SOFT_CEILING, OMC_SPEND_MODE: 'hard' });
    const output = hookOutput(result.stdout);
    expect(output.permissionDecision).toBe('deny');
    expect(output.permissionDecisionReason).toContain('spend_launch_bound_unavailable');
    expect(reservations(fx.poolDir)).toEqual([]);
  });

  it('admits a launch without a bound in soft mode with a warning', async () => {
    const fx = makeFixture(0);
    const result = await runHook(fx, SOFT_CEILING);
    const output = hookOutput(result.stdout);
    expect(output.permissionDecision).toBeUndefined();
    expect(output.additionalContext).toContain('spend_launch_bound_unavailable');
    expect(reservations(fx.poolDir)).toMatchObject([{ state: 'pending', bound_tokens: 0 }]);
  });

  it('counts the spend of a subagent toward the ceiling', async () => {
    const fx = makeFixture(0);
    // The subagent transcript of the session: <session>/subagents/agent-<id>.jsonl, next to the session transcript.
    const folder = join(fx.dir, 'transcript', 'subagents');
    mkdirSync(folder, { recursive: true });
    const record = {
      type: 'assistant',
      timestamp: new Date().toISOString(),
      message: { id: 'sub-msg-1', model: 'm-x', usage: { input_tokens: 900000, output_tokens: 0 } },
    };
    writeFileSync(join(folder, 'agent-s1.jsonl'), `${JSON.stringify(record)}\n`);
    const result = await runHook(fx, { ...SOFT_CEILING, OMC_SPEND_LAUNCH_BOUND_TOKENS: '150000' });
    const output = hookOutput(result.stdout);
    expect(output.permissionDecision).toBe('deny');
    expect(output.permissionDecisionReason).toContain('[SPEND] spend_ceiling_exceeded');
    expect(reservations(fx.poolDir)).toEqual([]);
  });

  it('leaves no pool state behind when no ceiling is set', async () => {
    const fx = makeFixture(900000);
    const result = await runHook(fx, {});
    expect(hookOutput(result.stdout).permissionDecision).toBeUndefined();
    expect(existsSync(fx.poolDir)).toBe(false);
  });

  it('holds the reservation from the start to the stop of the subagent, with no pool switch', async () => {
    const fx = makeFixture(0);
    const env = { ...SOFT_CEILING, OMC_SPEND_LAUNCH_BOUND_TOKENS: '50000' };
    await runHook(fx, env, 'tu-run');
    expect(reservations(fx.poolDir)).toMatchObject([{ state: 'pending', tool_use_id: 'tu-run' }]);
    await runEvent(trackerScript, ['start'], fx, env, { hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'executor', description: 'fix it' });
    expect(reservations(fx.poolDir)).toMatchObject([{ state: 'alive', agent_id: 'a1' }]);
    await runEvent(trackerScript, ['stop'], fx, env, { hook_event_name: 'SubagentStop', agent_id: 'a1', agent_type: 'executor' });
    expect(reservations(fx.poolDir)).toEqual([]);
  }, 30_000);

  it('releases the reservation of a failed launch by its tool_use_id', async () => {
    const fx = makeFixture(0);
    const env = { ...SOFT_CEILING, OMC_SPEND_LAUNCH_BOUND_TOKENS: '50000' };
    await runHook(fx, env, 'tu-failed');
    expect(reservations(fx.poolDir)).toHaveLength(1);
    await runEvent(failureScript, [], fx, env, {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Agent',
      tool_use_id: 'tu-failed',
      tool_input: { subagent_type: 'executor', description: 'fix it' },
      error: 'refused',
    });
    expect(reservations(fx.poolDir)).toEqual([]);
  });
});
