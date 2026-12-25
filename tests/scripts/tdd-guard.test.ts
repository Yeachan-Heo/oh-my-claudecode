/**
 * TDD guard (OMC_TDD_GUARD). The PreToolUse hook refuses a write to a source file until the session has a test edit newer
 * than its last green run; the PostToolUse hook records the test edits. Both run through the production entries
 * `node scripts/run.cjs scripts/<hook>` with the payload on stdin, in a sandbox HOME and a project directory `ws`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const detail = run.error?.message ?? (run.status === 0 ? run.stderr : `hook exited with status ${run.status}: ${run.stderr}`);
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

/** The same hook run, asynchronously, so that two of them can write the state at the same time. */
function runHookAsync(script: string, payload: Record<string, unknown>, env: Record<string, string>): Promise<HookRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUN_CJS, join('scripts', script)], {
      cwd: REPO,
      env: { PATH: process.env.PATH ?? '', HOME: dir, OMC_JEV_LOG_DIR: dir, OMC_JEV_QUIET: '1', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', () => {
      try {
        const output = JSON.parse(stdout.trim());
        resolve({ denied: output.hookSpecificOutput?.permissionDecision === 'deny', reason: output.hookSpecificOutput?.permissionDecisionReason ?? '', detail: stderr });
      } catch {
        resolve({ denied: false, reason: '', detail: `stdout: ${stdout} stderr: ${stderr}` });
      }
    });
    child.stdin.end(JSON.stringify({ session_id: SID, cwd: ws, ...payload }));
  });
}

/** A PostToolUse of a Bash command with the given tool response (a string). */
const POST_BASH = (command: string, response: string, env: Record<string, string>) => runHook('post-tool-verifier.mjs', {
  hook_event_name: 'PostToolUse',
  tool_name: 'Bash',
  tool_input: { command },
  tool_response: response,
}, env);
/** A PostToolUse of a Bash command with a structured Claude Code result object. */
const POST_BASH_STRUCTURED = (command: string, response: Record<string, unknown>, env: Record<string, string>) => runHook('post-tool-verifier.mjs', {
  hook_event_name: 'PostToolUse',
  tool_name: 'Bash',
  tool_input: { command },
  tool_response: response,
}, env);
/** A PostToolUse of a background Bash call: the response announces the task id. */
const START_BACKGROUND_BASH = (command: string, taskId: string, env: Record<string, string>) => runHook('post-tool-verifier.mjs', {
  hook_event_name: 'PostToolUse',
  tool_name: 'Bash',
  tool_input: { command, run_in_background: true },
  tool_response: `Command running in background with ID: ${taskId}. Output is being written to: /tmp/${taskId}.output.`,
}, env);
/** A PostToolUse of a Read call, for example reading a background task's output file. */
const READ_FILE = (filePath: string, response: string, env: Record<string, string>) => runHook('post-tool-verifier.mjs', {
  hook_event_name: 'PostToolUse',
  tool_name: 'Read',
  tool_input: { file_path: filePath },
  tool_response: response,
}, env);
/** A PostToolUse of a TaskOutput call retrieving the background task result. */
const READ_BACKGROUND_OUTPUT = (taskId: string, response: string, env: Record<string, string>) => runHook('post-tool-verifier.mjs', {
  hook_event_name: 'PostToolUse',
  tool_name: 'TaskOutput',
  tool_input: { task_id: taskId },
  tool_response: response,
}, env);
/** A PostToolUseFailure of a TaskOutput call. */
const FAIL_BACKGROUND_OUTPUT = (taskId: string, error: string, env: Record<string, string>) => runHook('post-tool-use-failure.mjs', {
  hook_event_name: 'PostToolUseFailure',
  tool_name: 'TaskOutput',
  tool_input: { task_id: taskId },
  error,
  is_interrupt: false,
}, env);

/** A PostToolUseFailure of a Bash command: Claude Code reports a non-zero exit this way. */
const FAIL_BASH = (command: string, env: Record<string, string>) => runHook('post-tool-use-failure.mjs', {
  hook_event_name: 'PostToolUseFailure',
  tool_name: 'Bash',
  tool_input: { command },
  error: 'Error: Exit code 1',
  is_interrupt: false,
}, env);

const TDD_ALWAYS = { OMC_TDD_GUARD: 'always' };
const TDD_ORDER = { OMC_TDD_GUARD: '1' };
const ORDER_REFUSAL = 'write the failing test first';
// Test commands of the forms that isTestCommand accepts (scripts/lib/tdd-guard.mjs), one per form.
const TEST_FORMS = [
  'npm run test',
  'pnpm run test:unit',
  'yarn run test',
  'bun run test',
  'pnpm exec vitest run',
  'uv run pytest',
  'make test',
  'mvn test',
  './gradlew test',
  'dotnet test',
  'deno test',
  'node --test',
  'cd pkg && npm test',
];

describe('TDD guard, order mode (OMC_TDD_GUARD=always) through the production hook entries', () => {
  it('judges the target of offload_task like a write of that file', () => {
    const call = (target: string) => runHook('pre-tool-enforcer.mjs', {
      tool_name: 'mcp__t__offload_task',
      tool_input: { task: 'gen', text: 'x', files: ['src/a.ts'], target },
    }, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the control: an Edit of the source is refused').toBe(true);
    const run = call('src/a.ts');
    expect(run.denied, run.detail).toBe(true);
    expect(call('').denied).toBe(false);
  });

  it('classifies writes against the project root when the payload cwd is a subdirectory', () => {
    execFileSync('git', ['init', '-q'], { cwd: ws });
    mkdirSync(join(ws, 'pkg'), { recursive: true });
    const sub = join(ws, 'pkg');
    const siblingSource = runHook('pre-tool-enforcer.mjs', {
      cwd: sub,
      tool_name: 'Edit',
      tool_input: { file_path: join(ws, 'src', 'a.ts'), old_string: 'a', new_string: 'b' },
    }, TDD_ALWAYS);
    expect(siblingSource.denied, 'a sibling source edit is guarded from a subdirectory cwd too').toBe(true);
    const post = runHook('post-tool-verifier.mjs', {
      cwd: sub,
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: join(ws, 'src', 'a.test.ts'), old_string: 'a', new_string: 'b' },
      tool_response: { success: true },
    }, TDD_ALWAYS);
    expect(post.detail, `the PostToolUse hook ends: ${post.detail}`).toBe('');
    const afterTest = runHook('pre-tool-enforcer.mjs', {
      cwd: sub,
      tool_name: 'Edit',
      tool_input: { file_path: join(ws, 'src', 'a.ts'), old_string: 'a', new_string: 'b' },
    }, TDD_ALWAYS);
    expect(afterTest.denied, 'the sibling test edit is recorded and lets the source edit through').toBe(false);
  });

  it('refuses an apply_patch or text_edit of a source file before any test edit, as it refuses an Edit', () => {
    const patch = runHook('pre-tool-enforcer.mjs', {
      cwd: ws,
      tool_name: 'mcp__plugin_oh-my-claudecode_t__apply_patch',
      tool_input: { input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** End Patch' },
    }, TDD_ALWAYS);
    expect(patch.denied, `apply_patch is guarded: ${patch.detail}`).toBe(true);
    expect(patch.reason).toContain('no test file was edited yet');
    const edit = runHook('pre-tool-enforcer.mjs', {
      cwd: ws,
      tool_name: 'mcp__plugin_oh-my-claudecode_t__text_edit',
      tool_input: { path: 'src/a.ts', old_string: 'a', new_string: 'b' },
    }, TDD_ALWAYS);
    expect(edit.denied, `text_edit is guarded: ${edit.detail}`).toBe(true);
    expect(edit.reason).toContain('no test file was edited yet');
  });

  it('does not guard apply_patch or text_edit of a file without an extension, or of a directory', () => {
    mkdirSync(join(ws, 'lib', 'pkg.core'), { recursive: true });
    const writes = [
      { tool_name: 'mcp__plugin_oh-my-claudecode_t__apply_patch', tool_input: { input: '*** Begin Patch\n*** Update File: Makefile\n@@\n-a\n+b\n*** End Patch' } },
      { tool_name: 'mcp__plugin_oh-my-claudecode_t__apply_patch', tool_input: { input: '*** Begin Patch\n*** Add File: Dockerfile\n+FROM scratch\n*** End Patch' } },
      { tool_name: 'mcp__plugin_oh-my-claudecode_t__apply_patch', tool_input: { input: '*** Begin Patch\n*** Update File: LICENSE\n@@\n-a\n+b\n*** End Patch' } },
      { tool_name: 'mcp__plugin_oh-my-claudecode_t__apply_patch', tool_input: { input: '*** Begin Patch\n*** Update File: lib/pkg.core\n@@\n-a\n+b\n*** End Patch' } },
      { tool_name: 'mcp__plugin_oh-my-claudecode_t__text_edit', tool_input: { path: 'Makefile', old_string: 'a', new_string: 'b' } },
    ];
    for (const write of writes) {
      const run = runHook('pre-tool-enforcer.mjs', { cwd: ws, ...write }, TDD_ALWAYS);
      expect(run.denied, `${JSON.stringify(write.tool_input)} is not a source file: ${run.detail}`).toBe(false);
    }
  });

  it('counts a test edit made by apply_patch as a test edit, so the source edit goes through', () => {
    const post = runHook('post-tool-verifier.mjs', {
      cwd: ws,
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__plugin_oh-my-claudecode_t__apply_patch',
      tool_input: { input: '*** Begin Patch\n*** Add File: src/a.test.ts\n+x\n*** End Patch' },
      tool_response: { success: true },
    }, TDD_ALWAYS);
    expect(post.detail, `the PostToolUse hook ends: ${post.detail}`).toBe('');
    const source = runHook('pre-tool-enforcer.mjs', {
      cwd: ws,
      tool_name: 'Edit',
      tool_input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
    }, TDD_ALWAYS);
    expect(source.denied, `the patch test edit is recorded: ${source.reason}`).toBe(false);
  });

  it('takes the project root of a patch from CLAUDE_PROJECT_DIR, not from the cwd of the call', () => {
    mkdirSync(join(ws, 'sub'));
    const patch = runHook('pre-tool-enforcer.mjs', {
      cwd: join(ws, 'sub'),
      tool_name: 'mcp__plugin_oh-my-claudecode_t__apply_patch',
      tool_input: { input: `*** Begin Patch\n*** Update File: ${join(ws, 'src', 'a.ts')}\n@@\n-a\n+b\n*** End Patch` },
    }, { ...TDD_ALWAYS, CLAUDE_PROJECT_DIR: ws });
    expect(patch.denied, `the source of the project is guarded from a subdirectory: ${patch.detail}`).toBe(true);
    expect(patch.reason).toContain('no test file was edited yet');
  });

  it('does not count a Delete File header of a patch as a test edit', () => {
    const post = runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__plugin_oh-my-claudecode_t__apply_patch',
      tool_input: { input: '*** Begin Patch\n*** Delete File: src/a.test.ts\n*** End Patch' },
      tool_response: { success: true },
    }, TDD_ALWAYS);
    expect(post.detail, `the PostToolUse hook ends: ${post.detail}`).toBe('');
    const source = PRE_EDIT('src/a.ts');
    expect(source.denied, `the deleted test is not a test edit: ${source.reason}`).toBe(true);
    expect(source.reason).toContain('no test file was edited yet');
  });

  it('refuses an Edit of a source file before any test edit', () => {
    const run = PRE_EDIT('src/a.ts');
    expect(run.denied, `permissionDecision is deny; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(ORDER_REFUSAL);
  });

  it('says that no test file was edited yet when there is no green run and no test edit', () => {
    const run = PRE_EDIT('src/a.ts');
    expect(run.denied, `refused; ${run.detail}`).toBe(true);
    expect(run.reason).toContain('no test file was edited yet');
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

  it('after a successful PostToolUse MultiEdit of a test file the source file passes', () => {
    const post = runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'MultiEdit',
      tool_input: { file_path: 'src/a.test.ts', edits: [{ old_string: 'a', new_string: 'b' }] },
      tool_response: { success: true },
    }, TDD_ALWAYS);
    expect(post.detail, `the PostToolUse hook ends: ${post.detail}`).toBe('');
    expect(PRE_EDIT('src/a.ts').denied, 'MultiEdit is a write the guard counts: the source file is allowed').toBe(false);
  });

  it('after a successful PostToolUse NotebookEdit of a test notebook the source file passes', () => {
    const post = runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'NotebookEdit',
      tool_input: { notebook_path: 'tests/a.ipynb', new_source: 'x = 1' },
      tool_response: { success: true },
    }, TDD_ALWAYS);
    expect(post.detail, `the PostToolUse hook ends: ${post.detail}`).toBe('');
    expect(PRE_EDIT('src/a.ts').denied, 'NotebookEdit is a write the guard counts: the source file is allowed').toBe(false);
  });

  it('allows a Markdown file, a file under test/ and vite.config.ts, and refuses none of them', () => {
    expect(PRE_EDIT('README.md').denied, 'README.md is not a source file').toBe(false);
    expect(PRE_EDIT('test/x.js').denied, 'test/x.js is a test path').toBe(false);
    expect(PRE_EDIT('vite.config.ts').denied, 'vite.config.ts is excluded as a config file').toBe(false);
  });
});

describe('TDD guard, green and red runs recorded by the PostToolUse hooks (order mode, always)', () => {
  const PASS = 'Test Files 1 passed (1)\n Tests 6 passed (6)';
  const FAILED_OUTPUT = 'Error: Exit code 1\n FAIL  src/a.test.ts > a > adds\n Tests 1 failed (1)';
  /** A test file was edited: the next code write is allowed, until a green run. */
  const editTest = () => POST_EDIT_OK('src/a.test.ts', TDD_ALWAYS);

  it('a successful test run after the test edit records green, so the next code write is refused', () => {
    editTest();
    expect(PRE_EDIT('src/a.ts').denied, 'before the run the source file is allowed').toBe(false);
    POST_BASH('npx vitest run', PASS, TDD_ALWAYS);
    const run = PRE_EDIT('src/a.ts');
    expect(run.denied, `after the green run ${run.detail}`).toBe(true);
    expect(run.reason).toContain(ORDER_REFUSAL);
  });

  it('a background test launch alone records no green; the TaskOutput result records it', () => {
    editTest();
    const launch = START_BACKGROUND_BASH('npx vitest run', 'bg-pass', TDD_ALWAYS);
    expect(launch.detail, `launch hook ends: ${launch.detail}`).toBe('');
    expect(PRE_EDIT('src/a.ts').denied, 'the launch is not yet a result: the source file stays allowed').toBe(false);
    READ_BACKGROUND_OUTPUT('bg-pass', 'Test Files 1 passed (1)\n Tests 6 passed (6)', TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the completed green task refuses the source file').toBe(true);
  });

  it('a background TaskOutput failure records red and not green', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-fail', TDD_ALWAYS);
    READ_BACKGROUND_OUTPUT('bg-fail', 'Error: Exit code 1\n FAIL  src/a.test.ts > a > adds', TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the failed task is red, not green').toBe(false);
  });

  it('a background TaskOutput failure envelope records red, and a PostToolUseFailure does too', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-envelope', TDD_ALWAYS);
    READ_BACKGROUND_OUTPUT('bg-envelope', '<task_id>bg-envelope</task_id>\n<status>failed</status>\n<result>Tests 1 failed</result>', TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the failed task is red, not green').toBe(false);

    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-error', TDD_ALWAYS);
    FAIL_BACKGROUND_OUTPUT('bg-error', 'Error: Exit code 1', TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the failed task output is red, not green').toBe(false);
  });

  it('the next test edit after a green run opens the way for the source file again', () => {
    editTest();
    POST_BASH('npx vitest run', PASS, TDD_ALWAYS);
    editTest();
    expect(PRE_EDIT('src/a.ts').denied, 'a new test edit allows the source file').toBe(false);
  });

  it.each(TEST_FORMS)('the test form %s records a green run', (command) => {
    editTest();
    POST_BASH(command, PASS, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, `${command} records green, so the source file is refused again`).toBe(true);
  });

  it.each([
    ['a pipe', 'npx vitest run | tee log'],
    ['|| true', 'npm test || true'],
    ['a semicolon after the test command', 'npm test; echo done'],
    ['a command that is not a test run', 'ls'],
  ])('%s after the test edit records no green run', (_label, command) => {
    editTest();
    POST_BASH(command, PASS, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, `${command} leaves the file unmarked`).toBe(false);
  });

  it('a test run whose output shows a failure records red, not green', () => {
    editTest();
    POST_BASH('npx vitest run', FAILED_OUTPUT, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'no green run: the source file is still allowed').toBe(false);
  });

  it('a progress read retains the mapping until a terminal passing read records green', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-progress-pass', TDD_ALWAYS);
    READ_FILE('/tmp/bg-progress-pass.output', 'RUN  v4.1.11\ncollecting tests...', TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'a progress read is not a green result').toBe(false);
    READ_FILE('/tmp/bg-progress-pass.output', PASS, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the terminal passing read records green').toBe(true);
  });

  it('a passing background result read from its output file records green over an earlier red', () => {
    editTest();
    FAIL_BASH('npx vitest run', TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'red allows the source file').toBe(false);
    START_BACKGROUND_BASH('npx vitest run', 'bg-read-pass', TDD_ALWAYS);
    READ_FILE('/tmp/bg-read-pass.output', PASS, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the green result from the output file refuses the source file').toBe(true);
  });

  it('a structured Bash failure object records red, not green', () => {
    editTest();
    POST_BASH_STRUCTURED('npx vitest run', { stdout: '', stderr: FAILED_OUTPUT, interrupted: false }, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the failure in stderr is red, not green').toBe(false);
  });

  it('a structured interrupted Bash result records no green', () => {
    editTest();
    POST_BASH_STRUCTURED('npx vitest run', { stdout: PASS, stderr: '', interrupted: true }, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'an interrupted run does not mark green').toBe(false);
  });

  it('a failed test run (PostToolUseFailure) records red, not green', () => {
    editTest();
    FAIL_BASH('npx vitest run', TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'no green run: the source file is still allowed').toBe(false);
  });

  it('two processes that write the state at the same time leave a valid file with both stamps', async () => {
    const [edit, green] = await Promise.all([
      runHookAsync('post-tool-verifier.mjs', { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: 'src/a.test.ts', old_string: 'a', new_string: 'b' }, tool_response: { success: true } }, TDD_ALWAYS),
      runHookAsync('post-tool-verifier.mjs', { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npx vitest run' }, tool_response: PASS }, TDD_ALWAYS),
    ]);
    expect(edit.detail, 'the first process ends cleanly').toBe('');
    expect(green.detail, 'the second process ends cleanly').toBe('');
    const state = JSON.parse(readFileSync(findStateFile(), 'utf8')) as Record<string, unknown>;
    expect(typeof state.lastTestEditAt, 'the test edit stamp survives').toBe('number');
    expect(typeof state.lastGreenAt, 'the green stamp survives').toBe('number');
  });
});

/** The one tdd-guard.json that the hooks wrote in the sandbox. */
function findStateFile(): string {
  const found: string[] = [];
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.name === 'tdd-guard.json') found.push(child);
    }
  };
  walk(dir);
  expect(found, 'exactly one tdd-guard.json in the sandbox').toHaveLength(1);
  return found[0];
}

describe('TDD guard, strict mode (OMC_TDD_GUARD=always-strict) through the production hook entries', () => {
  const STRICT = { OMC_TDD_GUARD: 'always-strict' };
  const PASS = 'Test Files 1 passed (1)\n Tests 6 passed (6)';
  const FAILED_OUTPUT = 'Error: Exit code 1\n FAIL  src/a.test.ts > a > adds\n Tests 1 failed (1)';
  const STRICT_TEXT = 'run the test and watch it fail';
  const editTest = () => POST_EDIT_OK('src/a.test.ts', STRICT);
  const preEditSource = () => runHook('pre-tool-enforcer.mjs', { tool_name: 'Edit', tool_input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } }, STRICT);
  /** A new red in the background: a fresh test edit, the run started (denied until its output is read), then the failing output records red. */
  const PROVE_BACKGROUND_RED = (command: string, taskId: string, failingOutput: string) => {
    editTest();
    expect(preEditSource().denied, `${command}: the new test edit needs a red run`).toBe(true);
    START_BACKGROUND_BASH(command, taskId, STRICT);
    expect(preEditSource().denied, `${command}: the background run is still pending`).toBe(true);
    READ_FILE(`/tmp/${taskId}.output`, failingOutput, STRICT);
    expect(preEditSource().denied, `${command}: the failing output records red`).toBe(false);
  };

  it('refuses a source write after a test edit until a red run, and the refusal says to run the test without a pipe', () => {
    editTest();
    const run = preEditSource();
    expect(run.denied, `no red run yet ${run.detail}`).toBe(true);
    expect(run.reason).toContain(STRICT_TEXT);
    expect(run.reason).toContain('pipe');
    expect(run.reason).toContain('npm run test');
  });

  it.each(TEST_FORMS)('the test form %s records a red run after a failure', (command) => {
    editTest();
    FAIL_BASH(command, STRICT);
    expect(preEditSource().denied, `${command} records red, so the source file passes`).toBe(false);
  });

  it('a passing run whose output says exit code: 1 in the middle of a line is not a red run', () => {
    editTest();
    POST_BASH('npx vitest run', `${PASS}\n returns exit code: 1 on bad input`, STRICT);
    expect(preEditSource().denied, 'no red run: the source write stays refused').toBe(true);
  });

  it('a failed test run (PostToolUseFailure) after the test edit lets the source write pass', () => {
    editTest();
    FAIL_BASH('npx vitest run', STRICT);
    expect(preEditSource().denied, 'the red run is newer than the test edit').toBe(false);
  });

  it('preserves completion ordering across overlapping background runs: red then green', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-overlap-fail', STRICT);
    START_BACKGROUND_BASH('npx vitest run', 'bg-overlap-pass', STRICT);
    READ_BACKGROUND_OUTPUT('bg-overlap-fail', 'Error: Exit code 1\n FAIL  src/a.test.ts', STRICT);
    expect(preEditSource().denied, 'the first failed background run records red').toBe(false);
    READ_BACKGROUND_OUTPUT('bg-overlap-pass', PASS, STRICT);
    expect(preEditSource().denied, 'the later passing background run supersedes red').toBe(true);
  });

  it('preserves completion ordering across overlapping background runs: green then red', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-overlap-pass-first', STRICT);
    START_BACKGROUND_BASH('npx vitest run', 'bg-overlap-fail-second', STRICT);
    READ_BACKGROUND_OUTPUT('bg-overlap-pass-first', PASS, STRICT);
    expect(preEditSource().denied, 'the first passing background run records green').toBe(true);
    READ_BACKGROUND_OUTPUT('bg-overlap-fail-second', 'Error: Exit code 1\n FAIL  src/a.test.ts', STRICT);
    expect(preEditSource().denied, 'the later failed background run supersedes green').toBe(false);
  });

  it('rejects an older background failure retrieved after a newer passing run', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-order-old-fail', STRICT);
    START_BACKGROUND_BASH('npx vitest run', 'bg-order-new-pass', STRICT);
    READ_BACKGROUND_OUTPUT('bg-order-new-pass', PASS, STRICT);
    expect(preEditSource().denied, 'the newer passing run refuses the source write').toBe(true);
    READ_BACKGROUND_OUTPUT('bg-order-old-fail', 'Error: Exit code 1\n FAIL  src/a.test.ts', STRICT);
    expect(preEditSource().denied, 'the old failure retrieved later cannot override the newer green run').toBe(true);
  });

  it('rejects an older background pass retrieved after a newer failing run', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-order-old-pass', STRICT);
    START_BACKGROUND_BASH('npx vitest run', 'bg-order-new-fail', STRICT);
    READ_BACKGROUND_OUTPUT('bg-order-new-fail', 'Error: Exit code 1\n FAIL  src/a.test.ts', STRICT);
    expect(preEditSource().denied, 'the newer failed run allows the source write').toBe(false);
    READ_BACKGROUND_OUTPUT('bg-order-old-pass', PASS, STRICT);
    expect(preEditSource().denied, 'the old pass retrieved later cannot override the newer failed run').toBe(false);
  });

  it('records red when a real test failure mentions filesystem errors', () => {
    editTest();
    runHook('post-tool-use-failure.mjs', {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
      error: 'Error: Exit code 1\nFAIL src/a.test.ts\nError: EACCES: permission denied\nTests 1 failed (1)',
      is_interrupt: false,
    }, STRICT);
    expect(preEditSource().denied, 'the explicit failed test summary records red').toBe(false);
  });

  it('accepts one test command with boundary newlines but rejects a newline separator', () => {
    editTest();
    FAIL_BASH('\nnode --test\n', STRICT);
    expect(preEditSource().denied, 'boundary newlines around one test command record red').toBe(false);
  });

  it('rejects a newline-separated second command', () => {
    editTest();
    FAIL_BASH('node --test\nfalse', STRICT);
    expect(preEditSource().denied, 'a separator between commands is not accepted as a red run').toBe(true);
  });

  it('does not record red when a shell redirection fails before the test starts', () => {
    editTest();
    runHook('post-tool-use-failure.mjs', {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'node --test > missing/output.log' },
      error: 'Error: Exit code 1\nbash: line 1: missing/output.log: No such file or directory',
      is_interrupt: false,
    }, STRICT);
    expect(preEditSource().denied, 'a failed redirection is setup, not a red test run').toBe(true);
  });

  it('does not record red when the accepted leading cd setup fails before tests run', () => {
    editTest();
    runHook('post-tool-use-failure.mjs', {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'cd missing-dir && node --test' },
      error: 'Error: Exit code 1\nbash: line 1: cd: missing-dir: No such file or directory',
      is_interrupt: false,
    }, STRICT);
    expect(preEditSource().denied, 'a failed cd setup is not a red test run').toBe(true);
    FAIL_BASH('cd pkg && npm test', STRICT);
    expect(preEditSource().denied, 'an accepted test command that actually exits 1 still records red').toBe(false);
  });

  it('retains a background test mapping announced only with its output file', () => {
    editTest();
    FAIL_BASH('npx vitest run', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npx vitest run', run_in_background: true },
      tool_response: 'Command running in background. Output is being written to: /tmp/tasks/abcdef123456.output',
    }, STRICT);
    READ_FILE('/tmp/tasks/abcdef123456.output', PASS, STRICT);
    expect(preEditSource().denied, 'the completed pass read records green and refuses the source edit').toBe(true);
  });

  it('does not consume a background TAP mapping on an individual subtest success', () => {
    editTest();
    FAIL_BASH('node --test', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('node --test', 'bg-tap-stream', STRICT);
    READ_FILE('/tmp/bg-tap-stream.output', 'TAP version 13\nok 1 - first\n', STRICT);
    expect(preEditSource().denied, 'an individual ok line is not a whole-run result').toBe(false);
    READ_FILE('/tmp/bg-tap-stream.output', 'TAP version 13\nok 1 - first\nnot ok 2 - second\n1..2\n# pass 1\n# fail 1', STRICT);
    expect(preEditSource().denied, 'the final failing TAP output still records red').toBe(false);
  });

  it('records red for a pytest summary with failed and passed counts', () => {
    editTest();
    FAIL_BASH('pytest -q --tb=no --no-summary', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('pytest -q --tb=no --no-summary', 'bg-pytest-mixed', STRICT);
    runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: { file_path: '/tmp/bg-pytest-mixed.output' },
      tool_response: {
        type: 'text',
        file: {
          filePath: '/tmp/bg-pytest-mixed.output',
          content: 'F. [100%]\n1 failed, 1 passed in 0.01s\n',
        },
      },
    }, STRICT);
    expect(preEditSource().denied, 'the failed pytest count must not be accepted as green').toBe(false);
  });

  it('records green for a complete TAP background run', () => {
    editTest();
    START_BACKGROUND_BASH('node --test', 'bg-tap-complete', STRICT);
    READ_FILE('/tmp/bg-tap-complete.output', 'TAP version 13\nok 1 - first\n1..1\n# tests 1\n# pass 1\n# fail 0', STRICT);
    expect(preEditSource().denied, 'the whole-run TAP pass summary records green').toBe(true);
  });

  it('records green for a completed single-package background Go test run', () => {
    editTest();
    FAIL_BASH('go test ./pkg', STRICT);
    expect(preEditSource().denied, 'red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('go test ./pkg', 'bg-go-pass', STRICT);
    runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: { file_path: '/tmp/bg-go-pass.output' },
      tool_response: {
        type: 'text',
        file: {
          filePath: '/tmp/bg-go-pass.output',
          content: 'ok  \texample.com/pkg\t0.002s\n',
        },
      },
    }, STRICT);
    expect(preEditSource().denied, 'the Go ok summary records green').toBe(true);
  });

  it('a background go test whose redirection 2>&1 is not a package target counts only the package', () => {
    editTest();
    FAIL_BASH('go test ./pkg 2>&1', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('go test ./pkg 2>&1', 'bg-go-redirect', STRICT);
    READ_FILE('/tmp/bg-go-redirect.output', 'ok  \texample.com/pkg\t0.002s\n', STRICT);
    expect(preEditSource().denied, 'the single package summary records green').toBe(true);
  });

  it('a background go test ./... 2>&1 counts its packages without the redirection target', () => {
    editTest();
    writeFileSync(join(ws, 'main.go'), 'package main\n');
    FAIL_BASH('go test ./... 2>&1', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('go test ./... 2>&1', 'bg-go-redirect-all', STRICT);
    READ_FILE('/tmp/bg-go-redirect-all.output', 'ok  \texample.com/root\t0.002s\n', STRICT);
    expect(preEditSource().denied, 'the one package of the module records green').toBe(true);
  });

  it('preserves Go package targets after value-less build flags', () => {
    editTest();
    FAIL_BASH('go test -trimpath ./...', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('go test -trimpath ./...', 'bg-go-trimpath', STRICT);
    READ_FILE('/tmp/bg-go-trimpath.output', 'ok  \texample.com/a\t0.002s\n', STRICT);
    expect(preEditSource().denied, 'the first package does not record green').toBe(false);
    READ_FILE('/tmp/bg-go-trimpath.output', 'ok  \texample.com/a\t0.002s\n--- FAIL: TestB (0.00s)\nFAIL\texample.com/b\t0.003s\n', STRICT);
    expect(preEditSource().denied, 'the remaining package failure records red').toBe(false);
    PROVE_BACKGROUND_RED('go test -trimpath ./...', 'bg-go-trimpath-red', 'ok  \texample.com/a\t0.002s\n--- FAIL: TestB (0.00s)\nFAIL\texample.com/b\t0.003s\n');
  });

  it('excludes Go option values from expected package targets', () => {
    editTest();
    FAIL_BASH('go test -run TestA ./...', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    writeFileSync(join(ws, 'main.go'), 'package main\n');
    START_BACKGROUND_BASH('go test -run TestA ./...', 'bg-go-run-flag', STRICT);
    READ_FILE('/tmp/bg-go-run-flag.output', 'ok  \texample.com/root\t0.002s\n', STRICT);
    expect(preEditSource().denied, 'the option value is not counted as a package target').toBe(true);
  });

  it('excludes build-constrained Go packages from the expected package count', () => {
    editTest();
    FAIL_BASH('go test ./...', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    writeFileSync(join(ws, 'main.go'), 'package main\n');
    const excludedOs = process.platform === 'win32' ? 'linux' : 'windows';
    mkdirSync(join(ws, 'windows-only'), { recursive: true });
    writeFileSync(join(ws, 'windows-only', `child_${excludedOs}.go`), 'package child\n');
    mkdirSync(join(ws, 'tagged'), { recursive: true });
    writeFileSync(join(ws, 'tagged', 'child.go'), `//go:build ${excludedOs}\n\npackage tagged\n`);
    START_BACKGROUND_BASH('go test ./...', 'bg-go-build-constraints', STRICT);
    READ_FILE('/tmp/bg-go-build-constraints.output', 'ok  \texample.com/root\t0.002s\n', STRICT);
    expect(preEditSource().denied, 'build-ineligible packages are not counted').toBe(true);
  });

  it('counts Go packages selected by the invocation build tags', () => {
    editTest();
    FAIL_BASH('go test -tags=integration ./...', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    writeFileSync(join(ws, 'main.go'), 'package main\n');
    mkdirSync(join(ws, 'tagged'), { recursive: true });
    writeFileSync(join(ws, 'tagged', 'child.go'), '//go:build integration\n\npackage tagged\n');
    START_BACKGROUND_BASH('go test -tags=integration ./...', 'bg-go-tags', STRICT);
    READ_FILE('/tmp/bg-go-tags.output', 'ok  \texample.com/root\t0.002s\n', STRICT);
    expect(preEditSource().denied, 'the tagged package is still pending').toBe(false);
    READ_FILE('/tmp/bg-go-tags.output', 'ok  \texample.com/root\t0.002s\nok  \texample.com/tagged\t0.002s\n', STRICT);
    expect(preEditSource().denied, 'both package summaries record green').toBe(true);
  });

  it('counts Go packages guarded by the toolchain release tag', () => {
    editTest();
    FAIL_BASH('go test ./...', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    writeFileSync(join(ws, 'go.mod'), 'module example.com/root\n\ngo 1.18\n');
    writeFileSync(join(ws, 'main.go'), 'package main\n');
    mkdirSync(join(ws, 'versioned'), { recursive: true });
    writeFileSync(join(ws, 'versioned', 'child.go'), '//go:build go1.18\n\npackage versioned\n');
    START_BACKGROUND_BASH('go test ./...', 'bg-go-toolchain', STRICT);
    READ_FILE('/tmp/bg-go-toolchain.output', 'ok  \texample.com/root\t0.002s\n', STRICT);
    expect(preEditSource().denied, 'the release-tagged package is still pending').toBe(false);
    READ_FILE('/tmp/bg-go-toolchain.output', 'ok  \texample.com/root\t0.002s\nok  \texample.com/versioned\t0.002s\n', STRICT);
    expect(preEditSource().denied, 'both package summaries record green').toBe(true);
  });

  it('excludes nested Go modules from the expected package count', () => {
    editTest();
    FAIL_BASH('go test ./...', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    writeFileSync(join(ws, 'main.go'), 'package main\n');
    mkdirSync(join(ws, 'nested'), { recursive: true });
    writeFileSync(join(ws, 'nested', 'go.mod'), 'module example.com/nested\n');
    writeFileSync(join(ws, 'nested', 'nested.go'), 'package nested\n');
    START_BACKGROUND_BASH('go test ./...', 'bg-go-nested-module', STRICT);
    READ_FILE('/tmp/bg-go-nested-module.output', 'ok  \texample.com/root\t0.002s\n', STRICT);
    expect(preEditSource().denied, 'the root package completion records green').toBe(true);
  });

  it('counts explicit Go targets alongside wildcard targets', () => {
    editTest();
    FAIL_BASH('go test ./fast/... ./slow', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('go test ./fast/... ./slow', 'bg-go-mixed-targets', STRICT);
    READ_FILE('/tmp/bg-go-mixed-targets.output', 'ok  \texample.com/m/fast\t0.002s\n', STRICT);
    expect(preEditSource().denied, 'the wildcard package alone does not record green').toBe(false);
    READ_FILE('/tmp/bg-go-mixed-targets.output', 'ok  \texample.com/m/fast\t0.002s\n--- FAIL: TestSlow (0.00s)\nFAIL\texample.com/m/slow\t0.003s\n', STRICT);
    expect(preEditSource().denied, 'the explicit target failure still records red').toBe(false);
    PROVE_BACKGROUND_RED('go test ./fast/... ./slow', 'bg-go-mixed-red', 'ok  \texample.com/m/fast\t0.002s\n--- FAIL: TestSlow (0.00s)\nFAIL\texample.com/m/slow\t0.003s\n');
  });

  it('retains a Cargo background mapping until all Cargo test summaries complete', () => {
    editTest();
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'tests'), { recursive: true });
    writeFileSync(join(ws, 'Cargo.toml'), '[package]\nname = "sample"\nversion = "0.1.0"\n');
    writeFileSync(join(ws, 'src', 'lib.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n');
    writeFileSync(join(ws, 'tests', 'int.rs'), '#[test] fn integration() {}\n');
    FAIL_BASH('cargo test --offline', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('cargo test --offline', 'bg-cargo-multi', STRICT);
    READ_FILE('/tmp/bg-cargo-multi.output', 'running 1 test\ntest result: ok. 1 passed; 0 failed; finished in 0.00s\n', STRICT);
    expect(preEditSource().denied, 'the library summary alone does not record green').toBe(false);
    READ_FILE('/tmp/bg-cargo-multi.output', [
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      'test result: failed. 1 passed; 1 failed; finished in 0.00s',
      '',
    ].join('\n'), STRICT);
    expect(preEditSource().denied, 'the integration failure still records red').toBe(false);
    PROVE_BACKGROUND_RED('cargo test --offline', 'bg-cargo-multi-red', 'test result: failed. 1 passed; 1 failed; finished in 0.00s\n');
  });

  it('counts Cargo unit-test targets with --tests', () => {
    editTest();
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'tests'), { recursive: true });
    writeFileSync(join(ws, 'Cargo.toml'), '[package]\nname = "sample"\nversion = "0.1.0"\n');
    writeFileSync(join(ws, 'src', 'lib.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n');
    writeFileSync(join(ws, 'tests', 'a.rs'), '#[test] fn a() {}\n');
    writeFileSync(join(ws, 'tests', 'b.rs'), '#[test] fn b() {}\n');
    FAIL_BASH('cargo test --offline --tests', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('cargo test --offline --tests', 'bg-cargo-tests', STRICT);
    READ_FILE('/tmp/bg-cargo-tests.output', [
      'running 1 test',
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      'running 1 test',
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      '',
    ].join('\n'), STRICT);
    expect(preEditSource().denied, 'the library and one integration target are not all targets').toBe(false);
    READ_FILE('/tmp/bg-cargo-tests.output', [
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      'test result: failed. 1 passed; 1 failed; finished in 0.00s',
      '',
    ].join('\n'), STRICT);
    expect(preEditSource().denied, 'the remaining target failure records red').toBe(false);
  });

  it('counts a Cargo library declared at a custom manifest path', () => {
    editTest();
    mkdirSync(join(ws, 'tests'), { recursive: true });
    writeFileSync(join(ws, 'Cargo.toml'), '[package]\nname = "sample"\nversion = "0.1.0"\n\n[lib]\npath = "lib.rs"\n');
    writeFileSync(join(ws, 'lib.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n');
    writeFileSync(join(ws, 'tests', 'slow.rs'), '#[test] fn slow() {}\n');
    FAIL_BASH('cargo test --offline', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('cargo test --offline', 'bg-cargo-lib-path', STRICT);
    READ_FILE('/tmp/bg-cargo-lib-path.output', 'running 1 test\ntest result: ok. 1 passed; 0 failed; finished in 0.00s\n', STRICT);
    expect(preEditSource().denied, 'the library summary alone does not record green').toBe(false);
    READ_FILE('/tmp/bg-cargo-lib-path.output', [
      'running 1 test',
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      'running 1 test',
      'test result: failed. 1 passed; 1 failed; finished in 0.00s',
      '',
    ].join('\n'), STRICT);
    expect(preEditSource().denied, 'the integration failure records red').toBe(false);
  });

  it('does not record a go test listing as a test run', () => {
    editTest();
    FAIL_BASH('go test ./...', STRICT);
    expect(preEditSource().denied, 'the red run allows the source edit').toBe(false);
    const listing = POST_BASH('go test -list .', 'TestA\nok  \texample.com/a\t0.001s\n', STRICT);
    expect(listing.detail, `the PostToolUse hook ends: ${listing.detail}`).toBe('');
    expect(preEditSource().denied, 'the -list invocation runs no test and records no green').toBe(false);
    POST_BASH('go test -list=TestA ./...', 'TestA\nok  \texample.com/a\t0.001s\n', STRICT);
    expect(preEditSource().denied, 'the -list=value form records no green either').toBe(false);
  });

  it('completes a multi-package go test -json run only after every package event', () => {
    editTest();
    FAIL_BASH('go test -json ./...', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    writeFileSync(join(ws, 'main.go'), 'package main\n');
    mkdirSync(join(ws, 'second'), { recursive: true });
    writeFileSync(join(ws, 'second', 'main.go'), 'package second\n');
    const first = JSON.stringify({ Time: '2026-12-18T09:00:00Z', Action: 'pass', Package: 'example.com/root', Elapsed: 0.001 });
    const second = JSON.stringify({ Time: '2026-12-18T09:00:01Z', Action: 'pass', Package: 'example.com/second', Elapsed: 0.001 });
    START_BACKGROUND_BASH('go test -json ./...', 'bg-go-json-pass', STRICT);
    READ_FILE('/tmp/bg-go-json-pass.output', `${first}\n`, STRICT);
    expect(preEditSource().denied, 'the first package event does not record green').toBe(false);
    READ_FILE('/tmp/bg-go-json-pass.output', `${first}\n${second}\n`, STRICT);
    expect(preEditSource().denied, 'both package events record green').toBe(true);
  });

  it('records red from a failed go test -json background read', () => {
    editTest();
    POST_BASH('npx vitest run', 'Test Files 1 passed (1)\n Tests 6 passed (6)', STRICT);
    expect(preEditSource().denied, 'the green run refuses the source edit').toBe(true);
    START_BACKGROUND_BASH('go test -json ./...', 'bg-go-json', STRICT);
    READ_FILE('/tmp/bg-go-json.output', [
      JSON.stringify({ Time: '2026-12-18T09:00:00Z', Action: 'run', Package: 'example.com/a', Test: 'TestA' }),
      JSON.stringify({ Time: '2026-12-18T09:00:00Z', Action: 'fail', Package: 'example.com/a', Test: 'TestA', Elapsed: 0.001 }),
      JSON.stringify({ Time: '2026-12-18T09:00:00Z', Action: 'fail', Package: 'example.com/a', Elapsed: 0.002 }),
      '',
    ].join('\n'), STRICT);
    expect(preEditSource().denied, 'the JSON package failure records red').toBe(false);
  });

  it('does not record a help-only invocation as a test run', () => {
    editTest();
    FAIL_BASH('go test ./...', STRICT);
    expect(preEditSource().denied, 'the red run allows the source edit').toBe(false);
    const help = POST_BASH('node --test --help', 'Usage: node [options] [script.js]\n', STRICT);
    expect(help.detail, `the PostToolUse hook ends: ${help.detail}`).toBe('');
    expect(preEditSource().denied, 'the help output records no green').toBe(false);
  });

  it('counts all workspace members for Cargo background completion', () => {
    editTest();
    writeFileSync(join(ws, 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\nresolver = "2"\n');
    for (const name of ['a', 'b', 'c']) {
      mkdirSync(join(ws, 'crates', name, 'src'), { recursive: true });
      writeFileSync(join(ws, 'crates', name, 'Cargo.toml'), `[package]\nname = "m${name}"\nversion = "0.1.0"\nedition = "2021"\n`);
      writeFileSync(join(ws, 'crates', name, 'src', 'main.rs'), 'fn main() {}\n');
    }
    FAIL_BASH('cargo test --offline --workspace', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('cargo test --offline --workspace', 'bg-cargo-workspace', STRICT);
    READ_FILE('/tmp/bg-cargo-workspace.output', [
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      '',
    ].join('\n'), STRICT);
    expect(preEditSource().denied, 'two workspace members are not all members').toBe(false);
    READ_FILE('/tmp/bg-cargo-workspace.output', [
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      'test result: failed. 1 passed; 1 failed; finished in 0.00s',
      '',
    ].join('\n'), STRICT);
    expect(preEditSource().denied, 'the final workspace member failure records red').toBe(false);
  });

  it('counts all Cargo targets without doctests for --all-targets', () => {
    editTest();
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'examples'), { recursive: true });
    writeFileSync(join(ws, 'Cargo.toml'), '[package]\nname = "sample"\nversion = "0.1.0"\n');
    writeFileSync(join(ws, 'src', 'lib.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n');
    writeFileSync(join(ws, 'examples', 'a.rs'), 'fn main() {}\n');
    writeFileSync(join(ws, 'examples', 'b.rs'), 'fn main() {}\n');
    FAIL_BASH('cargo test --offline --all-targets', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('cargo test --offline --all-targets', 'bg-cargo-all-targets', STRICT);
    READ_FILE('/tmp/bg-cargo-all-targets.output', [
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      '',
    ].join('\n'), STRICT);
    expect(preEditSource().denied, 'the second example is still pending').toBe(false);
    READ_FILE('/tmp/bg-cargo-all-targets.output', [
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      'test result: failed. 1 passed; 1 failed; finished in 0.00s',
      '',
    ].join('\n'), STRICT);
    expect(preEditSource().denied, 'the example failure records red').toBe(false);
  });

  it('counts only selected Cargo targets with --lib', () => {
    editTest();
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'tests'), { recursive: true });
    writeFileSync(join(ws, 'Cargo.toml'), '[package]\nname = "sample"\nversion = "0.1.0"\n');
    writeFileSync(join(ws, 'src', 'lib.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n');
    writeFileSync(join(ws, 'tests', 'int.rs'), '#[test] fn integration() {}\n');
    START_BACKGROUND_BASH('cargo test --offline --lib', 'bg-cargo-lib-only', STRICT);
    READ_FILE('/tmp/bg-cargo-lib-only.output', 'running 1 test\ntest result: ok. 1 passed; 0 failed; finished in 0.00s\n', STRICT);
    expect(preEditSource().denied, 'the selected lib target summary records green').toBe(true);
  });

  it('records green when all Cargo background target summaries complete', () => {
    editTest();
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'tests'), { recursive: true });
    writeFileSync(join(ws, 'Cargo.toml'), '[package]\nname = "sample"\nversion = "0.1.0"\n');
    writeFileSync(join(ws, 'src', 'lib.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n');
    writeFileSync(join(ws, 'tests', 'int.rs'), '#[test] fn integration() {}\n');
    START_BACKGROUND_BASH('cargo test --offline', 'bg-cargo-complete', STRICT);
    READ_FILE('/tmp/bg-cargo-complete.output', [
      'running 1 test',
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      'running 1 test',
      'test result: ok. 1 passed; 0 failed; finished in 0.00s',
      'running 0 tests',
      'test result: ok. 0 passed; 0 failed; finished in 0.00s',
      '',
    ].join('\n'), STRICT);
    expect(preEditSource().denied, 'all target summaries record green').toBe(true);
  });

  it('excludes compile-only cargo test invocations from the test lifecycle', () => {
    editTest();
    FAIL_BASH('cargo test', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    POST_BASH('cargo test --offline --no-run', 'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out', STRICT);
    expect(preEditSource().denied, 'a compile-only command must not stamp green').toBe(false);
  });

  it('accepts a completed multi-package Go output once all package summaries are present', () => {
    editTest();
    FAIL_BASH('go test ./...', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('go test ./...', 'bg-go-multi-done', STRICT);
    READ_FILE('/tmp/bg-go-multi-done.output', 'ok  \texample.com/a\t0.002s\nok  \texample.com/b\t0.002s\n', STRICT);
    expect(preEditSource().denied, 'all package summaries record green').toBe(true);
  });

  it('uses a completed task notification to finish a multi-package Go read', () => {
    editTest();
    FAIL_BASH('go test ./...', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('go test ./...', 'bg-go-multi-notified', STRICT);
    const transcript = join(dir, 'task-notification.jsonl');
    writeFileSync(transcript, JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: '<task-notification><task-id>bg-go-multi-notified</task-id><status>completed</status><summary>done</summary></task-notification>',
      },
    }) + '\n');
    runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: { file_path: '/tmp/bg-go-multi-notified.output' },
      tool_response: 'ok  \texample.com/a\t0.002s\n',
      transcript_path: transcript,
    }, STRICT);
    expect(preEditSource().denied, 'the completed task notification records green').toBe(true);
  });

  it('retains a multi-package Go background mapping after one package succeeds', () => {
    editTest();
    FAIL_BASH('go test ./...', STRICT);
    expect(preEditSource().denied, 'the earlier red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('go test ./...', 'bg-go-multi', STRICT);
    READ_FILE('/tmp/bg-go-multi.output', 'ok  \texample.com/a\t0.002s\n', STRICT);
    expect(preEditSource().denied, 'the first package ok does not record green yet').toBe(false);
    READ_FILE('/tmp/bg-go-multi.output', 'ok  \texample.com/a\t0.002s\n--- FAIL: TestX (0.00s)\nFAIL\texample.com/b\t0.003s\n', STRICT);
    expect(preEditSource().denied, 'the eventual failing package records red').toBe(false);
    PROVE_BACKGROUND_RED('go test ./...', 'bg-go-multi-red', 'ok  \texample.com/a\t0.002s\n--- FAIL: TestX (0.00s)\nFAIL\texample.com/b\t0.003s\n');
  });

  it('recognizes completed Rust test failures in background output', () => {
    editTest();
    START_BACKGROUND_BASH('cargo test', 'bg-rust-fail', STRICT);
    expect(preEditSource().denied, 'the background run is still pending').toBe(true);
    runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: { file_path: '/tmp/bg-rust-fail.output' },
      tool_response: {
        type: 'text',
        file: {
          filePath: '/tmp/bg-rust-fail.output',
          content: 'running 1 test\ntest sample ... FAILED\n\nfailures:\n\n---- sample stdout ----\nassertion failed\n\ntest result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s',
        },
      },
    }, STRICT);
    expect(preEditSource().denied, 'the Rust terminal failure summary records red').toBe(false);
  });

  it.each([
    ['cargo test --offline', 'test result: failed. 1 passed; 1 failed; finished in 0.00s\n'],
    ['cargo test --offline --tests', 'test result: failed. 1 passed; 1 failed; finished in 0.00s\n'],
    ['cargo test --offline --workspace', 'test result: failed. 1 passed; 1 failed; finished in 0.00s\n'],
    ['cargo test --offline --all-targets', 'test result: failed. 1 passed; 1 failed; finished in 0.00s\n'],
    ['go test ./...', '--- FAIL: TestX (0.00s)\nFAIL\texample.com/b\t0.003s\n'],
    ['go test -run TestA ./...', '--- FAIL: TestA (0.00s)\nFAIL\texample.com/root\t0.003s\n'],
  ])('a background %s whose output reports a failure records red after a new test edit', (command, output) => {
    PROVE_BACKGROUND_RED(command, `bg-red-${command.replace(/[^a-z]+/g, '-')}`, output);
  });

  it('classifies TAP failures before accepting a pass-count summary', () => {
    editTest();
    START_BACKGROUND_BASH('node --test', 'bg-tap-fail', STRICT);
    runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: { file_path: '/tmp/bg-tap-fail.output' },
      tool_response: {
        type: 'text',
        file: {
          filePath: '/tmp/bg-tap-fail.output',
          content: 'TAP version 13\nnot ok 1 - failing test\n1..1\n# pass 0\n# fail 1',
        },
      },
    }, STRICT);
    expect(preEditSource().denied, 'the TAP failure records red rather than green').toBe(false);
  });

  it('does not record red for a Bash test command that failed before execution', () => {
    editTest();
    runHook('post-tool-use-failure.mjs', {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
      error: 'Error: EACCES: permission denied, spawn npm',
      is_interrupt: false,
    }, STRICT);
    expect(preEditSource().denied, 'a spawn failure is not a test run').toBe(true);
    FAIL_BASH('npx vitest run', STRICT);
    expect(preEditSource().denied, 'an actual Exit code 1 failure still records red').toBe(false);
  });

  it('rejects a background failure superseded by a newer green run', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-superseded', STRICT);
    POST_BASH('npx vitest run', PASS, STRICT);
    READ_BACKGROUND_OUTPUT('bg-superseded', 'Error: Exit code 1\n FAIL  src/a.test.ts', STRICT);
    expect(preEditSource().denied, 'the old failure cannot override the newer green run').toBe(true);
  });

  it('a TaskOutput read error records no red and keeps the background mapping', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-read-error', STRICT);
    FAIL_BACKGROUND_OUTPUT('bg-read-error', 'Error: ENOENT: no such file or directory, open /tmp/bg-read-error.output', STRICT);
    expect(preEditSource().denied, 'a retrieval error is not a failed test').toBe(true);
    READ_BACKGROUND_OUTPUT('bg-read-error', 'Error: Exit code 1\n FAIL  src/a.test.ts', STRICT);
    expect(preEditSource().denied, 'the mapping survived and the actual failure records red').toBe(false);
  });

  it('a background test launch does not turn a red state green; its failed TaskOutput keeps it red', () => {
    editTest();
    FAIL_BASH('npx vitest run', STRICT);
    expect(preEditSource().denied, 'red: the source write passes').toBe(false);
    START_BACKGROUND_BASH('npx vitest run', 'bg-strict', STRICT);
    expect(preEditSource().denied, 'the launch is not green yet: the source write still passes').toBe(false);
    READ_BACKGROUND_OUTPUT('bg-strict', 'Error: Exit code 1\n FAIL  src/a.test.ts', STRICT);
    expect(preEditSource().denied, 'the failed task records red: the source write passes').toBe(false);
    editTest();
    expect(preEditSource().denied, 'the new test edit needs a new red run').toBe(true);
  });

  it('a failure in the output of a PostToolUse test run is red as well', () => {
    editTest();
    POST_BASH('npx vitest run', FAILED_OUTPUT, STRICT);
    expect(preEditSource().denied, 'the red run from the output is newer than the test edit').toBe(false);
  });

  it('a failed background result read from its output file records red', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-read-fail', STRICT);
    READ_FILE('/tmp/bg-read-fail.output', 'Error: Exit code 1\n FAIL  src/a.test.ts', STRICT);
    expect(preEditSource().denied, 'the failure from the output file records red').toBe(false);
  });

  it('extracts file.content from a native Read response envelope', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-native-read', STRICT);
    runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: { file_path: '/tmp/bg-native-read.output' },
      tool_response: {
        type: 'text',
        file: {
          filePath: '/tmp/bg-native-read.output',
          content: 'Error: Exit code 1\n FAIL  src/a.test.ts',
          numLines: 2,
          startLine: 1,
          totalLines: 2,
        },
      },
    }, STRICT);
    expect(preEditSource().denied, 'the failure inside the native Read envelope records red').toBe(false);
  });

  it('keeps the mapping after a non-terminal progress read until the terminal failure is read', () => {
    editTest();
    FAIL_BASH('npx vitest run', STRICT);
    expect(preEditSource().denied, 'red allows the source edit').toBe(false);
    START_BACKGROUND_BASH('npx vitest run', 'bg-progress-read', STRICT);
    READ_FILE('/tmp/bg-progress-read.output', 'RUN  v4.1.11\ncollecting tests...', STRICT);
    expect(preEditSource().denied, 'a progress read records no green and keeps the mapping').toBe(false);
    READ_FILE('/tmp/bg-progress-read.output', 'Error: Exit code 1\n FAIL  src/a.test.ts', STRICT);
    expect(preEditSource().denied, 'the eventual terminal failure is still recorded').toBe(false);
  });

  it('an unrelated Read does not consume the background mapping', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-read-other', STRICT);
    READ_FILE('/tmp/unrelated.log', 'Error: Exit code 1\n FAIL  src/a.test.ts', STRICT);
    expect(preEditSource().denied, 'the unmatched read records nothing').toBe(true);
    READ_FILE('/tmp/bg-read-other.output', 'Error: Exit code 1\n FAIL  src/a.test.ts', STRICT);
    expect(preEditSource().denied, 'the mapping survived for the real output file').toBe(false);
  });

  it('a structured Bash failure object records red rather than green', () => {
    editTest();
    POST_BASH_STRUCTURED('npx vitest run', { stdout: '', stderr: FAILED_OUTPUT, interrupted: false }, STRICT);
    expect(preEditSource().denied, 'the failure inside stderr is recorded as red').toBe(false);
  });

  it('treats an explicit zero exit code as authoritative over failure-like log text', () => {
    editTest();
    POST_BASH_STRUCTURED('npx vitest run', {
      stdout: `${PASS}\nThe command log quoted an old line:\nError: Exit code 1`,
      stderr: '',
      exitCode: 0,
      interrupted: false,
    }, STRICT);
    expect(preEditSource().denied, 'exitCode 0 records green, not red').toBe(true);
  });

  it('rejects a background TaskOutput result that predates a newer test edit', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-stale', STRICT);
    editTest();
    READ_BACKGROUND_OUTPUT('bg-stale', 'Error: Exit code 1\n FAIL  src/a.test.ts', STRICT);
    expect(preEditSource().denied, 'the stale red result does not satisfy the newer test edit').toBe(true);
    START_BACKGROUND_BASH('npx vitest run', 'bg-fresh', STRICT);
    READ_BACKGROUND_OUTPUT('bg-fresh', 'Error: Exit code 1\n FAIL  src/a.test.ts', STRICT);
    expect(preEditSource().denied, 'a red result launched after the latest test edit lets the source write pass').toBe(false);
  });

  it('a piped failing run is not a red run: the source write stays refused', () => {
    editTest();
    POST_BASH('npx vitest run | tee log', FAILED_OUTPUT, STRICT);
    const run = preEditSource();
    expect(run.denied, 'no red run was recorded').toBe(true);
    expect(run.reason).toContain(STRICT_TEXT);
  });

  it('after a green run the source write is refused again until the next test edit and a red run', () => {
    editTest();
    FAIL_BASH('npx vitest run', STRICT);
    expect(preEditSource().denied, 'red: the source write passes').toBe(false);
    POST_BASH('npx vitest run', PASS, STRICT);
    expect(preEditSource().denied, 'green is newer than red: refused').toBe(true);
    editTest();
    expect(preEditSource().denied, 'a new test edit is not a red run yet: refused').toBe(true);
    FAIL_BASH('npx vitest run', STRICT);
    expect(preEditSource().denied, 'the new red run lets the source write pass').toBe(false);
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

  it('records a red run for a failed test command that runs under omc secret proxy', () => {
    FAIL_BASH("omc secret proxy --names TOKEN -- bash -c 'npm test'", TDD_ORDER);
    const state = JSON.parse(readFileSync(findStateFile(), 'utf8')) as Record<string, unknown>;
    expect(typeof state.lastRedAt, 'the inner test command is a red run').toBe('number');
  });

  it('arms with the plugin-prefixed skill name oh-my-claudecode:tdd', () => {
    runHook('pre-tool-enforcer.mjs', { tool_name: 'Skill', tool_input: { skill: 'oh-my-claudecode:tdd' } }, TDD_ORDER);
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'Edit', tool_input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } }, TDD_ORDER);
    expect(run.denied, `refused with the prefixed skill; ${run.detail}`).toBe(true);
    expect(run.reason).toContain(ORDER_REFUSAL);
  });

  it('does not arm on another skill', () => {
    runHook('pre-tool-enforcer.mjs', { tool_name: 'Skill', tool_input: { skill: 'brainstorm' } }, TDD_ORDER);
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'Edit', tool_input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } }, TDD_ORDER);
    expect(run.denied, `no tdd skill, no refusal; ${run.detail}`).toBe(false);
  });

  it('the tdd skill arms only its own session', () => {
    PRE_SKILL_TDD(TDD_ORDER);
    const other = runHook('pre-tool-enforcer.mjs', { session_id: 'tdd-guard-other-session', tool_name: 'Edit', tool_input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } }, TDD_ORDER);
    expect(other.denied, `another session is not armed; ${other.detail}`).toBe(false);
    const own = runHook('pre-tool-enforcer.mjs', { tool_name: 'Edit', tool_input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } }, TDD_ORDER);
    expect(own.denied, `the arming session is refused; ${own.detail}`).toBe(true);
  });
});

describe('TDD guard, switch off (OMC_TDD_GUARD unset, empty, true or 0)', () => {
  const STATE_FILE = 'tdd-guard.json';
  const PASS = 'Test Files 1 passed (1)\n Tests 6 passed (6)';
  const OFF: Array<[string, Record<string, string>]> = [
    ['unset', {}],
    ['empty', { OMC_TDD_GUARD: '' }],
    ['true', { OMC_TDD_GUARD: 'true' }],
    ['0', { OMC_TDD_GUARD: '0' }],
  ];

  /** Every tdd-guard.json below the sandbox, the project directory included. */
  function stateFiles(root: string): string[] {
    const found: string[] = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const path = join(root, entry.name);
      if (entry.isDirectory()) found.push(...stateFiles(path));
      else if (entry.name === STATE_FILE) found.push(path);
    }
    return found;
  }

  it.each(OFF)('with OMC_TDD_GUARD %s the tdd skill arms nothing and a source Edit is not refused', (_label, env) => {
    PRE_SKILL_TDD(env);
    expect(stateFiles(dir), 'the skill call records no state').toEqual([]);
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'Edit', tool_input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } }, env);
    expect(run.denied, `the guard is off; ${run.detail}`).toBe(false);
  });

  it.each(OFF)('with OMC_TDD_GUARD %s the PostToolUse and PostToolUseFailure hooks write no tdd-guard.json', (_label, env) => {
    POST_EDIT_OK('src/a.test.ts', env);
    POST_BASH('npx vitest run', PASS, env);
    FAIL_BASH('npx vitest run', env);
    expect(stateFiles(dir), 'no state file was written').toEqual([]);
  });

  it('the same hook calls with OMC_TDD_GUARD=1 do write the state file, so the check above can fail', () => {
    POST_EDIT_OK('src/a.test.ts', TDD_ORDER);
    POST_BASH('npx vitest run', PASS, TDD_ORDER);
    expect(stateFiles(dir).length, 'the state file is written when the switch is on').toBeGreaterThan(0);
  });
});

describe('TDD guard, Monitor commands', () => {
  const monitor = (command: string, env: Record<string, string>) => runHook('pre-tool-enforcer.mjs', { tool_name: 'Monitor', tool_input: { command, description: 'watch' } }, env);

  it('refuses a Monitor command that writes a source file before the test step, as it refuses the Bash command', () => {
    const run = monitor('echo x > src/a.ts', TDD_ALWAYS);
    expect(run.denied, run.detail).toBe(true);
  });

  it('refuses a Monitor write to the guard state with OMC_TDD_GUARD_HARDEN=1', () => {
    const run = monitor('echo {} > .omc/tdd-guard/rules.json', { ...TDD_ALWAYS, OMC_TDD_GUARD_HARDEN: '1' });
    expect(run.reason, run.detail).toContain('changed by hooks and by omc tdd-guard only');
  });
});

describe('TDD guard, redirections, test layouts and MCP writes (order and strict modes)', () => {
  const STRICT = { OMC_TDD_GUARD: 'always-strict' };
  const PASS = 'Test Files 1 passed (1)\n Tests 6 passed (6)';
  const FAILED = 'Error: Exit code 1\n FAIL  src/a.test.ts > a > adds\n Tests 1 failed (1)';
  const editTest = () => POST_EDIT_OK('src/a.test.ts', STRICT);
  const preSource = () => runHook('pre-tool-enforcer.mjs', { tool_name: 'Edit', tool_input: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' } }, STRICT);

  it.each<[string, string]>([
    ['2>&1 after the command', 'npx vitest run 2>&1'],
    ['>&2 after the command', 'npx vitest run >&2'],
  ])('a failing run with %s records red, so the source write is allowed', (_label, command) => {
    editTest();
    FAIL_BASH(command, STRICT);
    expect(preSource().denied, `${command} records red`).toBe(false);
  });

  it('a passing run with 2>&1 in order mode records green, so the source write is refused', () => {
    POST_EDIT_OK('src/a.test.ts', TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'before the run the source write is allowed').toBe(false);
    POST_BASH('npx vitest run 2>&1', PASS, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the green run with 2>&1 refuses the source write').toBe(true);
  });

  it('rm of a test file after a red run is not a test edit: the source write stays allowed in strict mode', () => {
    editTest();
    FAIL_BASH('npx vitest run', STRICT);
    expect(preSource().denied, 'the red run lets the source write through').toBe(false);
    POST_BASH('rm -f src/a.test.ts', '', STRICT);
    expect(preSource().denied, 'the removal does not make the red run stale').toBe(false);
  });

  it('a write to a test file after a red run is still a test edit in strict mode', () => {
    editTest();
    FAIL_BASH('npx vitest run', STRICT);
    POST_BASH('echo x > src/a.test.ts', '', STRICT);
    expect(preSource().denied, 'the redirect rewrites the test, so the red run is stale').toBe(true);
  });

  it('rm of a test file after a green run is not a test edit: the source write stays refused in order and always modes', () => {
    POST_EDIT_OK('src/a.test.ts', TDD_ALWAYS);
    POST_BASH('npx vitest run', PASS, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the green run refuses the source write').toBe(true);
    POST_BASH('rm -f src/a.test.ts', '', TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the removal does not reopen the source write').toBe(true);
  });

  it.each<[string, string]>([
    ['a redirect to a file', 'npx vitest run > out.log'],
    ['an append to a file', 'npx vitest run >> out.log'],
    ['a pipe after 2>&1', 'npx vitest run 2>&1 | tee out.log'],
  ])('a failing run with %s records no red, so the source write stays refused', (_label, command) => {
    editTest();
    FAIL_BASH(command, STRICT);
    expect(preSource().denied, `${command} is not a test run`).toBe(true);
  });

  it.each<[string]>([
    ['src/MyApp.Tests/Calc.cs'],
    ['src/MyApp.UnitTests/Calc.cs'],
    ['Tests/CalcTests.swift'],
    ['app/src/androidTest/java/com/x/CalcInstrumentedTest.kt'],
    ['src/main/java/x/CalcTest.java'],
    ['src/CalcTests.kt'],
    ['src/CalcTest.php'],
    ['src/CalcTests.cs'],
  ])('an edit of %s is a test edit that opens the source write', (file) => {
    expect(POST_EDIT_OK(file, TDD_ALWAYS).detail, 'the PostToolUse hook ends').toBe('');
    expect(PRE_EDIT('src/a.ts').denied, `${file} is a test edit`).toBe(false);
  });

  it.each<[string]>([
    ['src/Latest.cs'],
    ['src/Contest.java'],
  ])('an edit of %s is a source edit and opens nothing', (file) => {
    POST_EDIT_OK(file, TDD_ALWAYS);
    const run = PRE_EDIT('src/a.ts');
    expect(run.denied, `${file} did not open the way`).toBe(true);
    expect(run.reason).toContain(ORDER_REFUSAL);
  });

  it.each([
    'timeout 60 npx vitest run',
    'poetry run pytest -q',
    'bundle exec rspec',
    'uv run pytest',
    'yarn vitest run',
    'npm --silent test',
    'pnpm --filter web test',
    'mvn -q test',
    'npx -y vitest run',
    'gradle test',
    'gradle -q test',
    'gradle --no-daemon test',
    'dotnet test',
    './gradlew test',
  ])('%s is a test run that records red', (command) => {
    editTest();
    FAIL_BASH(command, STRICT);
    expect(preSource().denied, `${command} records red`).toBe(false);
  });

  it.each([
    'npx vitest --version',
    'npx vitest list',
  ])('%s is not a test run, so its failure records no red', (command) => {
    editTest();
    FAIL_BASH(command, STRICT);
    expect(preSource().denied, `${command} is not a run`).toBe(true);
  });

  it('a missing script or missing test files records no red, and a real npm run failure still does', () => {
    editTest();
    runHook('post-tool-use-failure.mjs', {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'npm run test:unit' },
      error: 'Error: Exit code 1\nnpm ERR! Missing script: "test:unit"',
      is_interrupt: false,
    }, STRICT);
    expect(preSource().denied, 'a missing script is not a red run').toBe(true);
    runHook('post-tool-use-failure.mjs', {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'npx vitest run' },
      error: 'Error: Exit code 1\nNo test files found, exiting with code 1',
      is_interrupt: false,
    }, STRICT);
    expect(preSource().denied, 'no test files is not a red run').toBe(true);
    FAIL_BASH('npm run test:unit', STRICT);
    expect(preSource().denied, 'the same runner with a failing test records red').toBe(false);
  });

  it.each([
    ['bun run test', 'error: Script not found "test"'],
    ['yarn test', 'error Command "test" not found.'],
    ['npx jest', 'No tests found, exiting with code 1'],
  ])('%s without a test script or test files records no red (%s)', (command, message) => {
    editTest();
    runHook('post-tool-use-failure.mjs', {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command },
      error: `Error: Exit code 1\n${message}`,
      is_interrupt: false,
    }, STRICT);
    expect(preSource().denied, `${command} is not a red run`).toBe(true);
  });

  it('a background run whose output file says no test ran records no red', () => {
    editTest();
    START_BACKGROUND_BASH('bun run test', 'bg-bun-missing', STRICT);
    READ_FILE('/tmp/bg-bun-missing.output', 'Error: Exit code 1\nerror: Script not found "test"\n', STRICT);
    expect(preSource().denied, 'the output file of a run without a test script is not a red run').toBe(true);
  });

  it('a TaskOutput result of a run that found no test records no red', () => {
    editTest();
    START_BACKGROUND_BASH('npx jest', 'bg-jest-none', STRICT);
    READ_BACKGROUND_OUTPUT('bg-jest-none', 'Error: Exit code 1\nNo tests found, exiting with code 1', STRICT);
    expect(preSource().denied, 'a TaskOutput without tests is not a red run').toBe(true);
  });

  it('an output file with a failed test records red even when another package in it found no test', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-mixed-red', STRICT);
    READ_FILE('/tmp/bg-mixed-red.output', 'No tests found, exiting with code 0\n\n Test Files 1 failed (1)\n Tests 1 failed (1)\n', STRICT);
    expect(preSource().denied, 'a failed test is a red run whatever another package printed').toBe(false);
  });

  it('an output file with passed tests records green even when another package in it found no test', () => {
    POST_EDIT_OK('src/a.test.ts', TDD_ALWAYS);
    START_BACKGROUND_BASH('npx vitest run', 'bg-mixed-green', TDD_ALWAYS);
    READ_FILE('/tmp/bg-mixed-green.output', 'No test files found, exiting with code 0\n\n Test Files 1 passed (1)\n Tests 6 passed (6)\n', TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the passed tests are a green run, so the source write is refused').toBe(true);
  });

  it('a TaskOutput result of a run with a failed test and a package without tests records red', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-mono-red', STRICT);
    READ_BACKGROUND_OUTPUT('bg-mono-red', '<task_id>bg-mono-red</task_id>\n<status>failed</status>\n<output>No tests found, exiting with code 0\n Tests 1 failed (1)</output>', STRICT);
    expect(preSource().denied, 'a failed TaskOutput is a red run whatever another package printed').toBe(false);
  });

  it.each<[string, string]>([
    ['npx jest', 'No tests found, exiting with code 0'],
    ['npx vitest run --passWithNoTests', 'No test files found, exiting with code 0'],
  ])('a foreground %s with exit 0 that found no test records no green', (command, message) => {
    POST_EDIT_OK('src/a.test.ts', TDD_ALWAYS);
    POST_BASH(command, message, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, `${command} is not a green run`).toBe(false);
  });

  it('lsp_replace_symbol is not a write without OMC_LSP_APPLY=1', () => {
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'mcp__t__lsp_replace_symbol', tool_input: { file: 'src/a.ts', symbol: 'a', new_body: 'b' } }, TDD_ALWAYS);
    expect(run.denied, run.detail).toBe(false);
  });

  it('ast_grep_replace with dryRun false on a directory whose name has a dot is refused by the order rule', () => {
    mkdirSync(join(ws, 'src', 'MyApp.Core'), { recursive: true });
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'mcp__t__ast_grep_replace', tool_input: { path: 'src/MyApp.Core', dryRun: false } }, TDD_ALWAYS);
    expect(run.denied, `a directory is a write target: ${run.detail}`).toBe(true);
  });

  it.each<[string, boolean]>([
    ['with run_in_background', true],
    ['without run_in_background', false],
  ])('a Bash launch answering with backgroundTaskId %s is tracked until its TaskOutput result', (_label, background) => {
    POST_EDIT_OK('src/a.test.ts', TDD_ALWAYS);
    const launch = runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: background ? { command: 'npx vitest run', run_in_background: true } : { command: 'npx vitest run' },
      tool_response: { backgroundTaskId: 'bg-task-id' },
    }, TDD_ALWAYS);
    expect(launch.detail, `launch hook ends: ${launch.detail}`).toBe('');
    expect(PRE_EDIT('src/a.ts').denied, 'the launch is not a result: the source file stays allowed').toBe(false);
    READ_BACKGROUND_OUTPUT('bg-task-id', PASS, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the TaskOutput pass records green').toBe(true);
  });

  it('a TaskOutput poll that still runs records nothing, and a completed object result records green', () => {
    POST_EDIT_OK('src/a.test.ts', TDD_ALWAYS);
    START_BACKGROUND_BASH('npx vitest run', 'bg-poll', TDD_ALWAYS);
    READ_BACKGROUND_OUTPUT('bg-poll', '<task_id>bg-poll</task_id>\n<status>running</status>\n<result></result>', TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'a running task is not a result').toBe(false);
    runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'TaskOutput',
      tool_input: { task_id: 'bg-poll' },
      tool_response: { task: { task_id: 'bg-poll', status: 'completed' }, output: PASS },
    }, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the completed object result records green').toBe(true);
  });

  it('a failed TaskOutput of a background test records red in the PostToolUseFailure hook', () => {
    editTest();
    START_BACKGROUND_BASH('npx vitest run', 'bg-failure-branch', STRICT);
    expect(preSource().denied, 'the launch alone is not red').toBe(true);
    FAIL_BACKGROUND_OUTPUT('bg-failure-branch', FAILED, STRICT);
    expect(preSource().denied, 'the failed TaskOutput records red').toBe(false);
  });

  it.each<[string, string]>([
    ['dotnet test', 'Passed!  - Failed: 0, Passed: 3, Skipped: 0, Total: 3'],
    ['gradle test', 'BUILD SUCCESSFUL in 3s'],
    ['npx jest', 'Tests: 0 failed, 6 passed, 6 total'],
  ])('%s with a passing summary records green', (command, output) => {
    POST_EDIT_OK('src/a.test.ts', TDD_ALWAYS);
    POST_BASH(command, output, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, `${command} records green`).toBe(true);
  });

  it.each<[string, string]>([
    ['dotnet test', 'Failed!  - Failed: 1, Passed: 2, Skipped: 0, Total: 3'],
    ['gradle test', 'BUILD FAILED in 3s'],
  ])('%s with a failing summary records red', (command, output) => {
    editTest();
    POST_BASH(command, output, STRICT);
    expect(preSource().denied, `${command} records red`).toBe(false);
  });

  it.each<[string, string]>([
    ['dotnet test', 'Passed!  - Failed: 0, Passed: 3, Skipped: 0, Total: 3'],
    ['gradle test', 'BUILD SUCCESSFUL in 3s'],
  ])('a background %s with a passing summary records green through TaskOutput and through its output file', (command, output) => {
    POST_EDIT_OK('src/a.test.ts', TDD_ALWAYS);
    START_BACKGROUND_BASH(command, 'bg-green-task', TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, 'the launch alone is not a result').toBe(false);
    READ_BACKGROUND_OUTPUT('bg-green-task', output, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, `${command} records green through TaskOutput`).toBe(true);
    POST_EDIT_OK('src/a.test.ts', TDD_ALWAYS);
    START_BACKGROUND_BASH(command, 'bg-green-file', TDD_ALWAYS);
    READ_FILE('/tmp/bg-green-file.output', output, TDD_ALWAYS);
    expect(PRE_EDIT('src/a.ts').denied, `${command} records green from its output file`).toBe(true);
  });

  it.each<[string, string]>([
    ['dotnet test', 'Failed!  - Failed: 1, Passed: 2, Skipped: 0, Total: 3'],
    ['gradle test', 'BUILD FAILED in 3s'],
  ])('a background %s with a failing summary records red through TaskOutput and through its output file', (command, output) => {
    editTest();
    expect(preSource().denied, 'no red run since the test edit').toBe(true);
    START_BACKGROUND_BASH(command, 'bg-red-task', STRICT);
    READ_BACKGROUND_OUTPUT('bg-red-task', `Error: Exit code 1\n${output}`, STRICT);
    expect(preSource().denied, `${command} background TaskOutput records red`).toBe(false);
    editTest();
    expect(preSource().denied, 'a new test edit needs a new red run').toBe(true);
    START_BACKGROUND_BASH(command, 'bg-red-file', STRICT);
    READ_FILE('/tmp/bg-red-file.output', `Error: Exit code 1\n${output}`, STRICT);
    expect(preSource().denied, `${command} background output file records red`).toBe(false);
  });

  it('an interrupted test run (is_interrupt true) records no red', () => {
    editTest();
    runHook('post-tool-use-failure.mjs', {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'npx vitest run' },
      error: 'Error: Exit code 1\n FAIL  src/a.test.ts > a > adds\n Tests 1 failed (1)',
      is_interrupt: true,
    }, STRICT);
    expect(preSource().denied, 'a user interrupt is not a red run').toBe(true);
  });

  it('a Write of a source file is refused before a test write, and passes after a Write of a test file', () => {
    const writeSource = () => runHook('pre-tool-enforcer.mjs', { tool_name: 'Write', tool_input: { file_path: 'src/a.ts', content: 'export const a = 2;\n' } }, TDD_ALWAYS);
    const refused = writeSource();
    expect(refused.denied, `refused Write; ${refused.detail}`).toBe(true);
    expect(refused.reason).toContain(ORDER_REFUSAL);
    const post = runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      tool_input: { file_path: 'src/a.test.ts', content: 'export {};\n' },
      tool_response: { success: true },
    }, TDD_ALWAYS);
    expect(post.detail, `the PostToolUse hook ends: ${post.detail}`).toBe('');
    expect(writeSource().denied, 'the test Write opens the way for the source Write').toBe(false);
  });

  it.each<[string, string, Record<string, unknown>, boolean]>([
    ['ast_grep_replace with dryRun false', 'mcp__t__ast_grep_replace', { path: 'src/a.ts', dryRun: false }, true],
    ['ast_grep_replace with its default dry run', 'mcp__t__ast_grep_replace', { path: 'src/a.ts' }, false],
    ['ast_grep_replace with dryRun true', 'mcp__t__ast_grep_replace', { path: 'src/a.ts', dryRun: true }, false],
    ['lsp_rename with apply true', 'mcp__t__lsp_rename', { file: 'src/a.ts', apply: true }, true],
    ['lsp_rename without apply', 'mcp__t__lsp_rename', { file: 'src/a.ts' }, false],
    ['ast_grep_replace with dryRun false, plugin server name', 'mcp__plugin_oh-my-claudecode_t__ast_grep_replace', { path: 'src/a.ts', dryRun: false }, true],
    ['ast_grep_replace with its default dry run, plugin server name', 'mcp__plugin_oh-my-claudecode_t__ast_grep_replace', { path: 'src/a.ts' }, false],
    ['lsp_rename with apply true, plugin server name', 'mcp__plugin_oh-my-claudecode_t__lsp_rename', { file: 'src/a.ts', apply: true }, true],
    ['lsp_rename without apply, plugin server name', 'mcp__plugin_oh-my-claudecode_t__lsp_rename', { file: 'src/a.ts' }, false],
    ['ast_grep_replace on the project root with dryRun false', 'mcp__t__ast_grep_replace', { path: '.', dryRun: false }, true],
    ['ast_grep_replace on a directory with dryRun false', 'mcp__t__ast_grep_replace', { path: 'src', dryRun: false }, true],
    ['ast_grep_replace without a path with dryRun false', 'mcp__t__ast_grep_replace', { dryRun: false }, true],
    ['ast_grep_replace on a test directory with dryRun false', 'mcp__t__ast_grep_replace', { path: 'tests', dryRun: false }, false],
    ['edit_file of a source file, plugin server name', 'mcp__plugin_oh-my-claudecode_t__edit_file', { input: '[src/a.ts#AB]' }, true],
    ['edit_file of a test file, plugin server name', 'mcp__plugin_oh-my-claudecode_t__edit_file', { input: '[src/a.test.ts#AB]' }, false],
    ['edit_file naming a test file and then a source file', 'edit_file', { input: '[src/a.test.ts#AB]\n[src/a.ts#CD]' }, true],
    ['Edit of a Vitest setup file', 'Edit', { file_path: 'vitest.setup.ts', old_string: 'a', new_string: 'b' }, false],
    ['Edit of an application setup module', 'Edit', { file_path: 'app.setup.ts', old_string: 'a', new_string: 'b' }, true],
    ['another server\'s lsp_rename with apply true is still a write by bare name', 'mcp__other__lsp_rename', { file: 'src/a.ts', apply: true }, true],
    ['ast_grep_replace on a pattern with a star with dryRun false', 'mcp__t__ast_grep_replace', { path: 'src/*.Core', dryRun: false }, true],
    ['ast_grep_replace on a file that is no directory with dryRun false', 'mcp__t__ast_grep_replace', { path: 'src/notes.json', dryRun: false }, false],
    ['lsp_replace_symbol with OMC_LSP_APPLY=1', 'mcp__t__lsp_replace_symbol', { file: 'src/a.ts', symbol: 'a', new_body: 'b' }, true],
    ['lsp_replace_symbol with OMC_LSP_APPLY=1, plugin server name', 'mcp__plugin_oh-my-claudecode_t__lsp_replace_symbol', { file: 'src/a.ts', symbol: 'a', new_body: 'b' }, true],
    ['Edit of a Playwright setup file', 'Edit', { file_path: 'playwright.setup.ts', old_string: 'a', new_string: 'b' }, false],
    ['Edit of a Mocha setup file', 'Edit', { file_path: 'mocha.setup.js', old_string: 'a', new_string: 'b' }, false],
    ['Edit of a global setup file', 'Edit', { file_path: 'global.setup.ts', old_string: 'a', new_string: 'b' }, false],
  ])('%s is refused by the order rule only when it writes', (_label, tool, input, writes) => {
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: tool, tool_input: input }, { ...TDD_ALWAYS, OMC_LSP_APPLY: '1' });
    expect(run.denied, `${tool} is a write: ${writes}; ${run.detail}`).toBe(writes);
  });

  it('lsp_rename with apply true is not a write without OMC_LSP_APPLY=1', () => {
    const run = runHook('pre-tool-enforcer.mjs', { tool_name: 'mcp__t__lsp_rename', tool_input: { file: 'src/a.ts', line: 1, character: 1, newName: 'b', apply: true } }, TDD_ALWAYS);
    expect(run.denied, run.detail).toBe(false);
  });

  it('an ast_grep_replace with dryRun false of a test file records the test edit', () => {
    const post = runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__t__ast_grep_replace',
      tool_input: { path: 'src/a.test.ts', dryRun: false },
      tool_response: { success: true },
    }, TDD_ALWAYS);
    expect(post.detail, `the PostToolUse hook ends: ${post.detail}`).toBe('');
    expect(PRE_EDIT('src/a.ts').denied, 'the MCP write of a test file opens the way').toBe(false);
  });

  it('an ast_grep_replace with dryRun false of a test file under the plugin server name records the test edit', () => {
    const post = runHook('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__plugin_oh-my-claudecode_t__ast_grep_replace',
      tool_input: { path: 'src/a.test.ts', dryRun: false },
      tool_response: { success: true },
    }, TDD_ALWAYS);
    expect(post.detail, `the PostToolUse hook ends: ${post.detail}`).toBe('');
    expect(PRE_EDIT('src/a.ts').denied, 'the plugin-named MCP write of a test file opens the way').toBe(false);
  });
});
