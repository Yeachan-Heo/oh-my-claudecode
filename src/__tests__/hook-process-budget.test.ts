import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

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
  channelStreamPreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
  stopFailureRecordPreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
  accountsNoticePreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
  deliveryCheckPreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
  visionBridgePreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
  observationsPreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
  prWatchWakePreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
  codeSimplifierPreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
  budgetGuardPreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
  checkQueuePreCheck(targetPath: string, env: Record<string, string | undefined>, platform: NodeJS.Platform): number | null;
  checkQueueReleasePreCheck(targetPath: string, env: Record<string, string | undefined>, extraArgs?: string[]): number | null;
  turnFailedPreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
  resolveHookTimeoutMs(targetPath: string, extraArgs: string[]): { event: string; timeoutMs: number } | null;
  memoryHookPreCheck(targetPath: string, env: Record<string, string | undefined>): number | null;
}

const runner: RunnerExports = require('../../scripts/run.cjs');

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGIN_ROOT_VAR = '${CLAUDE_PLUGIN_ROOT}';
const HOOKS = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf-8')) as HooksJson;
// Fresh OMC_HOME without config.json: the prechecks read no host global config.
const EMPTY_OMC_HOME = mkdtempSync(join(tmpdir(), 'omc-budget-home-'));
afterAll(() => rmSync(EMPTY_OMC_HOME, { recursive: true, force: true }));

// Node processes started by one hook entry, counted over every entry of an event whatever its matcher.
// - Trusted Worker hooks and trusted SessionEnd hooks run as Worker threads inside run.cjs: 1 process.
// - Any other hook: run.cjs spawns the script (Linux: 2 processes in total).
//   On Windows run.cjs first spawns a supervisor (--generic-child-supervisor) that spawns the script: 3.
// PostToolUse counts post-tool-grep-context.mjs (OMC_GREP_CONTEXT=1, default off) and memory-utility-posttool.mjs (OMC_MEMORY_UTILITY, default off, async): +2 each on Linux, +3 each on Windows.
// PreToolUse counts memory-bridge-pretool.mjs and PostToolUse observation-capture.mjs (OMC_OBSERVATIONS, default off): +1 each, they exit in run.cjs.
// memory-recall.mjs (memorySwitch('recall'): OMC_MEMORY_RECALL, or OMC_MEMORY=1 while it is unset; default off) is a separate hook process on UserPromptSubmit, PreCompact and PostCompact: +2 each on Linux, +3 on Windows.
// PostToolUseFailure counts memory-utility-posttool.mjs (OMC_MEMORY_UTILITY, default off, async; registered for Bash failures) on top of post-tool-use-failure.mjs: +2 on Linux, +3 on Windows.
// Stop counts memory-capture.mjs (OMC_MEMORY_CAPTURE, default off), a separate hook process: +2 on Linux, +3 on Windows.
// These are the registered counts. With its switch off, each memory script exits in run.cjs before node starts it (memoryHookPreCheck).
// Counts are exact so that a change in hooks.json or in the runner's trusted lists shows up here.
// The pins count hook processes started by run.cjs, not the detached children session-start.mjs forks itself
// (deferLegacyToolFailureCleanup, deferToolFailureCleanupStabilization and refreshUpdateCacheInBackground spawn them),
// nor the detached --install-beads child that beads-prime.mjs starts in a remote web session.
// The code-pointers block is added inside skill-injector (UserPromptSubmit) and pre-tool-enforcer (PreToolUse, Agent|Task),
// so hooks/hooks.json starts no extra node process for it, with the switches off or on.
// PreToolUse counts the run budget gate (scripts/budget-gate.mjs) as a trusted Worker: 1 process, on top of the other hooks.
// It reads its own stdin and writes its own decision, so it is not merged into pre-tool-enforcer.mjs (a Worker that writes
// its PreToolUse output on several paths). The gate exits at once unless a run budget (OMC_RUN_BUDGET_TOKENS,
// OMC_RUN_BUDGET_USD or OMC_BUDGET_ENFORCE=hard), OMC_AGENT_MAX_STEPS or OMC_LOOP_ACTION is set, but the process still
// starts for every tool call. git-guardrails.mjs is a trusted Worker registered on both the Bash and PowerShell matchers,
// so each registration is 1 process.
// PreToolUse counts check-queue-hook.mjs: 1 process, it exits in run.cjs unless OMC_CHECK_QUEUE=1 with no CI and not on Windows.
// PermissionDenied counts check-queue-release.mjs: 1 process, it exits in run.cjs unless the background limit may be set (argument PermissionDenied). PostToolBatch and Stop count check-queue-release.mjs: 1 process each, it exits in run.cjs without a tool ticket file.
const EXPECTED_LINUX: Record<string, number> = {
  UserPromptSubmit: 5,
  UserPromptExpansion: 1,
  SessionStart: 6,
  PreToolUse: 10,
  PermissionRequest: 3,
  PermissionDenied: 1,
  Notification: 2,
  PostToolUse: 13, // project hooks as workers plus four children: the grep context hook, memory-utility-posttool.mjs, media-wake.mjs and auto-check.mjs; vision-bridge.mjs and observation-capture.mjs stop in run.cjs
  PostToolUseFailure: 4,
  SubagentStart: 2,
  SubagentStop: 2,
  PreCompact: 3,
  PostCompact: 2,
  InstructionsLoaded: 2,
  PostToolBatch: 1, // check-queue-release.mjs, exits in run.cjs without a tool ticket file
  Stop: 19, // check-queue-release.mjs (1, exits in run.cjs without a tool ticket file); text-toolcall-guard.mjs and context-guard-stop.mjs run as Workers; workflow-drift-guard.mjs and auto-commit.mjs run as children so they can be killed on timeout; code-simplifier.mjs is a child only with codeSimplifier enabled in the global config (one process otherwise); budget-guard.mjs is a child only with a positive OMC_RUN_BUDGET_TOKENS, OMC_STOP_PRIMARY=1 or a persistent-mode skip (one process otherwise); auto-check.mjs stop child; stop-dispatch.mjs (2 processes) starts on every Stop, with OMC_STOP_PRIMARY on or off; memory-capture.mjs child (2); pr-watch-wake.mjs is a child on every Stop only with OMC_PR_WATCH=1 or OMC_EVENT_WATCH=1
  StopFailure: 4, // accounts-notice.mjs (1, outside an account session), channel-stream-hook.mjs (1, OMC_CHANNEL_STREAM unset), stop-failure-record.mjs (1, OMC_JEV_STOP_FAILURE unset) and turn-failed-notify.mjs (1, no chat switch or no events.turn-failed entry): each only run.cjs
  SessionEnd: 1,
  Interrupt: 4, // pending-ask.mjs runs as a spawned child (2); channel-stream-hook.mjs (1, OMC_CHANNEL_STREAM unset) and check-queue-release.mjs (1) exit in run.cjs
};

const EXPECTED_WINDOWS: Record<string, number> = {
  UserPromptSubmit: 6,
  UserPromptExpansion: 1,
  SessionStart: 9,
  PreToolUse: 10,
  PermissionRequest: 4,
  PermissionDenied: 1,
  Notification: 3,
  PostToolUse: 17, // project hooks as workers plus four children: the grep context hook, memory-utility-posttool.mjs, media-wake.mjs and auto-check.mjs; vision-bridge.mjs and observation-capture.mjs stop in run.cjs
  PostToolUseFailure: 6,
  SubagentStart: 3,
  SubagentStop: 3,
  PreCompact: 4,
  PostCompact: 3,
  InstructionsLoaded: 3,
  PostToolBatch: 1,
  Stop: 25, // check-queue-release.mjs (1, exits in run.cjs without a tool ticket file); text-toolcall-guard.mjs and context-guard-stop.mjs run as Workers; workflow-drift-guard.mjs and auto-commit.mjs run as children so they can be killed on timeout; code-simplifier.mjs is a child only with codeSimplifier enabled in the global config (one process otherwise); budget-guard.mjs is a child only with a positive OMC_RUN_BUDGET_TOKENS, OMC_STOP_PRIMARY=1 or a persistent-mode skip (one process otherwise); auto-check.mjs stop child; stop-dispatch.mjs (3 processes) starts on every Stop, with OMC_STOP_PRIMARY on or off; memory-capture.mjs child (3); pr-watch-wake.mjs is a child on every Stop only with OMC_PR_WATCH=1 or OMC_EVENT_WATCH=1
  StopFailure: 4, // the four StopFailure scripts exit in run.cjs with their switches off, one process each (as on Linux)
  SessionEnd: 1,
  Interrupt: 5, // pending-ask.mjs runs as a spawned child behind the Windows supervisor (3); channel-stream-hook.mjs (1, OMC_CHANNEL_STREAM unset) and check-queue-release.mjs (1) exit in run.cjs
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
  // With OMC_CHANNEL_STREAM unset the channel stream hook (StopFailure and Interrupt) exits in run.cjs before its script starts.
  if (runner.channelStreamPreCheck(targetPath, {}) === 0) return 1;
  // With OMC_JEV_STOP_FAILURE unset the StopFailure record exits in run.cjs before its script starts.
  if (runner.stopFailureRecordPreCheck(targetPath, {}) === 0) return 1;
  // With OMC_DELIVERY_CHECK_COMMAND unset the delivery check exits in run.cjs too; the budget is pinned with the switch unset.
  if (runner.deliveryCheckPreCheck(targetPath, {}) === 0) return 1;
  // The vision bridge stops in run.cjs unless OMC_VISION_BRIDGE is 1, as it does in every session that has not turned it on.
  if (runner.visionBridgePreCheck(targetPath, {}) === 0) return 1;
  // With OMC_OBSERVATIONS unset the observation hooks exit in run.cjs: only the runner process starts.
  if (runner.observationsPreCheck(targetPath, {}) === 0) return 1;
  // With both switches off (no OMC_PR_WATCH=1 and no OMC_EVENT_WATCH=1) run.cjs exits before the pr-watch-wake child starts.
  if (runner.prWatchWakePreCheck(targetPath, {}) === 0) return 1;
  // With no config.json in OMC_HOME, codeSimplifier stays disabled and the hook exits in run.cjs before its child starts.
  if (runner.codeSimplifierPreCheck(targetPath, { OMC_HOME: EMPTY_OMC_HOME }) === 0) return 1;
  // The budget guard exits in run.cjs unless it has a job (a positive OMC_RUN_BUDGET_TOKENS, OMC_STOP_PRIMARY=1 or a persistent-mode skip);
  // with the default env it stops in run.cjs, and persistent-mode.mjs keeps the usage ledger.
  if (runner.budgetGuardPreCheck(targetPath, { OMC_HOME: EMPTY_OMC_HOME }) === 0) return 1;
  // The check queue hook exits in run.cjs without OMC_CHECK_QUEUE=1, and the release hook without a tool ticket in the queue directory, unless it is
  // the PermissionDenied entry while a background limit may be set. The user config is isolated too: the limit lookup reads XDG_CONFIG_HOME, APPDATA.
  if (runner.checkQueuePreCheck(targetPath, { OMC_HOME: EMPTY_OMC_HOME }, platform) === 0) return 1;
  if (runner.checkQueueReleasePreCheck(targetPath, { OMC_HOME: EMPTY_OMC_HOME, XDG_CONFIG_HOME: EMPTY_OMC_HOME, APPDATA: EMPTY_OMC_HOME }, extraArgs) === 0) return 1;
  // turn-failed-notify.mjs exits in run.cjs unless a chat switch is 1 and events.turn-failed is enabled; with no switch set it stops there.
  if (runner.turnFailedPreCheck(targetPath, {}) === 0) return 1;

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

  it('SubagentStop runs only the subagent tracker (its critic verdict runs in-process, no hook of its own)', () => {
    const targets = (HOOKS.hooks.SubagentStop ?? [])
      .flatMap(entry => entry.hooks)
      .map(hook => hook.args?.[1]);
    expect(targets).toEqual([`${PLUGIN_ROOT_VAR}/scripts/subagent-tracker.mjs`]);
  });

  it('starts no observation hook child unless OMC_OBSERVATIONS=1', () => {
    for (const script of ['observation-capture.mjs', 'memory-bridge-pretool.mjs']) {
      const target = join(REPO_ROOT, 'scripts', script);
      expect(runner.observationsPreCheck(target, {})).toBe(0);
      expect(runner.observationsPreCheck(target, { OMC_OBSERVATIONS: '0' })).toBe(0);
      expect(runner.observationsPreCheck(target, { OMC_OBSERVATIONS: '1' })).toBeNull();
    }
    expect(runner.observationsPreCheck(join(REPO_ROOT, 'scripts', 'session-start.mjs'), {})).toBeNull();
  });

  it('starts the capture child, not the bridge one, for the remote spool alone (OMC_MEMORY_REMOTE_INGEST=1)', () => {
    const env = { OMC_MEMORY_REMOTE_INGEST: '1' };
    expect(runner.observationsPreCheck(join(REPO_ROOT, 'scripts', 'observation-capture.mjs'), env)).toBeNull();
    expect(runner.observationsPreCheck(join(REPO_ROOT, 'scripts', 'memory-bridge-pretool.mjs'), env)).toBe(0);
  });

  it('run.cjs starts the observation capture child only with OMC_OBSERVATIONS=1', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-budget-obs-'));
    try {
      // A preload records the script name of every node process: the runner itself and any child it starts (NODE_OPTIONS reaches children).
      // The name is argv[1] only: argv[2] of the runner is the hook's path, so the whole argv would name the hook in the runner's own line.
      const preload = join(root, 'record-starts.cjs');
      const log = join(root, 'starts.log');
      writeFileSync(preload, "require('node:fs').appendFileSync(process.env.PRELOAD_LOG, require('node:path').basename(process.argv[1] || '') + '\\n');\n");
      const payload = JSON.stringify({
        session_id: 'budget',
        cwd: root,
        tool_name: 'Bash',
        tool_input: { command: 'true' },
        tool_response: { stdout: '', stderr: '', interrupted: false, isImage: false },
      });
      const run = (extra: Record<string, string>) => {
        rmSync(log, { force: true });
        const result = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'run.cjs'), join(REPO_ROOT, 'scripts', 'observation-capture.mjs')], {
          cwd: root,
          input: payload,
          encoding: 'utf-8',
          timeout: 30_000,
          env: { PATH: process.env.PATH ?? '', HOME: root, CLAUDE_PLUGIN_ROOT: REPO_ROOT, NODE_OPTIONS: `--require ${preload}`, PRELOAD_LOG: log, ...extra },
        });
        return { status: result.status, starts: existsSync(log) ? readFileSync(log, 'utf-8').split('\n').filter(Boolean) : [] };
      };

      const off = run({});
      expect(off.status).toBe(0);
      expect(off.starts).toContain('run.cjs');
      expect(off.starts).not.toContain('observation-capture.mjs');

      const on = run({ OMC_OBSERVATIONS: '1' });
      expect(on.starts).toContain('observation-capture.mjs');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('starts no pr-watch wake child unless OMC_PR_WATCH=1 or OMC_EVENT_WATCH=1', () => {
    const target = join(REPO_ROOT, 'scripts', 'pr-watch-wake.mjs');
    expect(runner.prWatchWakePreCheck(target, {})).toBe(0);
    expect(runner.prWatchWakePreCheck(target, { OMC_PR_WATCH: '0', OMC_EVENT_WATCH: '0' })).toBe(0);
    expect(runner.prWatchWakePreCheck(target, { OMC_PR_WATCH: '1' })).toBeNull();
    expect(runner.prWatchWakePreCheck(target, { OMC_EVENT_WATCH: '1' })).toBeNull();
    expect(runner.prWatchWakePreCheck(join(REPO_ROOT, 'scripts', 'session-start.mjs'), {})).toBeNull();
  });

  it('run.cjs starts the pr-watch wake child only with OMC_PR_WATCH=1 or OMC_EVENT_WATCH=1', () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-budget-wake-')));
    try {
      // The preload records the script name of each node process, as in the observation test above.
      const preload = join(root, 'record-starts.cjs');
      const log = join(root, 'starts.log');
      writeFileSync(preload, "require('node:fs').appendFileSync(process.env.PRELOAD_LOG, require('node:path').basename(process.argv[1] || '') + '\\n');\n");
      const payload = JSON.stringify({ session_id: 'budget-wake', cwd: root });
      const run = (extra: Record<string, string>) => {
        rmSync(log, { force: true });
        spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'run.cjs'), join(REPO_ROOT, 'scripts', 'pr-watch-wake.mjs')], {
          cwd: root,
          input: payload,
          encoding: 'utf-8',
          timeout: 30_000,
          env: { PATH: process.env.PATH ?? '', HOME: root, USERPROFILE: root, CLAUDE_PLUGIN_ROOT: REPO_ROOT, NODE_OPTIONS: `--require ${preload}`, PRELOAD_LOG: log, ...extra },
        });
        return existsSync(log) ? readFileSync(log, 'utf-8').split('\n').filter(Boolean) : [];
      };

      const off = run({});
      expect(off).toContain('run.cjs');
      expect(off).not.toContain('pr-watch-wake.mjs');

      const on = run({ OMC_EVENT_WATCH: '1' });
      expect(on).toContain('pr-watch-wake.mjs');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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

  it('registers no code-pointers hook: with the switches off it would cost a node process per prompt and per Agent call', () => {
    expect(JSON.stringify(HOOKS.hooks)).not.toContain('code-pointers');
  });

  it('the account notice exits in run.cjs outside an account session, and only there', () => {
    const notice = join(REPO_ROOT, 'scripts', 'accounts-notice.mjs');
    expect(runner.accountsNoticePreCheck(notice, {})).toBe(0);
    expect(runner.accountsNoticePreCheck(notice, { OMC_ACCOUNTS_STATE_DIR: '   ' })).toBe(0);
    expect(runner.accountsNoticePreCheck(notice, { OMC_ACCOUNTS_STATE_DIR: '/state/accounts' })).toBeNull();
    expect(runner.accountsNoticePreCheck(join(REPO_ROOT, 'scripts', 'session-start.mjs'), {})).toBeNull();
  });

  it('the vision bridge stops in run.cjs unless OMC_VISION_BRIDGE is 1', () => {
    const bridge = join(REPO_ROOT, 'scripts', 'vision-bridge.mjs');
    expect(runner.visionBridgePreCheck(bridge, {})).toBe(0);
    expect(runner.visionBridgePreCheck(bridge, { OMC_VISION_BRIDGE: '0' })).toBe(0);
    expect(runner.visionBridgePreCheck(bridge, { OMC_VISION_BRIDGE: '1' })).toBeNull();
    expect(runner.visionBridgePreCheck(join(REPO_ROOT, 'scripts', 'session-start.mjs'), {})).toBeNull();
  });

  it('each registration of the account notice resolves its own timeout budget (Stop and StopFailure 5 s, UserPromptSubmit 30 s)', () => {
    const notice = join(REPO_ROOT, 'scripts', 'accounts-notice.mjs');
    expect(runner.resolveHookTimeoutMs(notice, ['prompt'])).toEqual({ event: 'UserPromptSubmit', timeoutMs: 30000 });
    expect(runner.resolveHookTimeoutMs(notice, ['stop'])).toEqual({ event: 'Stop', timeoutMs: 5000 });
    expect(runner.resolveHookTimeoutMs(notice, ['failure'])).toEqual({ event: 'StopFailure', timeoutMs: 5000 });
  });

  it('every registration of the memory recall script has the same 8 s timeout, so its budget is one value', () => {
    const recall = join(REPO_ROOT, 'scripts', 'memory-recall.mjs');
    const registrations = Object.values(HOOKS.hooks)
      .flatMap(entries => entries.flatMap(entry => entry.hooks))
      .filter(hook => hook.args?.at(-1) === `${PLUGIN_ROOT_VAR}/scripts/memory-recall.mjs`);

    expect(registrations.map(hook => hook.timeout)).toEqual([8, 8, 8]);
    expect(runner.resolveHookTimeoutMs(recall, [])).toEqual({ event: 'UserPromptSubmit', timeoutMs: 8000 });
  });

  it('starts no memory recall, capture or utility child unless its switch is on', () => {
    const recall = join(REPO_ROOT, 'scripts', 'memory-recall.mjs');
    const capture = join(REPO_ROOT, 'scripts', 'memory-capture.mjs');
    expect(runner.memoryHookPreCheck(recall, {})).toBe(0);
    expect(runner.memoryHookPreCheck(recall, { OMC_MEMORY_RECALL: 'off' })).toBe(0);
    expect(runner.memoryHookPreCheck(recall, { OMC_MEMORY_RECALL: 'on' })).toBeNull();
    expect(runner.memoryHookPreCheck(recall, { OMC_MEMORY_RECALL: 'shadow' })).toBeNull();
    expect(runner.memoryHookPreCheck(recall, { OMC_MEMORY: '1' })).toBeNull();
    expect(runner.memoryHookPreCheck(recall, { OMC_MEMORY: '1', OMC_MEMORY_RECALL: 'off' })).toBe(0);
    expect(runner.memoryHookPreCheck(capture, {})).toBe(0);
    expect(runner.memoryHookPreCheck(capture, { OMC_MEMORY_CAPTURE: '1' })).toBeNull();
    expect(runner.memoryHookPreCheck(capture, { OMC_MEMORY: '1' })).toBe(0);
    const utility = join(REPO_ROOT, 'scripts', 'memory-utility-posttool.mjs');
    expect(runner.memoryHookPreCheck(utility, {})).toBe(0);
    expect(runner.memoryHookPreCheck(utility, { OMC_MEMORY_UTILITY: '1' })).toBeNull();
    expect(runner.memoryHookPreCheck(join(REPO_ROOT, 'scripts', 'post-tool-verifier.mjs'), {})).toBeNull();
  });

  it('the delivery check exits in run.cjs while its switch is unset, and only there', () => {
    const hook = join(REPO_ROOT, 'scripts', 'delivery-check-hook.mjs');
    expect(runner.deliveryCheckPreCheck(hook, {})).toBe(0);
    expect(runner.deliveryCheckPreCheck(hook, { OMC_DELIVERY_CHECK_COMMAND: '/x/check.cjs' })).toBeNull();
    expect(runner.deliveryCheckPreCheck(join(REPO_ROOT, 'scripts', 'session-start.mjs'), {})).toBeNull();
  });

  it('registers only the memory recall script on PostCompact, which run.cjs stops while its switch is unset', () => {
    const targets = (HOOKS.hooks.PostCompact ?? [])
      .flatMap(entry => entry.hooks)
      .map(hook => hook.args?.at(-1)?.replace(`${PLUGIN_ROOT_VAR}/`, ''));

    expect(targets).toEqual(['scripts/memory-recall.mjs']);
  });

  it('run.cjs starts a memory hook child only when its switch is on', () => {
    const runHook = (script: string, payload: Record<string, unknown>, extra: Record<string, string>) => spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'run.cjs'), join(REPO_ROOT, 'scripts', script)], {
      cwd: REPO_ROOT,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: REPO_ROOT, OMC_MEMORY: '', OMC_MEMORY_RECALL: '', OMC_MEMORY_CAPTURE: '', ...extra },
      input: JSON.stringify(payload),
      encoding: 'utf-8',
      timeout: 30_000,
    });
    const promptPayload = { hook_event_name: 'UserPromptSubmit', session_id: 'budget-recall', cwd: REPO_ROOT, prompt: 'hi' };
    const stopPayload = { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'Done.' };

    const recallOff = runHook('memory-recall.mjs', promptPayload, {});
    expect(recallOff.status).toBe(0);
    expect(recallOff.stdout).toBe('');

    // OMC_MEMORY=1 starts the recall child (it answers), and an explicit OMC_MEMORY_RECALL=off keeps it from starting.
    const recallUmbrella = runHook('memory-recall.mjs', promptPayload, { OMC_MEMORY: '1' });
    expect(recallUmbrella.status).toBe(0);
    expect(JSON.parse(recallUmbrella.stdout.trim())).toEqual({ continue: true, suppressOutput: true });
    const recallUmbrellaOff = runHook('memory-recall.mjs', promptPayload, { OMC_MEMORY: '1', OMC_MEMORY_RECALL: 'off' });
    expect(recallUmbrellaOff.stdout).toBe('');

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
