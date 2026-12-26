import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const root = process.cwd();
const script = join(root, 'scripts', 'budget-guard.mjs');
const persistentModeScript = join(root, 'scripts', 'persistent-mode.mjs');
const runCjs = join(root, 'scripts', 'run.cjs');
const fixtures: string[] = [];

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

// Fixture: a git repo whose .omc/state holds a ralph state file (active or
// not), plus a session transcript carrying assistant usage lines.
interface Fixture {
  dir: string;
  transcript: string;
}

function makeFixture(options: {
  active: boolean;
  usage: Array<Record<string, number>>;
  messageIds?: Array<string | undefined>;
  requestIds?: Array<string | undefined>;
  recordTypes?: Array<string | undefined>;
  transcriptPrefix?: string;
}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'omc-budget-guard-'));
  fixtures.push(dir);
  const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  const statePath = join(dir, '.omc', 'state', 'ralph-state.json');
  mkdirSync(join(statePath, '..'), { recursive: true });
  writeFileSync(statePath, JSON.stringify({ active: options.active, session_id: 'budget-test' }, null, 2));
  const transcript = join(dir, 'transcript.jsonl');
  const lines = options.usage.map((usage, i) =>
    JSON.stringify({
      type: options.recordTypes?.[i] ?? 'assistant',
      message: { role: 'assistant', id: options.messageIds?.[i], usage },
      requestId: options.requestIds?.[i],
      seq: i,
    }),
  );
  writeFileSync(transcript, `${options.transcriptPrefix ?? ''}${lines.join('\n')}\n`);
  return { dir, transcript };
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runHook(payload: Record<string, unknown>, env: Record<string, string>, hookScript = script): Promise<RunResult> {
  return spawnNode([hookScript], payload, env);
}

// Starts the hook the way hooks/hooks.json does: through scripts/run.cjs.
function runThroughRunner(payload: Record<string, unknown>, env: Record<string, string>, hookScript = script): Promise<RunResult> {
  return spawnNode([runCjs, hookScript], payload, env);
}

function spawnNode(args: string[], payload: Record<string, unknown>, env: Record<string, string>): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', args, {
      cwd: root,
      env: { ...process.env, ...env },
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

function payload(fixture: Fixture, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { cwd: fixture.dir, transcript_path: fixture.transcript, ...extra };
}

function shadowLog(fixture: Fixture): Array<{ outcome: string; mode: string; detail: string }> {
  const logPath = join(fixture.dir, '.omc', 'state', 'enforcement', 'shadow.jsonl');
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe('budget-guard hook', () => {
  it('blocks at 100% in active mode with the budget-report contract', async () => {
    const fx = makeFixture({ active: true, usage: [{ input_tokens: 700, output_tokens: 350 }] });
    const result = await runHook(payload(fx), { OMC_RUN_BUDGET_TOKENS: '1000', OMC_BUDGET_ENFORCE: 'active' });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('Run budget exhausted');
    expect(result.stderr).toContain('105%');
    expect(result.stderr).toContain('budget report');
    expect(result.stderr).toContain('resumable');
    const log = shadowLog(fx);
    expect(log.at(-1)?.outcome).toBe('block');
    expect(log.at(-1)?.mode).toBe('ralph');
  });

  it('warns at 90-99% in active mode without blocking', async () => {
    const fx = makeFixture({ active: true, usage: [{ input_tokens: 920, output_tokens: 0 }] });
    const result = await runHook(payload(fx), { OMC_RUN_BUDGET_TOKENS: '1000', OMC_BUDGET_ENFORCE: 'active' });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('[BUDGET]');
    expect(result.stdout).toContain('92%');
  });

  it('counts cache tokens alongside input/output', async () => {
    const fx = makeFixture({
      active: true,
      usage: [{ input_tokens: 100, output_tokens: 100, cache_read_input_tokens: 700, cache_creation_input_tokens: 100 }],
    });
    const result = await runHook(payload(fx), { OMC_RUN_BUDGET_TOKENS: '1000', OMC_BUDGET_ENFORCE: 'active' });
    expect(result.code).toBe(2);
  });

  it('keeps parsing the complete records after a bounded tail starts mid-line', async () => {
    const fx = makeFixture({
      active: true,
      usage: [{ input_tokens: 600, output_tokens: 0 }],
      transcriptPrefix: `{"type":"user","padding":"${'x'.repeat(2 * 1024 * 1024)}"}\n`,
    });
    const result = await runHook(payload(fx), { OMC_RUN_BUDGET_TOKENS: '1000', OMC_BUDGET_ENFORCE: 'active' });
    expect(result.code).toBe(0);
    expect(shadowLog(fx).at(-1)?.detail).toContain('~600/1000');
  });

  it('counts repeated assistant message IDs once and ignores non-assistant records', async () => {
    const fx = makeFixture({
      active: true,
      usage: [
        { input_tokens: 500, output_tokens: 0 },
        { input_tokens: 500, output_tokens: 0 },
        { input_tokens: 5000, output_tokens: 0 },
      ],
      messageIds: ['message-1', 'message-1', 'message-2'],
      recordTypes: ['assistant', 'assistant', 'user'],
    });
    const result = await runHook(payload(fx), { OMC_RUN_BUDGET_TOKENS: '1000', OMC_BUDGET_ENFORCE: 'active' });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(shadowLog(fx).at(-1)?.detail).toContain('~500/1000');
  });

  it('uses the latest usage snapshot for a repeated assistant message', async () => {
    const fx = makeFixture({
      active: true,
      usage: [
        { input_tokens: 100, output_tokens: 100 },
        { input_tokens: 100, output_tokens: 900 },
      ],
      messageIds: ['message-2', 'message-2'],
    });
    const result = await runHook(payload(fx), { OMC_RUN_BUDGET_TOKENS: '1000', OMC_BUDGET_ENFORCE: 'active' });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('~1000 of 1000 tokens');
    expect(shadowLog(fx).at(-1)?.detail).toContain('~1000/1000');
  });

  it('falls back to request IDs and keeps unidentified records separate', async () => {
    const duplicateRequest = makeFixture({
      active: true,
      usage: [{ input_tokens: 400, output_tokens: 0 }, { input_tokens: 400, output_tokens: 0 }],
      requestIds: ['request-1', 'request-1'],
    });
    const requestResult = await runHook(payload(duplicateRequest), {
      OMC_RUN_BUDGET_TOKENS: '1000',
      OMC_BUDGET_ENFORCE: 'active',
    });
    expect(requestResult.code).toBe(0);
    expect(shadowLog(duplicateRequest).at(-1)?.detail).toContain('~400/1000');

    const unidentified = makeFixture({
      active: true,
      usage: [{ input_tokens: 500, output_tokens: 0 }, { input_tokens: 500, output_tokens: 0 }],
    });
    const unidentifiedResult = await runHook(payload(unidentified), {
      OMC_RUN_BUDGET_TOKENS: '1000',
      OMC_BUDGET_ENFORCE: 'active',
    });
    expect(unidentifiedResult.code).toBe(2);
    expect(unidentifiedResult.stderr).toContain('~1000 of 1000 tokens');
  });

  it.each(['stop_hook_active', 'stopHookActive'])('passes on Stop re-entry via %s', async (flag) => {
    const fx = makeFixture({ active: true, usage: [{ input_tokens: 700, output_tokens: 500 }] });
    const result = await runHook(payload(fx, { [flag]: true }), {
      OMC_RUN_BUDGET_TOKENS: '1000',
      OMC_BUDGET_ENFORCE: 'active',
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(shadowLog(fx).at(-1)?.outcome).toBe('pass');
    expect(shadowLog(fx).at(-1)?.detail).toContain('re-entry');
  });

  it('stays silent in shadow mode while logging the judgment', async () => {
    const fx = makeFixture({ active: true, usage: [{ input_tokens: 900, output_tokens: 200 }] });
    const result = await runHook(payload(fx), { OMC_RUN_BUDGET_TOKENS: '1000' });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('');
    const log = shadowLog(fx);
    expect(log).toHaveLength(1);
    expect(log[0].outcome).toBe('warn');
    expect(log[0].mode).toBe('ralph');
  });

  it('does nothing without OMC_RUN_BUDGET_TOKENS', async () => {
    const fx = makeFixture({ active: true, usage: [{ input_tokens: 99999, output_tokens: 99999 }] });
    const result = await runHook(payload(fx), {});
    expect(result.code).toBe(0);
    expect(shadowLog(fx)).toEqual([]);
  });

  it('keeps the usage ledger without a token limit through persistent-mode, with the rows budget-guard writes', async () => {
    // With no positive token limit run.cjs does not start budget-guard, so persistent-mode keeps the ledger.
    const usage = [{ input_tokens: 700, output_tokens: 350 }];
    const guarded = makeFixture({ active: false, usage });
    const persisted = makeFixture({ active: false, usage });
    const session = { session_id: 'budget-test' };
    expect((await runHook(payload(guarded, session), {})).code).toBe(0);
    expect((await runHook(payload(persisted, session), {}, persistentModeScript)).code).toBe(0);
    const ledger = (fx: Fixture) => readFileSync(join(fx.dir, '.omc', 'state', 'usage', 'budget-test.jsonl'), 'utf8');
    expect(ledger(persisted)).not.toBe('');
    expect(ledger(persisted)).toBe(ledger(guarded));
  }, 30_000);

  it('does nothing when OMC_BUDGET_ENFORCE=off', async () => {
    const fx = makeFixture({ active: true, usage: [{ input_tokens: 5000, output_tokens: 0 }] });
    const result = await runHook(payload(fx), { OMC_RUN_BUDGET_TOKENS: '1000', OMC_BUDGET_ENFORCE: 'off' });
    expect(result.code).toBe(0);
    expect(shadowLog(fx)).toEqual([]);
  });

  it('ignores inactive mode state', async () => {
    const fx = makeFixture({ active: false, usage: [{ input_tokens: 5000, output_tokens: 0 }] });
    const result = await runHook(payload(fx), { OMC_RUN_BUDGET_TOKENS: '1000', OMC_BUDGET_ENFORCE: 'active' });
    expect(result.code).toBe(0);
    expect(shadowLog(fx)).toEqual([]);
  });

  it('degrades to a logged pass when the transcript is missing', async () => {
    const fx = makeFixture({ active: true, usage: [{ input_tokens: 10, output_tokens: 10 }] });
    const result = await runHook({ cwd: fx.dir, transcript_path: join(fx.dir, 'missing.jsonl') }, { OMC_RUN_BUDGET_TOKENS: '1000', OMC_BUDGET_ENFORCE: 'active' });
    expect(result.code).toBe(0);
    const log = shadowLog(fx);
    expect(log.at(-1)?.outcome).toBe('degraded');
  });
});

describe('usage ledger through scripts/run.cjs', () => {
  const session = { session_id: 'budget-test' };
  const limitEnv = { OMC_RUN_BUDGET_TOKENS: '1000', OMC_BUDGET_ENFORCE: 'active' };

  // Ledger files of the fixture, whatever their session key (a payload without session_id is keyed by its transcript).
  function ledgerFiles(fx: Fixture): string[] {
    const dir = join(fx.dir, '.omc', 'state', 'usage');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((name) => name.endsWith('.jsonl')).map((name) => join(dir, name));
  }

  function ledgerText(fx: Fixture): string {
    return ledgerFiles(fx).map((file) => readFileSync(file, 'utf8')).join('');
  }

  function ledgerRows(fx: Fixture): Array<{ agent: string; input: number }> {
    return ledgerText(fx).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }

  // Subagent transcript of the fixture: <transcript name>/subagents/agent-*.jsonl next to the main transcript.
  function addSubagent(fx: Fixture): void {
    const dir = join(fx.dir, 'transcript', 'subagents');
    mkdirSync(dir, { recursive: true });
    const record = { type: 'assistant', message: { role: 'assistant', id: 'sub-message-1', usage: { input_tokens: 40, output_tokens: 10 } } };
    writeFileSync(join(dir, 'agent-sub1.jsonl'), `${JSON.stringify(record)}\n`);
  }

  it('writes the same rows through persistent-mode as budget-guard, and counts subagent transcripts', async () => {
    const usage = [{ input_tokens: 700, output_tokens: 350 }];
    const persisted = makeFixture({ active: false, usage });
    const guarded = makeFixture({ active: false, usage });
    addSubagent(persisted);
    addSubagent(guarded);
    expect((await runThroughRunner(payload(persisted, session), {}, persistentModeScript)).code).toBe(0);
    // With no limit, run.cjs starts budget-guard only when persistent-mode is skipped, so the reference run skips it.
    expect((await runThroughRunner(payload(guarded, session), { OMC_SKIP_HOOKS: 'persistent-mode' })).code).toBe(0);
    expect(ledgerRows(persisted).map((row) => row.agent)).toEqual(['main', 'agent-sub1']);
    expect(ledgerRows(persisted)[0].input).toBe(700);
    expect(ledgerText(persisted)).toBe(ledgerText(guarded));
  }, 60_000);

  it('writes no duplicate rows on a second Stop', async () => {
    const fx = makeFixture({ active: false, usage: [{ input_tokens: 700, output_tokens: 350 }] });
    addSubagent(fx);
    expect((await runThroughRunner(payload(fx, session), {}, persistentModeScript)).code).toBe(0);
    const afterFirst = ledgerText(fx);
    expect((await runThroughRunner(payload(fx, session), {}, persistentModeScript)).code).toBe(0);
    expect(ledgerText(fx)).toBe(afterFirst);
    expect(ledgerRows(fx)).toHaveLength(2);
  }, 60_000);

  it('writes no ledger under OMC_BUDGET_ENFORCE=off, from either hook', async () => {
    const fx = makeFixture({ active: false, usage: [{ input_tokens: 700, output_tokens: 350 }] });
    const off = { OMC_BUDGET_ENFORCE: 'off' };
    expect((await runThroughRunner(payload(fx, session), off)).code).toBe(0);
    expect((await runThroughRunner(payload(fx, session), off, persistentModeScript)).code).toBe(0);
    expect(ledgerFiles(fx)).toEqual([]);
  }, 60_000);

  it.each(['persistent-mode', 'stop-continuation'])('writes the ledger from budget-guard when OMC_SKIP_HOOKS names %s', async (skipped) => {
    const fx = makeFixture({ active: false, usage: [{ input_tokens: 700, output_tokens: 350 }] });
    expect((await runThroughRunner(payload(fx, session), { OMC_SKIP_HOOKS: skipped })).code).toBe(0);
    expect(ledgerRows(fx)).toHaveLength(1);
  }, 60_000);

  it('scans only in budget-guard when a token limit is set', async () => {
    const stopFx = makeFixture({ active: false, usage: [{ input_tokens: 100, output_tokens: 0 }] });
    expect((await runThroughRunner(payload(stopFx, session), limitEnv, persistentModeScript)).code).toBe(0);
    expect(ledgerFiles(stopFx)).toEqual([]);
    const guardFx = makeFixture({ active: true, usage: [{ input_tokens: 100, output_tokens: 0 }] });
    expect((await runThroughRunner(payload(guardFx, session), limitEnv)).code).toBe(0);
    expect(ledgerRows(guardFx)).toHaveLength(1);
  }, 60_000);

  it('warns at 90% and blocks at 100% through run.cjs', async () => {
    const warnFx = makeFixture({ active: true, usage: [{ input_tokens: 920, output_tokens: 0 }] });
    const warn = await runThroughRunner(payload(warnFx), limitEnv);
    expect(warn.code).toBe(0);
    expect(warn.stdout).toContain('[BUDGET]');
    expect(warn.stdout).toContain('92%');
    const blockFx = makeFixture({ active: true, usage: [{ input_tokens: 700, output_tokens: 350 }] });
    const block = await runThroughRunner(payload(blockFx), limitEnv);
    expect(block.code).toBe(2);
    expect(block.stderr).toContain('Run budget exhausted');
    expect(block.stderr).toContain('105%');
    expect(shadowLog(blockFx).at(-1)?.outcome).toBe('block');
  }, 60_000);

  it('writes the ledger on a context-limit Stop, and does not block it', async () => {
    const fx = makeFixture({ active: true, usage: [{ input_tokens: 300, output_tokens: 0 }] });
    const result = await runThroughRunner(payload(fx, { session_id: 'budget-test', stop_reason: 'context_limit' }), {}, persistentModeScript);
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain('"decision":"block"');
    expect(ledgerRows(fx)[0]?.input).toBe(300);
  }, 60_000);

  it('does not block on a missing transcript', async () => {
    const guardFx = makeFixture({ active: true, usage: [{ input_tokens: 10, output_tokens: 10 }] });
    const guard = await runThroughRunner({ cwd: guardFx.dir, transcript_path: join(guardFx.dir, 'missing.jsonl') }, limitEnv);
    expect(guard.code).toBe(0);
    expect(guard.stderr).toBe('');
    expect(shadowLog(guardFx).at(-1)?.outcome).toBe('degraded');
    const stopFx = makeFixture({ active: false, usage: [] });
    const stop = await runThroughRunner({ cwd: stopFx.dir, transcript_path: join(stopFx.dir, 'missing.jsonl'), session_id: 'budget-test' }, {}, persistentModeScript);
    expect(stop.code).toBe(0);
    expect(stop.stdout).not.toContain('"decision":"block"');
    expect(ledgerFiles(stopFx)).toEqual([]);
  }, 60_000);
});
