/**
 * TDD guard (OMC_TDD_GUARD). The PreToolUse hook refuses a write to a source file until the session has a test edit newer
 * than its last green run; the PostToolUse hook records the test edits. Both run through the production entries
 * `node scripts/run.cjs scripts/<hook>` with the payload on stdin, in a sandbox HOME and a project directory `ws`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const RUN_CJS = join('scripts', 'run.cjs');
const CHILD_TIMEOUT_MS = 30000;
const SID = 'tdd-guard-session';

let dir: string;
let ws: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tdd-guard-'));
  ws = join(dir, 'ws');
  mkdirSync(join(ws, 'src'), { recursive: true });
  writeFileSync(join(ws, 'src', 'a.ts'), 'export const a = 1;\n');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface HookRun {
  denied: boolean;
  reason: string;
  detail: string;
}

/** One hook on stdin in the project `ws`. The sandbox HOME keeps the state of the run inside the temporary directory. */
function runHook(script: string, payload: Record<string, unknown>, env: Record<string, string> = {}): HookRun {
  const run = spawnSync(process.execPath, [RUN_CJS, join('scripts', script)], {
    cwd: REPO,
    encoding: 'utf8',
    input: JSON.stringify({ session_id: SID, cwd: ws, ...payload }),
    env: { PATH: process.env.PATH ?? '', HOME: dir, OMC_JEV_LOG_DIR: dir, OMC_JEV_QUIET: '1', ...env },
    timeout: CHILD_TIMEOUT_MS,
  });
  const detail = run.error?.message ?? run.stderr;
  let output: { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } } = {};
  try {
    output = JSON.parse(run.stdout.trim());
  } catch {
    return { denied: false, reason: '', detail: `stdout is not one JSON object: ${run.stdout} ${detail}` };
  }
  const specific = output.hookSpecificOutput;
  return { denied: specific?.permissionDecision === 'deny', reason: specific?.permissionDecisionReason ?? '', detail };
}

const PRE_EDIT = (file: string) => runHook('pre-tool-enforcer.mjs', { tool_name: 'Edit', tool_input: { file_path: file, old_string: 'a', new_string: 'b' } }, TDD_ALWAYS);
const PRE_SKILL_TDD = (env: Record<string, string>) => runHook('pre-tool-enforcer.mjs', { tool_name: 'Skill', tool_input: { skill: 'tdd' } }, env);
/** A successful Edit, as the PostToolUse hook receives it. */
const POST_EDIT_OK = (file: string, env: Record<string, string>) => runHook('post-tool-verifier.mjs', {
  hook_event_name: 'PostToolUse',
  tool_name: 'Edit',
  tool_input: { file_path: file, old_string: 'a', new_string: 'b' },
  tool_response: { success: true },
}, env);

const TDD_ALWAYS = { OMC_TDD_GUARD: 'always' };
const TDD_ORDER = { OMC_TDD_GUARD: '1' };
const ORDER_REFUSAL = 'write the failing test first';

describe('TDD guard, order mode (OMC_TDD_GUARD=always) through the production hook entries', () => {
  it('refuses an Edit of a source file before any test edit', () => {
    const run = PRE_EDIT('src/a.ts');
    expect(run.denied, `permissionDecision is deny; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(ORDER_REFUSAL);
  });

  it('an Edit of a test file passes and does not open the way for the source file', () => {
    expect(PRE_EDIT('src/a.test.ts').denied, 'the test file is allowed').toBe(false);
    const run = PRE_EDIT('src/a.ts');
    expect(run.denied, 'the source file is still refused').toBe(true);
    expect(run.reason).toContain(ORDER_REFUSAL);
  });

  it('after a successful PostToolUse Edit of a test file the source file passes', () => {
    const post = POST_EDIT_OK('src/a.test.ts', TDD_ALWAYS);
    expect(post.detail, `the PostToolUse hook ends: ${post.detail}`).toBe('');
    expect(PRE_EDIT('src/a.ts').denied, 'the source file is allowed after the test edit').toBe(false);
  });

  it('allows a Markdown file, a file under test/ and vite.config.ts, and refuses none of them', () => {
    expect(PRE_EDIT('README.md').denied, 'README.md is not a source file').toBe(false);
    expect(PRE_EDIT('test/x.js').denied, 'test/x.js is a test path').toBe(false);
    expect(PRE_EDIT('vite.config.ts').denied, 'vite.config.ts is excluded as a config file').toBe(false);
  });
});

describe('TDD guard, arming by the tdd skill (OMC_TDD_GUARD=1)', () => {
  it('allows an Edit of a source file while the tdd skill was not invoked', () => {
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'Edit', tool_input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } }, TDD_ORDER);
    expect(run.denied, `no skill, no refusal; ${run.detail}`).toBe(false);
  });

  it('refuses an Edit of a source file once the tdd skill was invoked in the session', () => {
    PRE_SKILL_TDD(TDD_ORDER);
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'Edit', tool_input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } }, TDD_ORDER);
    expect(run.denied, `refused with the skill; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(ORDER_REFUSAL);
  });
});
