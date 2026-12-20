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
  codePointersPreCheck(targetPath: string, env: NodeJS.ProcessEnv): number | null;
}

const runner: RunnerExports = require('../../scripts/run.cjs');

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGIN_ROOT_VAR = '${CLAUDE_PLUGIN_ROOT}';
const HOOKS = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf-8')) as HooksJson;

// Node processes started by one hook entry, counted over every entry of an event whatever its matcher.
// - Trusted Worker hooks and trusted SessionEnd hooks run as Worker threads inside run.cjs: 1 process.
// - Any other hook: run.cjs spawns the script (Linux: 2 processes in total).
//   On Windows run.cjs first spawns a supervisor (--generic-child-supervisor) that spawns the script: 3.
// Counts are exact so that a change in hooks.json or in the runner's trusted lists shows up here.
// The pins count hook processes started by run.cjs, not the detached children session-start.mjs forks itself
// (deferLegacyToolFailureCleanup, deferToolFailureCleanupStabilization and refreshUpdateCacheInBackground spawn them).
// code-pointers.mjs is registered twice, on UserPromptSubmit and on PreToolUse for Agent|Task. While both of its switches are off,
// run.cjs exits before it starts the script, so each registration costs only the run.cjs process.
const EXPECTED_LINUX: Record<string, number> = {
  UserPromptSubmit: 5, // keyword-detector and skill-injector (1 each), media-understanding (2), code-pointers (1)
  SessionStart: 6,
  PreToolUse: 4, // pre-tool-enforcer, git-guardrails and computer-guard (1 each), code-pointers for Agent|Task (1)
  PermissionRequest: 1,
  PostToolUse: 3,
  PostToolUseFailure: 2,
  SubagentStart: 2,
  SubagentStop: 2,
  PreCompact: 1,
  InstructionsLoaded: 2,
  Stop: 9, // workflow-drift-guard.mjs and code-simplifier.mjs run as children so they can be killed on timeout
  SessionEnd: 1,
};

const EXPECTED_WINDOWS: Record<string, number> = {
  UserPromptSubmit: 6, // keyword-detector and skill-injector (1 each), media-understanding (3), code-pointers (1)
  SessionStart: 9,
  PreToolUse: 4, // pre-tool-enforcer, git-guardrails and computer-guard (1 each), code-pointers for Agent|Task (1)
  PermissionRequest: 1,
  PostToolUse: 3,
  PostToolUseFailure: 3,
  SubagentStart: 3,
  SubagentStop: 3,
  PreCompact: 1,
  InstructionsLoaded: 3,
  Stop: 13, // workflow-drift-guard.mjs and code-simplifier.mjs run as children so they can be killed on timeout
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

  // Switched off: run.cjs exits before it starts the script, so only its own process is counted.
  if (runner.codePointersPreCheck(targetPath, {}) === 0) return 1;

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

  it('starts no code-pointers child while both of its switches are off', () => {
    const script = join(REPO_ROOT, 'scripts', 'code-pointers.mjs');
    expect(runner.codePointersPreCheck(script, {})).toBe(0);
    expect(runner.codePointersPreCheck(script, { OMC_CODE_POINTERS: '1' })).toBeNull();
    expect(runner.codePointersPreCheck(script, { OMC_CODE_POINTERS_AGENTS: '1' })).toBeNull();
  });

  it('registers no PostCompact hook: it would start node on every compaction with the switch off', () => {
    expect(HOOKS.hooks).not.toHaveProperty('PostCompact');
  });

  it('registers only the state-checkpoint script on PreCompact', () => {
    // Claude Code discards PreCompact systemMessage/continue and feeds stdout to the summarizer,
    // so the memory and wiki scripts (which print that JSON) must stay out of this event.
    const targets = (HOOKS.hooks.PreCompact ?? [])
      .flatMap(entry => entry.hooks)
      .map(hook => hook.args?.at(-1)?.replace(`${PLUGIN_ROOT_VAR}/`, ''));

    expect(targets).toEqual(['scripts/pre-compact.mjs']);
  });
});
