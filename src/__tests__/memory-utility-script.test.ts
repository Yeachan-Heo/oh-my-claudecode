import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { saveProjectMemory } from '../hooks/project-memory/storage.js';
import { emptyState, writeState as writeRecallState } from '../hooks/memory-recall/state.js';
import { observationsPath } from '../lib/memory-utility/observations.js';
import { getSessionStateDir } from '../lib/worktree-paths.js';

const PACKAGE_ROOT = process.cwd();
const SCRIPT = join(PACKAGE_ROOT, 'scripts', 'memory-utility-posttool.mjs');
const SILENT = JSON.stringify({ continue: true, suppressOutput: true });
const TEST_COMMAND = 'npm test';
const WIKI_QUERY = 'mcp__plugin_oh-my-claudecode_t__wiki_query';
const tempDirs: string[] = [];

// A git root keeps the OMC state under the root itself (a non-git root shares $HOME/.omc). Projects that write OMC
// state live under the home directory, not under the system temp directory.
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(homedir(), prefix)));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  tempDirs.push(dir);
  return dir;
}

function runHook(payload: Record<string, unknown>, env: Record<string, string>) {
  const result = spawnSync(process.execPath, [SCRIPT], {
    cwd: String(payload.cwd),
    encoding: 'utf-8',
    input: JSON.stringify(payload),
    env: { ...process.env, ...env },
    timeout: 20_000,
  });
  return { status: result.status, stdout: result.stdout ?? '' };
}

// Hooks started at the same time, as Claude Code starts them for parallel tool calls.
function runHookAsync(payload: Record<string, unknown>, env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT], {
      cwd: String(payload.cwd),
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let stdout = '';
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', status => (status === 0 ? resolve(stdout.trim()) : reject(new Error(`hook exited with ${status}`))));
    child.stdin.end(JSON.stringify(payload));
  });
}

function bash(cwd: string, sessionId: string, command: string, output: string) {
  return { hook_event_name: 'PostToolUse', session_id: sessionId, cwd, tool_name: 'Bash', tool_input: { command }, tool_response: output };
}

// Claude Code delivers a failed Bash call as PostToolUseFailure: the output is in the error field, not in tool_response.
function failedBash(cwd: string, sessionId: string, command: string) {
  return {
    hook_event_name: 'PostToolUseFailure', session_id: sessionId, cwd, tool_name: 'Bash', tool_input: { command },
    tool_use_id: 'toolu_utility_failure', error: 'Command failed with exit code 1', is_interrupt: false,
  };
}

function query(cwd: string, sessionId: string, file: string) {
  return {
    hook_event_name: 'PostToolUse', session_id: sessionId, cwd, tool_name: WIKI_QUERY, tool_input: { query: 'deploy' },
    tool_response: `**File:** ${file} | **Tags:** deploy | **Score:** 1`,
  };
}

function observationRows(cwd: string): Array<{ scope: string; memory_ids: string[]; label: string; evidence: string }> {
  const path = observationsPath(cwd);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf-8').trim().split('\n').map(line => JSON.parse(line));
}

async function seedTestCommand(cwd: string): Promise<void> {
  await saveProjectMemory(cwd, {
    version: '1.0.0', lastScanned: Date.now(), projectRoot: cwd,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: TEST_COMMAND, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [], directoryMap: {}, hotPaths: [], userDirectives: [],
  } as never);
}

describe('scripts/memory-utility-posttool.mjs', () => {
  beforeAll(() => {
    // The hook loads dist/hooks/memory-utility-bridge.cjs, which is not in the repository: build it from the current source.
    execFileSync(process.execPath, [join(PACKAGE_ROOT, 'scripts', 'build-memory-utility-bridge.mjs')], {
      cwd: PACKAGE_ROOT,
      stdio: 'ignore',
      timeout: 120_000,
    });
  });

  afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  it('answers silently and records nothing while OMC_MEMORY_UTILITY is off', () => {
    const cwd = tempDir('utility-script-off-');
    const result = runHook(bash(cwd, 's-utility-off', TEST_COMMAND, 'Error: Exit code 1'), {});

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(SILENT);
    expect(existsSync(observationsPath(cwd))).toBe(false);
  });

  it('records the set observation for a test that passes after a failure and a recall', async () => {
    const cwd = tempDir('utility-script-on-');
    await seedTestCommand(cwd);
    const env = { OMC_MEMORY_UTILITY: '1' };
    const sessionId = 's-utility-on';

    expect(runHook(bash(cwd, sessionId, TEST_COMMAND, 'Error: Exit code 1'), env).stdout.trim()).toBe(SILENT);
    runHook({
      hook_event_name: 'PostToolUse', session_id: sessionId, cwd, tool_name: WIKI_QUERY, tool_input: { query: 'deploy' },
      tool_response: '**File:** deploy.md | **Tags:** deploy | **Score:** 1',
    }, env);
    expect(runHook(bash(cwd, sessionId, TEST_COMMAND, 'ok'), env).stdout.trim()).toBe(SILENT);

    const rows = observationRows(cwd);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ scope: 'set', memory_ids: ['wiki:deploy'], label: 'helpful', evidence: 'deterministic_effect' });
  });

  it('records the same set observation when the failing test arrives as PostToolUseFailure', async () => {
    const cwd = tempDir('utility-script-failure-');
    await seedTestCommand(cwd);
    const env = { OMC_MEMORY_UTILITY: '1' };
    const sessionId = 's-utility-failure';

    expect(runHook(failedBash(cwd, sessionId, TEST_COMMAND), env).stdout.trim()).toBe(SILENT);
    runHook(query(cwd, sessionId, 'deploy.md'), env);
    expect(runHook(bash(cwd, sessionId, TEST_COMMAND, 'ok'), env).stdout.trim()).toBe(SILENT);

    const rows = observationRows(cwd);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ scope: 'set', memory_ids: ['wiki:deploy'], label: 'helpful', evidence: 'deterministic_effect' });
  });

  it('does not count a Bash call the user interrupted as a passed run', async () => {
    const cwd = tempDir('utility-script-interrupt-');
    await seedTestCommand(cwd);
    const env = { OMC_MEMORY_UTILITY: '1' };
    const sessionId = 's-utility-interrupt';

    expect(runHook(failedBash(cwd, sessionId, TEST_COMMAND), env).stdout.trim()).toBe(SILENT);
    runHook(query(cwd, sessionId, 'deploy.md'), env);
    // Esc during a later run: its output comes back as a PostToolUse marked interrupted, and nothing passed.
    expect(runHook({
      hook_event_name: 'PostToolUse', session_id: sessionId, cwd, tool_name: 'Bash', tool_input: { command: TEST_COMMAND },
      tool_response: { stdout: '', stderr: 'Interrupted by user', interrupted: true },
    }, env).stdout.trim()).toBe(SILENT);
    // The same Esc reported as a failed call with is_interrupt.
    expect(runHook({
      hook_event_name: 'PostToolUseFailure', session_id: sessionId, cwd, tool_name: 'Bash', tool_input: { command: TEST_COMMAND },
      tool_use_id: 'toolu_utility_interrupt', error: 'Interrupted by user', is_interrupt: true,
    }, env).stdout.trim()).toBe(SILENT);
    expect(observationRows(cwd)).toEqual([]);

    // Neither interrupted run gave a verdict, so the failure still stands and the next full run counts.
    runHook(bash(cwd, sessionId, TEST_COMMAND, 'ok'), env);
    expect(observationRows(cwd).map(row => row.memory_ids)).toEqual([['wiki:deploy']]);
  });

  it('does not count a Bash call that runs in the background as a passed run', async () => {
    const cwd = tempDir('utility-script-background-');
    await seedTestCommand(cwd);
    const env = { OMC_MEMORY_UTILITY: '1' };
    const sessionId = 's-utility-background';

    expect(runHook(failedBash(cwd, sessionId, TEST_COMMAND), env).stdout.trim()).toBe(SILENT);
    runHook(query(cwd, sessionId, 'deploy.md'), env);
    // The launch of a background run answers with a task id, not with the result of the test.
    expect(runHook({
      hook_event_name: 'PostToolUse', session_id: sessionId, cwd, tool_name: 'Bash',
      tool_input: { command: TEST_COMMAND, run_in_background: true },
      tool_response: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bg-utility-1' },
    }, env).stdout.trim()).toBe(SILENT);
    expect(observationRows(cwd)).toEqual([]);

    runHook(bash(cwd, sessionId, TEST_COMMAND, 'ok'), env);
    expect(observationRows(cwd).map(row => row.memory_ids)).toEqual([['wiki:deploy']]);
  });

  it('does not take a passing run for a failure because its output prints exit code: 1', async () => {
    const cwd = tempDir('utility-script-exit-text-');
    await seedTestCommand(cwd);
    const env = { OMC_MEMORY_UTILITY: '1' };
    const sessionId = 's-utility-exit-text';

    expect(runHook(failedBash(cwd, sessionId, TEST_COMMAND), env).stdout.trim()).toBe(SILENT);
    runHook(query(cwd, sessionId, 'deploy.md'), env);
    expect(runHook(
      bash(cwd, sessionId, TEST_COMMAND, 'handles errors\nexit code: 1 expected by the case\nexit status 2 expected\nok\n'),
      env,
    ).stdout.trim()).toBe(SILENT);
    expect(observationRows(cwd).map(row => [row.scope, row.memory_ids, row.label])).toEqual([['set', ['wiki:deploy'], 'helpful']]);

    // The Claude Code marker line still marks a text output as a failed run.
    runHook(bash(cwd, sessionId, TEST_COMMAND, 'Error: Exit code 1'), env);
    runHook(query(cwd, sessionId, 'deploy.md'), env);
    runHook(bash(cwd, sessionId, TEST_COMMAND, 'ok'), env);
    expect(observationRows(cwd)).toHaveLength(2);
  });

  it('keeps the observations under the git root and the recall state of a hook started in a subdirectory under that subdirectory', async () => {
    const repo = tempDir('utility-script-subdir-');
    const cwd = join(repo, 'src');
    mkdirSync(cwd);
    await seedTestCommand(cwd);
    const env = { OMC_MEMORY_UTILITY: '1' };
    const sessionId = 's-utility-subdir';

    expect(runHook(failedBash(cwd, sessionId, TEST_COMMAND), env).stdout.trim()).toBe(SILENT);
    // The recall hook, started from the same subdirectory, keeps its state under that subdirectory.
    writeRecallState(cwd, sessionId, {
      ...emptyState(),
      turn: 1,
      injected: { 'wiki:deploy': { turn: 1, sha256: 'a'.repeat(64), preview: 'Deploy notes.' } },
    });
    expect(runHook(bash(cwd, sessionId, TEST_COMMAND, 'ok'), env).stdout.trim()).toBe(SILENT);

    expect(observationRows(repo).map(row => row.memory_ids)).toEqual([['wiki:deploy']]);
    expect(existsSync(observationsPath(cwd))).toBe(false);
  });

  it('writes no state while another process holds its lock, and records once the lock is free', async () => {
    const cwd = tempDir('utility-script-lock-');
    await seedTestCommand(cwd);
    const env = { OMC_MEMORY_UTILITY: '1' };
    const sessionId = 's-utility-lock';
    const statePath = join(getSessionStateDir(sessionId, cwd), 'memory-utility.json');
    mkdirSync(dirname(statePath), { recursive: true });
    // A fresh lock held by this live process: the hook waits for it, gives up, and writes nothing.
    writeFileSync(`${statePath}.lock`, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));

    expect(runHook(failedBash(cwd, sessionId, TEST_COMMAND), env).stdout.trim()).toBe(SILENT);
    expect(existsSync(statePath)).toBe(false);

    rmSync(`${statePath}.lock`);
    expect(runHook(failedBash(cwd, sessionId, TEST_COMMAND), env).stdout.trim()).toBe(SILENT);
    expect(existsSync(statePath)).toBe(true);
  });

  it('keeps every item that parallel hooks recall', async () => {
    const cwd = tempDir('utility-script-parallel-');
    await seedTestCommand(cwd);
    const env = { OMC_MEMORY_UTILITY: '1' };
    const sessionId = 's-utility-parallel';

    expect(runHook(failedBash(cwd, sessionId, TEST_COMMAND), env).stdout.trim()).toBe(SILENT);
    const pages = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'];
    const outputs = await Promise.all(pages.map(page => runHookAsync(query(cwd, sessionId, `${page}.md`), env)));
    expect(outputs).toEqual(pages.map(() => SILENT));

    expect(runHook(bash(cwd, sessionId, TEST_COMMAND, 'ok'), env).stdout.trim()).toBe(SILENT);
    expect(observationRows(cwd).map(row => row.memory_ids)).toEqual([pages.map(page => `wiki:${page}`).sort()]);
  });

  it('loads the verifier module only after the switch check', () => {
    const source = readFileSync(SCRIPT, 'utf-8');
    expect(source).not.toMatch(/^import .*post-tool-verifier/m);
    expect(source.indexOf('if (isDisabled) return')).toBeLessThan(source.indexOf("import('./post-tool-verifier.mjs')"));
  });

  it('is registered under PostToolUseFailure for Bash as an async hook', () => {
    const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'hooks', 'hooks.json'), 'utf-8')) as {
      hooks: Record<string, Array<{ matcher: string; hooks: Array<{ async?: boolean; args?: string[] }> }>>;
    };
    const hooks = (manifest.hooks.PostToolUseFailure ?? [])
      .filter(group => group.matcher === 'Bash')
      .flatMap(group => group.hooks);
    expect(hooks.some(hook => hook.async === true && hook.args?.at(-1)?.endsWith('/memory-utility-posttool.mjs') === true)).toBe(true);
  });
});
