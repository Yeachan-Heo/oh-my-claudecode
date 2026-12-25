/**
 * `omc ralph loop "<task>"` — iterate ralph with a fresh context per session.
 *
 * Each iteration runs two headless sessions: a worker (the ralph skill under
 * the AFK permission profile), then a read-only reviewer. The loop state lives
 * in files under `.omc/ralph-loop/<loop-id>/`. The layout follows goose's
 * ralph-loop tutorial (goose/documentation/docs/tutorials/ralph-loop.md,
 * Apache-2.0). The SHIP gate is an addition: a SHIP ends the loop only when
 * `omc ralph verify` passes for the iteration's session, with every PRD gate command exiting 0.
 *
 * Exit codes: 0 a SHIP the gate verified, 1 iteration limit or a failed
 * session, 2 the worker wrote RALPH-BLOCKED.md.
 */

import { randomUUID } from 'crypto';
import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'child_process';
import { createInterface } from 'readline/promises';
import { copyFileSync, existsSync, linkSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import type { Command } from 'commander';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getOmcRoot, getSessionStateDir } from '../../lib/worktree-paths.js';
import { FEEDBACK_BASELINE_FILENAME } from '../../hooks/ralph/feedback-baseline.js';
import { PRD_FILENAME, type PRD } from '../../hooks/ralph/prd.js';
import { quoteForCmd } from '../tmux-utils.js';

export const RALPH_LOOP_DEFAULT_MAX_ITERATIONS = 10;
/** Hard ceiling on iterations, whatever --max-iterations asks for. */
export const RALPH_LOOP_MAX_ITERATIONS = 20;
export const RALPH_BLOCKED_FILENAME = 'RALPH-BLOCKED.md';
/** Reviewer notes handed to the next worker are capped at this many bytes. */
const FEEDBACK_NOTE_MAX_BYTES = 2048;
/** Headroom for the stdout of one session; a worker transcript can be long. */
const SESSION_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
/**
 * `--allowedTools` only approves tools without a prompt; it does not limit
 * which tools exist. The reviewer is limited by `--tools` and `--disallowedTools`.
 */
const REVIEWER_TOOLS = 'Read,Glob,Grep,Bash';
const REVIEWER_DISALLOWED_TOOLS = 'Write,Edit,NotebookEdit,mcp__*';
const REVIEWER_ALLOWED_TOOLS = 'Bash(git diff:*),Bash(git status:*),Bash(git log:*)';
/** The verdict line, with the markdown a reviewer may wrap it in (backticks, bold) tolerated. */
const VERDICT_LINE = /^\s*[`*]*VERDICT:\s*(SHIP|REVISE)[`*]*\.?\s*$/;
/** Optional wall-clock bound for one session, in seconds. Unset means no bound, as before. */
const SESSION_TIMEOUT_ENV = 'OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS';

type Verdict = 'SHIP' | 'REVISE';

/** What the SHIP gate needs, read once before the first session. */
export interface LoopGate {
  /** The PRD's feedbackCommands through the gate's boundary check; the SHIP gate runs exactly these. */
  commands: string[];
  /** The PRD as it stood before the loop: the reviewer's acceptance criteria. Null when there is none. */
  prd: PRD | null;
  /** Why the loop must not start. */
  error?: string;
}

export interface ReviewJudgment {
  verdict: Verdict;
  /** The reviewer's output without the verdict line, or the reason a verdict was missing. */
  notes: string;
}

/**
 * The ralph-specific pieces the loop drives. Passed in by the command
 * registration in ralph.ts so this module does not import it back.
 */
export interface RalphLoopDeps {
  /** Argv (command excluded) for one headless worker session: ralph's AFK profile. */
  workerArgv: (task: string, sessionId: string) => string[];
  /** Materializes the ralph skill into the project before the first session. */
  prepareSkill: (directory: string) => { status: string; path: string } | null;
  /** The SHIP gate's inputs, read once before the first session: a worker can rewrite the PRD later. */
  gateCommands: (directory: string) => LoopGate;
  /** `omc ralph verify` for one session, run with the gate commands. Its console output is captured as the gate report. */
  verify: (sessionId: string, directory: string, commands: string[]) => number;
  /** Env var that pins a session's own `omc ralph verify` to no commands (ralph's AFK feedback env). */
  feedbackEnv: string;
}

interface LoopOptions {
  maxIterations: string;
  workerModel?: string;
  reviewerModel?: string;
  claude: string;
  yes?: boolean;
}

interface LoopState {
  loopId: string;
  maxIterations: number;
  workerModel: string | null;
  reviewerModel: string | null;
  iterations: string[];
}

interface SessionRun {
  stdout: string;
  failure?: string;
}

export function ralphLoopCommand(cmd: Command, deps: RalphLoopDeps): Command {
  return cmd
    .command('loop')
    .description('Iterate ralph in fresh headless sessions: a worker, then a read-only reviewer; SHIP ends the loop only after omc ralph verify passes')
    .argument('<task>', 'task description handed to every worker session')
    .option('--max-iterations <n>', `iteration limit, from 1 to ${RALPH_LOOP_MAX_ITERATIONS}`, String(RALPH_LOOP_DEFAULT_MAX_ITERATIONS))
    .option('--worker-model <model>', 'model for worker sessions (env OMC_RALPH_WORKER_MODEL)')
    .option('--reviewer-model <model>', 'model for reviewer sessions')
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
  const reviewerModel = nonEmpty(options.reviewerModel);
  const sessionTimeoutMs = parseSessionTimeoutMs(process.env[SESSION_TIMEOUT_ENV]);
  if (sessionTimeoutMs === null) {
    console.error(`omc ralph loop: ${SESSION_TIMEOUT_ENV} must be a whole number of seconds, at least 1`);
    return 1;
  }
  let gateSetup: LoopGate;
  try {
    gateSetup = deps.gateCommands(directory);
  } catch (error) {
    console.error(`omc ralph loop refused: could not read the PRD gate commands (${error instanceof Error ? error.message : String(error)})`);
    return 1;
  }
  if (gateSetup.error) {
    console.error(`omc ralph loop refused: ${gateSetup.error}`);
    return 1;
  }
  // The SHIP gate runs only the commands the PRD declared before the loop. With none, the gate would pass without running anything,
  // so the loop does not start: no session is paid for.
  if (gateSetup.commands.length === 0) {
    console.error('omc ralph loop refused: the PRD declares no feedbackCommands before the loop starts; declare them in the PRD first (package scripts are not used as the gate)');
    return 1;
  }
  if (!(await confirmSessions(2 * maxIterations, options.yes === true))) return 1;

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
  const state: LoopState = { loopId, maxIterations, workerModel: workerModel ?? null, reviewerModel: reviewerModel ?? null, iterations: [] };
  let feedback = '';
  let previousSession: string | null = null;

  for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
    const sessionId = randomUUID();
    state.iterations.push(sessionId);
    atomicWriteJsonSync(join(loopDir, 'state.json'), state);
    writeFileSync(join(loopDir, 'iteration.txt'), `${iteration}\n`, 'utf8');
    // A new session starts with an empty session directory; the PRD and the verify baseline come from the previous one.
    if (previousSession !== null) carryLoopState(directory, previousSession, sessionId);

    const worker = runSession(
      options.claude,
      [...deps.workerArgv(workerPrompt(task, feedback, blockedPath), sessionId), ...modelArgs(workerModel)],
      directory,
      // The worker's own `omc ralph verify` runs no PRD-declared commands: the
      // session can edit the PRD with its file tools, so the loop runs the gate
      // itself after a SHIP.
      { ...process.env, OMC_SESSION_ID: sessionId, [deps.feedbackEnv]: '[]' },
      sessionTimeoutMs,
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

    const reviewerId = randomUUID();
    const review = runSession(
      options.claude,
      [...reviewerArgv(reviewPrompt(task, gateSetup.prd), reviewerId), ...modelArgs(reviewerModel)],
      directory,
      { ...process.env, OMC_SESSION_ID: reviewerId },
      sessionTimeoutMs,
    );
    if (review.failure !== undefined) {
      console.error(`omc ralph loop: the reviewer session failed in iteration ${iteration}: ${review.failure}`);
      return 1;
    }
    writeFileSync(join(loopDir, 'review-result.txt'), review.stdout, 'utf8');

    const judged = parseReviewVerdict(review.stdout);
    let verdict = judged.verdict;
    let notes = judged.notes;
    if (verdict === 'SHIP') {
      const gate = captureConsole(() => deps.verify(sessionId, directory, gateSetup.commands));
      if (gate.value === 0) {
        console.log(`omc ralph loop: SHIP verified by omc ralph verify in iteration ${iteration}`);
        return 0;
      }
      verdict = 'REVISE';
      notes = `SHIP refused: omc ralph verify exited ${gate.value}.\n${gate.output}`.trim();
    }
    feedback = notes;
    writeFileSync(join(loopDir, 'review-feedback.txt'), `${notes}\n`, 'utf8');
    console.log(`omc ralph loop: iteration ${iteration} ended with ${verdict}`);
    previousSession = sessionId;
  }
  console.error(`omc ralph loop: no verified SHIP within ${maxIterations} iteration(s)`);
  return 1;
}

/**
 * Copy the PRD and the verify baseline from one session directory to another.
 * A file the target already has is kept, never overwritten. Each copy is staged
 * and then linked into place, so a reader never sees a partly written file.
 */
export function carryLoopState(directory: string, fromSessionId: string, toSessionId: string): void {
  const from = getSessionStateDir(fromSessionId, directory);
  const to = getSessionStateDir(toSessionId, directory);
  for (const name of [PRD_FILENAME, FEEDBACK_BASELINE_FILENAME]) {
    copyWithoutOverwrite(join(from, name), join(to, name));
  }
}

function copyWithoutOverwrite(source: string, target: string): void {
  if (!existsSync(source)) return;
  mkdirSync(dirname(target), { recursive: true });
  const staging = `${target}.${randomUUID()}.tmp`;
  copyFileSync(source, staging);
  try {
    // linkSync fails with EEXIST when the target exists, unlike renameSync, which would replace it.
    linkSync(staging, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    rmSync(staging, { force: true });
  }
}

/**
 * Reads the last VERDICT line of a reviewer's output; the other lines are the
 * notes. Output without a VERDICT line is REVISE, so a silent reviewer never
 * ends the loop.
 */
export function parseReviewVerdict(output: string): ReviewJudgment {
  const lines = output.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = VERDICT_LINE.exec(lines[index] ?? '');
    if (match) {
      return { verdict: match[1] as Verdict, notes: lines.filter((_, i) => i !== index).join('\n').trim() };
    }
  }
  return { verdict: 'REVISE', notes: `The reviewer printed no VERDICT line.\n${output.trim()}`.trim() };
}

/** Runs `run` and returns what it printed to console.log or console.error, for the gate report. */
function captureConsole<T>(run: () => T): { value: T; output: string } {
  const lines: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const collect = (...args: unknown[]): void => {
    lines.push(args.map(String).join(' '));
  };
  console.log = collect;
  console.error = collect;
  try {
    return { value: run(), output: lines.join('\n') };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

/**
 * Names the session count before anything starts. Without a TTY only --yes
 * lets the loop run; on a TTY the operator answers a prompt.
 */
async function confirmSessions(sessions: number, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!(process.stdin.isTTY && process.stdout.isTTY)) {
    console.error(`omc ralph loop refused: up to ${sessions} claude sessions would start (a worker and a reviewer per iteration); there is no TTY to confirm, so pass --yes`);
    return false;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question(`omc ralph loop: up to ${sessions} claude sessions will start. Continue? [y/N] `);
    if (/^y(es)?$/i.test(answer.trim())) return true;
    console.error('omc ralph loop: not started');
    return false;
  } finally {
    prompt.close();
  }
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

function workerPrompt(task: string, feedback: string, blockedPath: string): string {
  const parts = [task.trim(), `If you cannot finish without a human decision, write the reason to ${blockedPath} and stop.`];
  if (feedback !== '') parts.push(`Notes from the reviewer of the previous iteration; address them:\n${capBytes(feedback, FEEDBACK_NOTE_MAX_BYTES)}`);
  return parts.join('\n\n');
}

function capBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  // Cutting inside a multi-byte character leaves U+FFFD at the end; drop it.
  return bytes.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/u, '');
}

function reviewPrompt(task: string, prd: PRD | null): string {
  const criteria = prd
    ? prd.userStories.flatMap((story) => [`- ${story.id} ${story.title}`, ...story.acceptanceCriteria.map((criterion) => `  - ${criterion}`)])
    : ['- no PRD was found for this iteration; judge the work against the task'];
  return [
    'You review one iteration of a ralph loop. You have read-only access: do not edit, create or delete files, and do not run commands that change state.',
    'Check the work against the task and the acceptance criteria. Use git status, git diff and git log, and read files as needed.',
    'Print concrete notes first, one problem per line. End with exactly one line: `VERDICT: SHIP` when every criterion holds, otherwise `VERDICT: REVISE`.',
    '',
    `Task: ${task.trim()}`,
    '',
    'Acceptance criteria:',
    ...criteria,
  ].join('\n');
}

function reviewerArgv(prompt: string, sessionId: string): string[] {
  return [
    '-p', prompt,
    '--session-id', sessionId,
    '--tools', REVIEWER_TOOLS,
    '--disallowedTools', REVIEWER_DISALLOWED_TOOLS,
    '--allowedTools', REVIEWER_ALLOWED_TOOLS,
    '--setting-sources', 'project,local',
  ];
}

/** Unset or empty means no bound; otherwise a whole number of seconds from 1 up. Null for anything else. */
function parseSessionTimeoutMs(raw: string | undefined): number | undefined | null {
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '') return undefined;
  if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1) return null;
  return Number(trimmed) * 1000;
}

/**
 * The argv and stdin for `claude` on Windows. The npm-installed claude is a .cmd shim, which CreateProcess cannot start, so it runs
 * through cmd.exe with the prompt on stdin, the way defaultSpawnFn runs it for the factory chain.
 */
export function claudeCmdInvocation(args: string[]): { file: string; args: string[]; input: string | undefined } {
  const pIdx = args.indexOf('-p');
  const prompt = pIdx === -1 ? undefined : args[pIdx + 1];
  const rest = prompt === undefined ? args : [...args.slice(0, pIdx + 1), ...args.slice(pIdx + 2)];
  return { file: 'cmd.exe', args: ['/d', '/s', '/c', `"claude ${rest.map(quoteForCmd).join(' ')}"`], input: prompt };
}

function spawnClaudeOnWindows(args: string[], options: SpawnSyncOptionsWithStringEncoding): SpawnSyncReturns<string> {
  const invocation = claudeCmdInvocation(args);
  return spawnSync(invocation.file, invocation.args, {
    ...options,
    stdio: ['pipe', 'pipe', 'inherit'],
    input: invocation.input,
    windowsVerbatimArguments: true,
  });
}

function runSession(bin: string, args: string[], directory: string, env: NodeJS.ProcessEnv, timeoutMs: number | undefined): SessionRun {
  const options: SpawnSyncOptionsWithStringEncoding = {
    cwd: directory,
    env,
    encoding: 'utf8',
    maxBuffer: SESSION_MAX_BUFFER_BYTES,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  };
  const result = process.platform === 'win32' && bin === 'claude'
    ? spawnClaudeOnWindows(args, options)
    : spawnSync(bin, args, { ...options, stdio: ['ignore', 'pipe', 'inherit'] });
  const stdout = result.stdout ?? '';
  if (result.error && (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
    return { stdout, failure: `${bin} timed out after ${Math.round((timeoutMs ?? 0) / 1000)}s (${SESSION_TIMEOUT_ENV})` };
  }
  if (result.error) return { stdout, failure: `could not start ${bin}: ${result.error.message}` };
  if (result.status !== 0) return { stdout, failure: `${bin} exited with ${result.status ?? `signal ${result.signal}`}` };
  return { stdout };
}
