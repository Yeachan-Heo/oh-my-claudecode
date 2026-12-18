/**
 * `omc ralph loop "<task>"` — iterate ralph with a fresh context per session.
 *
 * Each iteration runs a worker session (the ralph skill under the AFK
 * permission profile). The loop state lives in files under
 * `.omc/ralph-loop/<loop-id>/`. The layout follows goose's ralph-loop tutorial
 * (goose/documentation/docs/tutorials/ralph-loop.md, Apache-2.0).
 *
 * Exit codes: 0 a SHIP the gate verified, 1 iteration limit or a failed
 * session, 2 the worker wrote RALPH-BLOCKED.md.
 */

import { randomUUID } from 'crypto';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { Command } from 'commander';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

export const RALPH_LOOP_DEFAULT_MAX_ITERATIONS = 10;
/** Hard ceiling on iterations, whatever --max-iterations asks for. */
export const RALPH_LOOP_MAX_ITERATIONS = 20;
export const RALPH_BLOCKED_FILENAME = 'RALPH-BLOCKED.md';
/** Headroom for the stdout of one session; a worker transcript can be long. */
const SESSION_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * The ralph-specific pieces the loop drives. Passed in by the command
 * registration in ralph.ts so this module does not import it back.
 */
export interface RalphLoopDeps {
  /** Argv (command excluded) for one headless worker session: ralph's AFK profile. */
  workerArgv: (task: string, sessionId: string) => string[];
  /** Materializes the ralph skill into the project before the first session. */
  prepareSkill: (directory: string) => { status: string; path: string } | null;
  /** `omc ralph verify` for one session. Its console output is captured as the gate report. */
  verify: (sessionId: string, directory: string) => number;
  /** Env var that pins a session's own `omc ralph verify` to no commands (ralph's AFK feedback env). */
  feedbackEnv: string;
}

interface LoopOptions {
  maxIterations: string;
  workerModel?: string;
  claude: string;
  yes?: boolean;
}

interface LoopState {
  loopId: string;
  maxIterations: number;
  workerModel: string | null;
  iterations: string[];
}

interface SessionRun {
  stdout: string;
  failure?: string;
}

export function ralphLoopCommand(cmd: Command, deps: RalphLoopDeps): Command {
  return cmd
    .command('loop')
    .description('Iterate ralph in fresh headless sessions, one worker per iteration')
    .argument('<task>', 'task description handed to every worker session')
    .option('--max-iterations <n>', `iteration limit, from 1 to ${RALPH_LOOP_MAX_ITERATIONS}`, String(RALPH_LOOP_DEFAULT_MAX_ITERATIONS))
    .option('--worker-model <model>', 'model for worker sessions (env OMC_RALPH_WORKER_MODEL)')
    .option('--claude <bin>', 'Claude Code CLI binary to spawn for each session', 'claude')
    .option('--yes', 'confirm the session count when there is no TTY')
    .action(async (task: string, options: LoopOptions) => {
      process.exitCode = await runRalphLoop(task, options, deps, process.cwd());
    });
}

async function runRalphLoop(task: string, options: LoopOptions, deps: RalphLoopDeps, directory: string): Promise<number> {
  const maxIterations = parseMaxIterations(options.maxIterations);
  if (maxIterations === null) {
    console.error(`omc ralph loop: --max-iterations must be an integer from 1 to ${RALPH_LOOP_MAX_ITERATIONS}`);
    return 1;
  }
  if (task.trim() === '') {
    console.error('omc ralph loop: the task is empty');
    return 1;
  }
  const workerModel = nonEmpty(options.workerModel) ?? nonEmpty(process.env.OMC_RALPH_WORKER_MODEL);

  let materialized: ReturnType<RalphLoopDeps['prepareSkill']>;
  try {
    materialized = deps.prepareSkill(directory);
  } catch (error) {
    console.error(`omc ralph loop refused: could not materialize the ralph skill (${error instanceof Error ? error.message : String(error)})`);
    return 1;
  }
  if (materialized?.status === 'created') console.log(`ralph skill materialized: ${materialized.path} (consider gitignoring .claude/)`);

  const loopId = randomUUID();
  const loopDir = join(getOmcRoot(directory), 'ralph-loop', loopId);
  mkdirSync(loopDir, { recursive: true });
  writeFileSync(join(loopDir, 'task.md'), `${task.trim()}\n`, 'utf8');
  const blockedPath = join(loopDir, RALPH_BLOCKED_FILENAME);
  const state: LoopState = { loopId, maxIterations, workerModel: workerModel ?? null, iterations: [] };

  for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
    const sessionId = randomUUID();
    state.iterations.push(sessionId);
    atomicWriteJsonSync(join(loopDir, 'state.json'), state);
    writeFileSync(join(loopDir, 'iteration.txt'), `${iteration}\n`, 'utf8');

    const worker = runSession(
      options.claude,
      [...deps.workerArgv(workerPrompt(task, blockedPath), sessionId), ...modelArgs(workerModel)],
      directory,
      // The worker's own `omc ralph verify` runs no PRD-declared commands: the
      // session can edit the PRD with its file tools, so the gate is run by the
      // loop after SHIP, not by the worker.
      { ...process.env, OMC_SESSION_ID: sessionId, [deps.feedbackEnv]: '[]' },
    );
    writeFileSync(join(loopDir, 'work-summary.txt'), worker.stdout, 'utf8');
    if (existsSync(blockedPath)) {
      console.log(`omc ralph loop: the worker reported ${RALPH_BLOCKED_FILENAME} in iteration ${iteration}: ${blockedPath}`);
      return 2;
    }
    if (worker.failure !== undefined) {
      console.error(`omc ralph loop: the worker session failed in iteration ${iteration}: ${worker.failure}`);
      return 1;
    }
  }
  console.error(`omc ralph loop: no verified SHIP within ${maxIterations} iteration(s)`);
  return 1;
}

function parseMaxIterations(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return value >= 1 && value <= RALPH_LOOP_MAX_ITERATIONS ? value : null;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function modelArgs(model: string | undefined): string[] {
  return model ? ['--model', model] : [];
}

function workerPrompt(task: string, blockedPath: string): string {
  return [task.trim(), `If you cannot finish without a human decision, write the reason to ${blockedPath} and stop.`].join('\n\n');
}

function runSession(bin: string, args: string[], directory: string, env: NodeJS.ProcessEnv): SessionRun {
  const result = spawnSync(bin, args, {
    cwd: directory,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: SESSION_MAX_BUFFER_BYTES,
  });
  const stdout = result.stdout ?? '';
  if (result.error) return { stdout, failure: `could not start ${bin}: ${result.error.message}` };
  if (result.status !== 0) return { stdout, failure: `${bin} exited with ${result.status ?? `signal ${result.signal}`}` };
  return { stdout };
}
