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
// PreToolUse counts memory-bridge-pretool.mjs (OMC_OBSERVATIONS=1, default off) and memory-write-guard.mjs (OMC_MEMORY_GUARD=1,
// default off) on top of its two Worker hooks: +2 on Linux, +3 on Windows. Each reads its own stdin and writes its own decision,
// so neither is merged into pre-tool-enforcer.mjs (a Worker that writes its PreToolUse output on several paths). Both processes
// start for every matching tool call, whatever the switch.
// PostToolUse counts observation-capture.mjs (OMC_OBSERVATIONS=1 or OMC_MEMORY_REMOTE_INGEST=1, default off) on top of its three
// Worker hooks: +2 on Linux, +3 on Windows. It is async and starts for every tool call, whatever the switch.
const EXPECTED_LINUX: Record<string, number> = {
  UserPromptSubmit: 4,
  SessionStart: 6,
  PreToolUse: 6,
  PermissionRequest: 1,
  PostToolUse: 5,
  PostToolUseFailure: 2,
  SubagentStart: 2,
  SubagentStop: 4,
  PreCompact: 3,
  PostCompact: 2,
  InstructionsLoaded: 2,
  Stop: 7,
  SessionEnd: 1,
};

const EXPECTED_WINDOWS: Record<string, number> = {
  UserPromptSubmit: 5,
  SessionStart: 9,
  PreToolUse: 8,
  PermissionRequest: 1,
  PostToolUse: 6,
  PostToolUseFailure: 3,
  SubagentStart: 3,
  SubagentStop: 6,
  PreCompact: 4,
  PostCompact: 3,
  InstructionsLoaded: 3,
  Stop: 9,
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
