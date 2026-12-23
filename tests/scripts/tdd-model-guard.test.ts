/**
 * Model check of the TDD guard (OMC_TDD_GUARD_MODEL=1): the fallback variant, a command model call through the claude launcher.
 * The hook runs through `node scripts/run.cjs scripts/pre-tool-enforcer.mjs`. The claude binary is a stub script given by
 * OMC_TDD_GUARD_CLAUDE_BIN; it answers the way the model is asked to answer (ALLOW or DENY: reason) and records each call.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const RUN_CJS = join('scripts', 'run.cjs');
const CHILD_TIMEOUT_MS = 30000;
const SID = 'tdd-model-session';
const require = createRequire(import.meta.url);

let dir: string;
let ws: string;
let stub: string;
let mark: string;

/** A stub claude: records the call, then answers with STUB_ANSWER (or fails with STUB_MODE=fail). */
const STUB_SOURCE = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  if (process.env.STUB_MARK) appendFileSync(process.env.STUB_MARK, 'called\\n');
  if (process.env.STUB_PROMPT) appendFileSync(process.env.STUB_PROMPT, input);
  if (process.env.STUB_ARGS) appendFileSync(process.env.STUB_ARGS, JSON.stringify(process.argv.slice(2)) + '\\n');
  if (process.env.STUB_MODE === 'fail') process.exit(1);
  const answer = process.env.STUB_ANSWER || 'DENY: the test covers two behaviours';
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: answer }) + '\\n');
});
`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tdd-model-guard-'));
  ws = join(dir, 'ws');
  mkdirSync(join(ws, 'src'), { recursive: true });
  stub = join(dir, 'claude-stub.cjs');
  writeFileSync(stub, STUB_SOURCE);
  chmodSync(stub, 0o755);
  mark = join(dir, 'stub-calls.txt');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface HookRun {
  denied: boolean;
  reason: string;
  detail: string;
}

/**
 * One pre-tool-enforcer hook run. A crash or a stdout that is not one JSON object throws, so no test passes on a hook that did not run
 * (a crashed hook would otherwise read as an allow).
 */
function runHookOn(script: string, payload: Record<string, unknown>, env: Record<string, string>): HookRun {
  const run = spawnSync(process.execPath, [RUN_CJS, join('scripts', script)], {
    cwd: REPO,
    encoding: 'utf8',
    input: JSON.stringify({ session_id: SID, cwd: ws, ...payload }),
    env: { PATH: process.env.PATH ?? '', HOME: dir, OMC_JEV_LOG_DIR: dir, OMC_JEV_QUIET: '1', OMC_TDD_GUARD_CLAUDE_BIN: stub, STUB_MARK: mark, ...env },
    timeout: CHILD_TIMEOUT_MS,
  });
  const detail = run.error?.message ?? run.stderr;
  if (run.error) throw new Error(`pre-tool-enforcer did not run: ${detail}`);
  let output: { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } } | null = null;
  try {
    output = JSON.parse(run.stdout.trim());
  } catch {
    output = null;
  }
  if (output === null || typeof output !== 'object') {
    throw new Error(`pre-tool-enforcer printed no decision: stdout ${JSON.stringify(run.stdout)}; stderr ${run.stderr}`);
  }
  const specific = output.hookSpecificOutput;
  return { denied: specific?.permissionDecision === 'deny', reason: specific?.permissionDecisionReason ?? '', detail };
}

const runHook = (payload: Record<string, unknown>, env: Record<string, string>): HookRun =>
  runHookOn('pre-tool-enforcer.mjs', payload, env);

const MODEL_ON = { OMC_TDD_GUARD_MODEL: '1' };
const SKILL_TDD = { tool_name: 'Skill', tool_input: { skill: 'tdd' } };
const EDIT_SOURCE = { tool_name: 'Edit', tool_input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } };
const BASH_SOURCE = (command: string) => ({ tool_name: 'Bash', tool_input: { command } });
/** The number of model calls the stub recorded. */
const modelCalls = (): number => (existsSync(mark) ? readFileSync(mark, 'utf8').split('\n').filter((line) => line !== '').length : 0);

// The 20 s limit of the hook (MODEL_TIMEOUT_MS) is not run through the hook: a stub that hangs would take that long. The launcher
// test below covers the kill of a hanging child with a short limit; the hook passes the same limit to the launcher.
describe('TDD model check through the production hook entry (command variant, OMC_TDD_GUARD_MODEL=1)', () => {
  it('a DENY answer of the model refuses a source write while the tdd skill is armed', () => {
    runHook(SKILL_TDD, MODEL_ON);
    const run = runHook(EDIT_SOURCE, MODEL_ON);
    expect(run.denied, `refused by the model: ${run.detail}`).toBe(true);
    expect(run.reason).toContain('the test covers two behaviours');
    expect(existsSync(mark), 'the model was asked').toBe(true);
  });

  it('an ALLOW answer lets the source write pass', () => {
    runHook(SKILL_TDD, MODEL_ON);
    const run = runHook(EDIT_SOURCE, { ...MODEL_ON, STUB_ANSWER: 'ALLOW' });
    expect(run.denied, `allowed by the model: ${run.detail}`).toBe(false);
    expect(existsSync(mark), 'the model was asked before it allowed the write').toBe(true);
  });

  it('an answer that is neither ALLOW nor DENY lets the source write pass (fail-open)', () => {
    runHook(SKILL_TDD, MODEL_ON);
    const run = runHook(EDIT_SOURCE, { ...MODEL_ON, STUB_ANSWER: 'maybe' });
    expect(run.denied, `fail-open on an unclear answer: ${run.detail}`).toBe(false);
    expect(existsSync(mark), 'the model was asked').toBe(true);
  });

  it('a failing claude process lets the source write pass (fail-open) and says so on stderr', () => {
    runHook(SKILL_TDD, MODEL_ON);
    const run = runHook(EDIT_SOURCE, { ...MODEL_ON, STUB_MODE: 'fail' });
    expect(run.denied, `fail-open: ${run.detail}`).toBe(false);
    expect(existsSync(mark), 'the model was asked').toBe(true);
    expect(run.detail, 'the skipped check is visible on stderr').toContain('model check skipped');
    expect(run.detail, 'the exit code is named').toContain('exited with code 1');
  });

  it('a Bash command that writes a source file is refused by the model while the tdd skill is armed', () => {
    runHook(SKILL_TDD, MODEL_ON);
    const run = runHook(BASH_SOURCE('echo x > src/a.ts'), MODEL_ON);
    expect(run.denied, `refused by the model: ${run.detail}`).toBe(true);
    expect(run.reason).toContain('the test covers two behaviours');
  });

  it('a Bash command with several guarded targets asks the model once, not once per target', () => {
    runHook(SKILL_TDD, MODEL_ON);
    const run = runHook(BASH_SOURCE('sed -i s/a/b/ src/a.ts src/b.ts src/c.ts'), { ...MODEL_ON, STUB_ANSWER: 'ALLOW' });
    expect(run.denied, `allowed by the model: ${run.detail}`).toBe(false);
    expect(modelCalls(), 'one model call for the command').toBe(1);
  });

  it('a Bash command with the model check off does not ask the model', () => {
    runHook(SKILL_TDD, MODEL_ON);
    expect(runHook(BASH_SOURCE('echo x > src/a.ts'), {}).denied, 'model check off').toBe(false);
    expect(modelCalls()).toBe(0);
  });

  it('a Bash command without the tdd skill armed does not ask the model, and the write passes', () => {
    const run = runHook(BASH_SOURCE('echo x > src/a.ts'), MODEL_ON);
    expect(run.denied, `no skill, no refusal: ${run.detail}`).toBe(false);
    expect(modelCalls(), 'the model is not asked').toBe(0);
  });

  it('asks the model once for a patch that writes two source files, and names both', () => {
    runHook(SKILL_TDD, MODEL_ON);
    const promptFile = join(dir, 'patch-prompt.txt');
    const run = runHook({
      tool_name: 'mcp__plugin_oh-my-claudecode_t__apply_patch',
      tool_input: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Update File: src/b.ts\n@@\n-a\n+b\n*** End Patch' },
    }, { ...MODEL_ON, STUB_ANSWER: 'ALLOW', STUB_PROMPT: promptFile });
    expect(run.denied, `allowed by the model: ${run.detail}`).toBe(false);
    expect(readFileSync(mark, 'utf8').match(/called/g), 'one call for the whole patch').toHaveLength(1);
    expect(readFileSync(promptFile, 'utf8')).toContain('Files: src/a.ts, src/b.ts');
  });

  it('the default rule of the model check reaches the system prompt when instructions.md is absent', () => {
    runHook(SKILL_TDD, MODEL_ON);
    const argsFile = join(dir, 'claude-args.txt');
    const run = runHook(EDIT_SOURCE, { ...MODEL_ON, STUB_ANSWER: 'ALLOW', STUB_ARGS: argsFile });
    expect(run.denied, `allowed by the model: ${run.detail}`).toBe(false);
    expect(readFileSync(argsFile, 'utf8'), 'the default rule is in --system-prompt').toContain('A source change must follow a red run of the failing test for this change');
  });

  it('describes the test state as not red when a green run is newer than the red run', () => {
    runHook(SKILL_TDD, MODEL_ON);
    runHookOn('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npx vitest run' },
      tool_response: 'Error: Exit code 1\n FAIL  src/a.test.ts',
    }, MODEL_ON);
    runHookOn('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npx vitest run' },
      tool_response: 'Test Files 1 passed (1)\n Tests 6 passed (6)',
    }, MODEL_ON);
    const promptFile = join(dir, 'prompt.txt');
    const run = runHook(EDIT_SOURCE, { ...MODEL_ON, STUB_ANSWER: 'ALLOW', STUB_PROMPT: promptFile });
    expect(run.denied, `allowed by the model: ${run.detail}`).toBe(false);
    const prompt = readFileSync(promptFile, 'utf8');
    expect(prompt).toContain('Test state: no red test run after the last test edit');
    expect(prompt).not.toContain('Test state: the last test run was red after the last test edit');
  });

  it('without the tdd skill the model is not asked', () => {
    const run = runHook(EDIT_SOURCE, MODEL_ON);
    expect(run.denied, `no skill, no refusal: ${run.detail}`).toBe(false);
    expect(existsSync(mark), 'the stub was not called').toBe(false);
  });

  it('with OMC_TDD_GUARD=1 and no OMC_TDD_GUARD_MODEL a source write passes the order rule without asking the model', () => {
    runHook(SKILL_TDD, { OMC_TDD_GUARD: '1' });
    runHookOn('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: 'src/a.test.ts', old_string: 'a', new_string: 'b' },
      tool_response: { success: true },
    }, { OMC_TDD_GUARD: '1' });
    const run = runHook(EDIT_SOURCE, { OMC_TDD_GUARD: '1' });
    expect(run.denied, `the order rule allows the write; ${run.detail}`).toBe(false);
    expect(existsSync(mark), 'the model switch is off: the stub claude is not called').toBe(false);
  });

  it('without OMC_TDD_GUARD_MODEL=1 the model is not asked', () => {
    runHook(SKILL_TDD, {});
    const run = runHook(EDIT_SOURCE, {});
    expect(run.denied, `switch off: ${run.detail}`).toBe(false);
    expect(existsSync(mark), 'the stub was not called').toBe(false);
  });
});

describe('claude launcher (scripts/provider/lib/claude-child.cjs)', () => {
  it('reports a temporary directory that cannot be created as an error and does not reject', async () => {
    const { runClaudeChild } = require('../../scripts/provider/lib/claude-child.cjs');
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = join(dir, 'missing', 'tmp');
    try {
      const result = await runClaudeChild({ prompt: '', timeoutMs: 5000, env: { PATH: process.env.PATH ?? '' } });
      expect(result.error, 'the failed mkdtemp is reported in error').toBeTruthy();
      expect(result.code, 'no child was started').toBeNull();
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });

  it('stops a child that runs past its time limit and reports it as timed out', async () => {
    const { runClaudeChild } = require('../../scripts/provider/lib/claude-child.cjs');
    const hang = join(dir, 'hang-claude');
    writeFileSync(hang, '#!/usr/bin/env node\nsetTimeout(() => {}, 60000);\n');
    chmodSync(hang, 0o755);
    const result = await runClaudeChild({ binary: hang, prompt: '', timeoutMs: 300, env: { PATH: process.env.PATH ?? '' }, cwd: dir });
    expect(result.timedOut, 'the limit was hit').toBe(true);
  });

  it('skips generated provider shims on PATH and removes inherited team worker identity', async () => {
    const { runClaudeChild } = require('../../scripts/provider/lib/claude-child.cjs');
    const shimDir = join(dir, 'shims');
    const realDir = join(dir, 'real-bin');
    mkdirSync(shimDir, { recursive: true });
    mkdirSync(realDir, { recursive: true });
    const shimMark = join(dir, 'shim-called.txt');
    const shim = join(shimDir, 'claude');
    writeFileSync(shim, `#!/bin/sh\n# Generated provider shim "claude". Do not edit; rewritten on every start.\necho called > ${JSON.stringify(shimMark)}\nexit 9\n`);
    chmodSync(shim, 0o755);
    const real = join(realDir, 'claude');
    writeFileSync(real, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ worker: process.env.OMC_TEAM_WORKER ?? null, role: process.env.OMC_TEAM_ROLE ?? null, cwd: process.env.OMC_TEAM_WORKER_CWD ?? null, path: process.env.PATH ?? null }));\n`);
    chmodSync(real, 0o755);
    const result = await runClaudeChild({
      prompt: '',
      timeoutMs: 5000,
      env: {
        PATH: `${shimDir}${delimiter}${realDir}`,
        OMC_TEAM_WORKER: 'team/worker',
        OMC_TEAM_ROLE: 'executor',
        OMC_TEAM_WORKER_CWD: ws,
      },
    });
    expect(result.error).toBeNull();
    expect(result.code, result.stderr).toBe(0);
    expect(existsSync(shimMark), 'the generated shim is skipped').toBe(false);
    expect(JSON.parse(result.stdout)).toEqual({ worker: null, role: null, cwd: null, path: realDir });
  });

  it('skips non-executable and directory claude candidates on PATH', async () => {
    const { runClaudeChild } = require('../../scripts/provider/lib/claude-child.cjs');
    const nonExecDir = join(dir, 'nonexec-bin');
    const directoryDir = join(dir, 'dir-bin');
    const realDir = join(dir, 'real-bin');
    mkdirSync(nonExecDir, { recursive: true });
    mkdirSync(join(directoryDir, 'claude'), { recursive: true });
    mkdirSync(realDir, { recursive: true });
    writeFileSync(join(nonExecDir, 'claude'), '#!/bin/sh\nexit 9\n');
    chmodSync(join(nonExecDir, 'claude'), 0o644);
    const real = join(realDir, 'claude');
    writeFileSync(real, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ ok: true }));\n`);
    chmodSync(real, 0o755);
    const result = await runClaudeChild({
      prompt: '',
      timeoutMs: 5000,
      env: { PATH: `${nonExecDir}${delimiter}${directoryDir}${delimiter}${realDir}` },
    });
    expect(result.error).toBeNull();
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true });
  });

  it('gives the child no ANTHROPIC_* variables and DISABLE_OMC=1', async () => {
    const { runClaudeChild } = require('../../scripts/provider/lib/claude-child.cjs');
    const echo = join(dir, 'echo-claude');
    // ANTHROPIC_BASE_URL is also stripped as a provider key, so the names below are the ones only the ANTHROPIC_* loop removes.
    writeFileSync(echo, "#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ h: process.env.ANTHROPIC_CUSTOM_HEADERS ?? null, f: process.env.ANTHROPIC_FOO ?? null, a: process.env.ANTHROPIC_BASE_URL ?? null, d: process.env.DISABLE_OMC ?? null }));\n");
    chmodSync(echo, 0o755);
    const result = await runClaudeChild({ binary: echo, prompt: '', timeoutMs: 5000, env: { PATH: process.env.PATH ?? '', ANTHROPIC_CUSTOM_HEADERS: 'x-test: 1', ANTHROPIC_FOO: 'bar', ANTHROPIC_BASE_URL: 'https://example.invalid' }, cwd: dir });
    expect(JSON.parse(result.stdout)).toEqual({ h: null, f: null, a: null, d: '1' });
  });
});
