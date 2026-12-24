import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface HookCommand {
  type: string;
  command: string;
  timeout: number;
  args?: string[];
}

interface HooksJson {
  hooks: Record<string, Array<{ matcher?: string; hooks: HookCommand[] }>>;
}

interface Resolution {
  targetPath: string;
  trustedPluginRoot: string;
}

interface RunnerExports {
  resolveWorkerTarget(resolution: Resolution, extraArgs: string[]): unknown;
  resolveTrustedSessionEndTarget(resolution: Resolution, extraArgs: string[]): unknown;
  resolveGenericChildCommand(targetPath: string, extraArgs: string[], platform: NodeJS.Platform): string[];
  grepContextPreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
  accountsNoticePreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
  resolveHookTimeoutMs(targetPath: string, extraArgs: string[]): { event: string; timeoutMs: number } | null;
  memoryHookPreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
}

const runner: RunnerExports = require('../../scripts/run.cjs');

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGIN_ROOT_VAR = '${CLAUDE_PLUGIN_ROOT}';
const HOOKS = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf-8')) as HooksJson;

// Node processes started by one hook entry, counted over every entry of an event whatever its matcher.
// - Trusted Worker hooks and trusted SessionEnd hooks run as Worker threads inside run.cjs: 1 process.
// - Any other hook: run.cjs spawns the script (Linux: 2 processes in total).
//   On Windows run.cjs first spawns a supervisor (--generic-child-supervisor) that spawns the script: 3.
// PostToolUse counts post-tool-grep-context.mjs (OMC_GREP_CONTEXT=1, default off) and memory-utility-posttool.mjs (OMC_MEMORY_UTILITY, default off, async) on top of its three Worker hooks: +2 each on Linux, +3 each on Windows.
// memory-recall.mjs (OMC_MEMORY_RECALL, default off) is a separate hook process on UserPromptSubmit, PreCompact and PostCompact: +2 each on Linux, +3 on Windows.
// PostToolUseFailure counts memory-utility-posttool.mjs (OMC_MEMORY_UTILITY, default off, async; registered for Bash failures) on top of post-tool-use-failure.mjs: +2 on Linux, +3 on Windows.
// Stop counts memory-capture.mjs (OMC_MEMORY_CAPTURE, default off), a separate hook process: +2 on Linux, +3 on Windows.
// These are the registered counts. With its switch off, each memory script exits in run.cjs before node starts it (memoryHookPreCheck).
// Counts are exact so that a change in hooks.json or in the runner's trusted lists shows up here.
// The pins count hook processes started by run.cjs, not the detached children session-start.mjs forks itself
// (deferLegacyToolFailureCleanup, deferToolFailureCleanupStabilization and refreshUpdateCacheInBackground spawn them).
const EXPECTED_LINUX: Record<string, number> = {
  UserPromptSubmit: 5,
  SessionStart: 6,
  PreToolUse: 3,
  PermissionRequest: 1,
  PostToolUse: 7,
  PostToolUseFailure: 4,
  SubagentStart: 2,
  SubagentStop: 2,
  PreCompact: 3,
  PostCompact: 2,
  InstructionsLoaded: 2,
  Stop: 13, // text-toolcall-guard.mjs and context-guard-stop.mjs run as Workers; memory-capture.mjs is a separate hook; workflow-drift-guard.mjs and code-simplifier.mjs run as children so they can be killed on timeout
  StopFailure: 1,
  SessionEnd: 1,
};

const EXPECTED_WINDOWS: Record<string, number> = {
  UserPromptSubmit: 6,
  SessionStart: 9,
  PreToolUse: 3,
  PermissionRequest: 1,
  PostToolUse: 9,
  PostToolUseFailure: 6,
  SubagentStart: 3,
  SubagentStop: 3,
  PreCompact: 4,
  PostCompact: 3,
  InstructionsLoaded: 3,
  Stop: 18, // text-toolcall-guard.mjs and context-guard-stop.mjs run as Workers; memory-capture.mjs is a separate hook; workflow-drift-guard.mjs and code-simplifier.mjs run as children so they can be killed on timeout
  StopFailure: 1,
  SessionEnd: 1,
};

// Mirrors the branch order of run.cjs main (Worker, SessionEnd, spawned child). Keep in sync with run.cjs.
function nodeProcessesForHook(hook: HookCommand, platform: NodeJS.Platform): number {
  const [runCjsArg, scriptArg, ...extraArgs] = hook.args ?? [];
  if (hook.command !== 'node' || !runCjsArg?.endsWith('/scripts/run.cjs') || !scriptArg) {
    throw new Error(`hook is not a run.cjs invocation: ${JSON.stringify(hook)}`);
  }
  const targetPath = scriptArg.replace(PLUGIN_ROOT_VAR, REPO_ROOT);
  if (!existsSync(targetPath)) throw new Error(`hook target is missing: ${targetPath}`);
  // Outside an account session (no OMC_ACCOUNTS_STATE_DIR) the account notice exits in run.cjs, before its own process starts.
  if (runner.accountsNoticePreCheck(targetPath, {}) === 0) return 1;

  const resolution: Resolution = { targetPath, trustedPluginRoot: REPO_ROOT };
  if (runner.resolveWorkerTarget(resolution, extraArgs)) return 1;
  if (runner.resolveTrustedSessionEndTarget(resolution, extraArgs)) return 1;

  const command = runner.resolveGenericChildCommand(targetPath, extraArgs, platform);
  return command[1] === '--generic-child-supervisor' ? 3 : 2;
}

function nodeProcessesPerEvent(platform: NodeJS.Platform): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [event, entries] of Object.entries(HOOKS.hooks)) {
    counts[event] = entries
      .flatMap(entry => entry.hooks)
      .reduce((total, hook) => total + nodeProcessesForHook(hook, platform), 0);
  }
  return counts;
}

describe('hook process budget (hooks/hooks.json through scripts/run.cjs)', () => {
  it('pins node processes per hook event on Linux', () => {
    expect(nodeProcessesPerEvent('linux')).toEqual(EXPECTED_LINUX);
  });

  it('pins node processes per hook event on Windows', () => {
    expect(nodeProcessesPerEvent('win32')).toEqual(EXPECTED_WINDOWS);
  });

  it('starts no grep context child unless OMC_GREP_CONTEXT=1', () => {
    const target = join(REPO_ROOT, 'scripts', 'post-tool-grep-context.mjs');
    expect(runner.grepContextPreCheck(target, {})).toBe(0);
    expect(runner.grepContextPreCheck(target, { OMC_GREP_CONTEXT: '0' })).toBe(0);
    expect(runner.grepContextPreCheck(target, { OMC_GREP_CONTEXT: '1' })).toBeNull();
    expect(runner.grepContextPreCheck(join(REPO_ROOT, 'scripts', 'post-tool-verifier.mjs'), {})).toBeNull();
  });

  it('run.cjs exits before the grep context hook unless OMC_GREP_CONTEXT=1 (a hook child would answer continue)', () => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key !== 'OMC_GREP_CONTEXT' && key !== 'DISABLE_OMC'),
    );
    const payload = JSON.stringify({
      session_id: 'grep-budget',
      cwd: REPO_ROOT,
      tool_name: 'Bash',
      tool_input: { command: 'grep -rn export src' },
      tool_response: { stdout: '', stderr: '', interrupted: false, isImage: false },
    });
    const args = [join(REPO_ROOT, 'scripts', 'run.cjs'), join(REPO_ROOT, 'scripts', 'post-tool-grep-context.mjs')];
    const run = (extra: Record<string, string>) => spawnSync(process.execPath, args, {
      cwd: REPO_ROOT,
      env: { ...env, CLAUDE_PLUGIN_ROOT: REPO_ROOT, ...extra },
      input: payload,
      encoding: 'utf-8',
      timeout: 30_000,
    });

    const off = run({});
    expect(off.status).toBe(0);
    expect(off.stdout).toBe('');

    const on = run({ OMC_GREP_CONTEXT: '1' });
    expect(on.status).toBe(0);
    expect(JSON.parse(on.stdout.trim())).toMatchObject({ continue: true });
  });

  it('the account notice exits in run.cjs outside an account session, and only there', () => {
    const notice = join(REPO_ROOT, 'scripts', 'accounts-notice.mjs');
    expect(runner.accountsNoticePreCheck(notice, {})).toBe(0);
    expect(runner.accountsNoticePreCheck(notice, { OMC_ACCOUNTS_STATE_DIR: '   ' })).toBe(0);
    expect(runner.accountsNoticePreCheck(notice, { OMC_ACCOUNTS_STATE_DIR: '/state/accounts' })).toBeNull();
    expect(runner.accountsNoticePreCheck(join(REPO_ROOT, 'scripts', 'session-start.mjs'), {})).toBeNull();
  });

  it('each registration of the account notice resolves its own timeout budget (Stop and StopFailure 5 s, UserPromptSubmit 30 s)', () => {
    const notice = join(REPO_ROOT, 'scripts', 'accounts-notice.mjs');
    expect(runner.resolveHookTimeoutMs(notice, ['prompt'])).toEqual({ event: 'UserPromptSubmit', timeoutMs: 30000 });
    expect(runner.resolveHookTimeoutMs(notice, ['stop'])).toEqual({ event: 'Stop', timeoutMs: 5000 });
    expect(runner.resolveHookTimeoutMs(notice, ['failure'])).toEqual({ event: 'StopFailure', timeoutMs: 5000 });
  });

  it('starts no memory recall, capture or utility child unless its switch is on', () => {
    const recall = join(REPO_ROOT, 'scripts', 'memory-recall.mjs');
    const capture = join(REPO_ROOT, 'scripts', 'memory-capture.mjs');
    expect(runner.memoryHookPreCheck(recall, {})).toBe(0);
    expect(runner.memoryHookPreCheck(recall, { OMC_MEMORY_RECALL: 'off' })).toBe(0);
    expect(runner.memoryHookPreCheck(recall, { OMC_MEMORY_RECALL: 'on' })).toBeNull();
    expect(runner.memoryHookPreCheck(recall, { OMC_MEMORY_RECALL: 'shadow' })).toBeNull();
    expect(runner.memoryHookPreCheck(capture, {})).toBe(0);
    expect(runner.memoryHookPreCheck(capture, { OMC_MEMORY_CAPTURE: '1' })).toBeNull();
    const utility = join(REPO_ROOT, 'scripts', 'memory-utility-posttool.mjs');
    expect(runner.memoryHookPreCheck(utility, {})).toBe(0);
    expect(runner.memoryHookPreCheck(utility, { OMC_MEMORY_UTILITY: '1' })).toBeNull();
    expect(runner.memoryHookPreCheck(join(REPO_ROOT, 'scripts', 'post-tool-verifier.mjs'), {})).toBeNull();
  });

  it('run.cjs starts a memory hook child only when its switch is on', () => {
    const runHook = (script: string, payload: Record<string, unknown>, extra: Record<string, string>) => spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'run.cjs'), join(REPO_ROOT, 'scripts', script)], {
      cwd: REPO_ROOT,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: REPO_ROOT, OMC_MEMORY_RECALL: '', OMC_MEMORY_CAPTURE: '', ...extra },
      input: JSON.stringify(payload),
      encoding: 'utf-8',
      timeout: 30_000,
    });
    const promptPayload = { hook_event_name: 'UserPromptSubmit', session_id: 'budget-recall', cwd: REPO_ROOT, prompt: 'hi' };
    const stopPayload = { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'Done.' };

    const recallOff = runHook('memory-recall.mjs', promptPayload, {});
    expect(recallOff.status).toBe(0);
    expect(recallOff.stdout).toBe('');

    const captureOff = runHook('memory-capture.mjs', stopPayload, {});
    expect(captureOff.status).toBe(0);
    expect(captureOff.stdout).toBe('');

    const captureOn = runHook('memory-capture.mjs', stopPayload, { OMC_MEMORY_CAPTURE: '1' });
    expect(captureOn.status).toBe(0);
    expect(JSON.parse(captureOn.stdout.trim())).toMatchObject({ continue: true });
  });

  it('registers only the state-checkpoint script and the recall list on PreCompact', () => {
    // Claude Code discards PreCompact systemMessage/continue and feeds stdout to the summarizer, so the scripts that
    // print that JSON must stay out of this event. The recall script prints plain text here (the list of items it
    // injected), never JSON, and is the only addition.
    const targets = (HOOKS.hooks.PreCompact ?? [])
      .flatMap(entry => entry.hooks)
      .map(hook => hook.args?.at(-1)?.replace(`${PLUGIN_ROOT_VAR}/`, ''));

    expect(targets).toEqual(['scripts/pre-compact.mjs', 'scripts/memory-recall.mjs']);
  });
});
