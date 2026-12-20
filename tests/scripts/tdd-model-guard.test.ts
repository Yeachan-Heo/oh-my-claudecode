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
import { join } from 'node:path';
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
function runHook(payload: Record<string, unknown>, env: Record<string, string>): HookRun {
  const run = spawnSync(process.execPath, [RUN_CJS, join('scripts', 'pre-tool-enforcer.mjs')], {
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

  it('without the tdd skill the model is not asked', () => {
    const run = runHook(EDIT_SOURCE, MODEL_ON);
    expect(run.denied, `no skill, no refusal: ${run.detail}`).toBe(false);
    expect(existsSync(mark), 'the stub was not called').toBe(false);
  });

  it('without OMC_TDD_GUARD_MODEL=1 the model is not asked', () => {
    runHook(SKILL_TDD, {});
    const run = runHook(EDIT_SOURCE, {});
    expect(run.denied, `switch off: ${run.detail}`).toBe(false);
    expect(existsSync(mark), 'the stub was not called').toBe(false);
  });
});

describe('claude launcher (scripts/provider/lib/claude-child.cjs)', () => {
  it('stops a child that runs past its time limit and reports it as timed out', async () => {
    const { runClaudeChild } = require('../../scripts/provider/lib/claude-child.cjs');
    const hang = join(dir, 'hang-claude');
    writeFileSync(hang, '#!/usr/bin/env node\nsetTimeout(() => {}, 60000);\n');
    chmodSync(hang, 0o755);
    const result = await runClaudeChild({ binary: hang, prompt: '', timeoutMs: 300, env: { PATH: process.env.PATH ?? '' }, cwd: dir });
    expect(result.timedOut, 'the limit was hit').toBe(true);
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
