/**
 * Council command: a multi-model round over provider CLIs (codex, gemini, claude), off unless OMC_COUNCIL=1.
 *
 *   omc council run "<task>" [--context-file <path>]...   start a round in the background, print its run directory
 *   omc council wait --run-dir <dir> [--timeout <sec>]     block until summary.json exists (exit 2 on timeout)
 *   omc council status --run-dir <dir>                     print running|done and the round status
 *
 * Seats run read-only. Each provider CLI gets the run's environment minus the Claude session markers (see buildProviderEnv). readCouncilSettings is the only
 * place that reads the OMC_COUNCIL_* variables; the worker receives the resolved values in request.json.
 */
import { spawn, spawnSync } from 'child_process';
import { randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { Command } from 'commander';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { getPackageRoot } from '../ask.js';

const COUNCIL_PROVIDERS = ['codex', 'gemini', 'claude'];
const SUMMARY_FILE = 'summary.json';
const REQUEST_FILE = 'request.json';
const WORKER_PID_FILE = 'worker.pid';
// A round needs two seats: quorum is two valid seats (QUORUM_MIN in runner.mjs).
const MIN_SEATS = 2;
const ARTIFACT_PATH_PATTERN = /(^|\s)(~\/|\.{1,2}\/|\/)\S+/;

export interface CouncilStartOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  task: string;
  contextFiles: string[];
  argv: string[];
}

export interface CouncilStartResult {
  exitCode: number;
  message: string;
  runId?: string;
  runDir?: string;
}

function fail(exitCode: number, message: string): CouncilStartResult {
  return { exitCode, message };
}

// Limits must be at least 1: a limit of 0 would never start a seat.
function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

function nonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

interface CouncilSettings {
  enabled: boolean;
  rosterSpec: string | undefined;
  requireContext: boolean;
  limits: { max: number; providerDefault: number; providerMax: Record<string, number> };
  chairFallbackMax: number;
  grounding: { quoteVerify: boolean; requireGroundedApprove: boolean; diffBase: string };
}

// The only function that reads the OMC_COUNCIL_* variables.
function readCouncilSettings(env: NodeJS.ProcessEnv): CouncilSettings {
  const providerDefault = positiveInt(env.OMC_COUNCIL_PROVIDER_MAX_PARALLEL, 1);
  return {
    enabled: env.OMC_COUNCIL === '1',
    rosterSpec: env.OMC_COUNCIL_ROSTER,
    requireContext: env.OMC_COUNCIL_REQUIRE_CONTEXT === '1',
    limits: {
      max: positiveInt(env.OMC_COUNCIL_MAX_PARALLEL, 2),
      providerDefault,
      providerMax: {
        codex: positiveInt(env.OMC_COUNCIL_MAX_PARALLEL_CODEX, providerDefault),
        gemini: positiveInt(env.OMC_COUNCIL_MAX_PARALLEL_GEMINI, providerDefault),
        claude: positiveInt(env.OMC_COUNCIL_MAX_PARALLEL_CLAUDE, providerDefault),
      },
    },
    chairFallbackMax: nonNegativeInt(env.OMC_COUNCIL_CHAIR_FALLBACK_MAX, 1),
    grounding: {
      quoteVerify: env.OMC_COUNCIL_QUOTE_VERIFY !== '0',
      requireGroundedApprove: env.OMC_COUNCIL_REQUIRE_GROUNDED_APPROVE === '1',
      diffBase: env.OMC_COUNCIL_DIFF_BASE?.trim() || 'HEAD',
    },
  };
}

// Roster from the configured spec, or the providers whose CLI answers --version when it is unset. A CLI that does not
// answer --version within 5 s counts as absent.
function resolveRoster(spec: string | undefined, env: NodeJS.ProcessEnv): string[] | string {
  const names = spec === undefined || spec.trim() === ''
    ? COUNCIL_PROVIDERS.filter((provider) => spawnSync(provider, ['--version'], {
      env,
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5000,
      killSignal: 'SIGKILL',
      shell: process.platform === 'win32',
    }).status === 0)
    : spec.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  const unknown = names.filter((name) => !COUNCIL_PROVIDERS.includes(name));
  if (unknown.length > 0) return `unknown council provider: ${unknown.join(', ')}. Expected: ${COUNCIL_PROVIDERS.join(', ')}.`;
  if (names.length === 0) return 'no council provider found. Set OMC_COUNCIL_ROSTER or install codex, gemini or claude.';
  return names;
}

// Starts a round: validates, writes request.json and launches the worker detached. Returns before any seat runs.
export function startCouncilRun(options: CouncilStartOptions): CouncilStartResult {
  const { cwd, env, task, contextFiles, argv } = options;
  const settings = readCouncilSettings(env);
  if (!settings.enabled) {
    return fail(1, '[council] omc council is off. Set OMC_COUNCIL=1 to run a council round.');
  }

  const roster = resolveRoster(settings.rosterSpec, env);
  if (typeof roster === 'string') return fail(2, `[council] ${roster}`);
  if (roster.length < MIN_SEATS) {
    return fail(2, `[council] a round needs at least ${MIN_SEATS} seats; the roster has ${roster.length}. Set OMC_COUNCIL_ROSTER to two or more providers.`);
  }
  if (roster.some((provider) => provider !== 'claude') && isExternalLLMDisabled()) {
    return fail(
      1,
      '[council] External LLM providers are blocked by security policy (disableExternalLLM). ' +
      'Only "claude" is allowed in the current security configuration.',
    );
  }

  const absoluteFiles = contextFiles.map((file) => resolve(cwd, file));
  const missing = absoluteFiles.find((file) => !existsSync(file));
  if (missing) return fail(2, `[council] context file not found: ${missing}`);

  let message = '';
  if (ARTIFACT_PATH_PATTERN.test(task) && absoluteFiles.length === 0) {
    if (settings.requireContext) {
      return fail(2, '[council] the task names an artifact path without --context-file. Pass --context-file with the artifact.');
    }
    message = '[council] warning: the task names an artifact path without --context-file; seats may not see that file.';
  }

  // Checked before the run directory exists, so a missing worker leaves no orphan run behind.
  const worker = join(getPackageRoot(), 'scripts', 'lib', 'council', 'worker.mjs');
  if (!existsSync(worker)) return fail(1, `[council] worker not found: ${worker}`);

  const runId = `council-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
  const runDir = join(getOmcRoot(cwd), 'state', 'council', runId);
  mkdirSync(runDir, { recursive: true });
  const request = {
    runId,
    command: argv.slice(0, 2).join(' '),
    task,
    roster,
    contextFiles: absoluteFiles,
    cwd,
    limits: settings.limits,
    chairFallbackMax: settings.chairFallbackMax,
    grounding: settings.grounding,
  };
  writeFileSync(join(runDir, 'request.json'), `${JSON.stringify(request, null, 2)}\n`);

  const child = spawn(process.execPath, [worker, runDir], {
    cwd,
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  // The worker did not start: record it now, so wait and status do not wait for a round that never runs.
  child.on('error', (error) => {
    writeFileSync(join(runDir, SUMMARY_FILE), `${JSON.stringify({ status: 'error', error: error.message }, null, 2)}\n`);
  });
  if (child.pid !== undefined) writeFileSync(join(runDir, WORKER_PID_FILE), `${child.pid}\n`);
  child.unref();

  return { exitCode: 0, message: message || `[council] started ${runId}`, runId, runDir };
}

export interface CouncilWaitResult {
  exitCode: number;
  message: string;
}

// Polls for summary.json. Exit 0 when it exists, 2 when the timeout passes first (the round may still be running).
export async function waitCouncilRun(options: { runDir: string; timeoutSec?: number; pollMs?: number }): Promise<CouncilWaitResult> {
  const { runDir, timeoutSec = 570, pollMs = 2000 } = options;
  const deadline = Date.now() + timeoutSec * 1000;
  for (;;) {
    const state = councilRunStatus(runDir);
    if (state.state === 'done') return { exitCode: 0, message: join(runDir, SUMMARY_FILE) };
    if (state.state === 'error') return { exitCode: 1, message: `[council] ${state.message}` };
    if (Date.now() >= deadline) {
      return { exitCode: 2, message: `[council] timed out after ${timeoutSec}s; the round may still be running` };
    }
    await new Promise((done) => setTimeout(done, pollMs));
  }
}

export type CouncilRunState =
  | { state: 'running' }
  | { state: 'done'; status: string }
  | { state: 'error'; message: string };

function workerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// Done when summary.json exists. An error when request.json is missing, or when the worker started for the round has
// exited without writing summary.json. Otherwise the round is running.
export function councilRunStatus(runDir: string): CouncilRunState {
  const summaryPath = join(runDir, SUMMARY_FILE);
  const doneState = (): CouncilRunState | null => {
    if (!existsSync(summaryPath)) return null;
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8')) as { status?: string };
    return { state: 'done', status: summary.status ?? 'unknown' };
  };
  if (!existsSync(join(runDir, REQUEST_FILE))) {
    return { state: 'error', message: `no council run in ${runDir}: ${REQUEST_FILE} not found` };
  }
  const finished = doneState();
  if (finished) return finished;
  const pidPath = join(runDir, WORKER_PID_FILE);
  if (existsSync(pidPath)) {
    const pid = Number(readFileSync(pidPath, 'utf8'));
    if (!workerAlive(pid)) {
      // The worker writes summary.json before it exits: look once more before reporting it dead.
      return doneState() ?? { state: 'error', message: `worker ${pid} exited without writing ${SUMMARY_FILE}` };
    }
  }
  return { state: 'running' };
}

function printResult(result: CouncilStartResult | CouncilWaitResult): void {
  if (result.exitCode === 0) console.log(result.message);
  else console.error(result.message);
  process.exitCode = result.exitCode;
}

export function councilCommand(): Command {
  const council = new Command('council')
    .description('Run a multi-model council round over provider CLIs (off unless OMC_COUNCIL=1)');

  council
    .command('run <task>')
    .description('Start a council round in the background and print its run directory')
    .option('--context-file <path>', 'file every seat receives as untrusted data (repeatable)', (value: string, previous: string[]) => [...previous, value], [] as string[])
    .action((task: string, options: { contextFile: string[] }) => {
      const result = startCouncilRun({
        cwd: process.cwd(),
        env: process.env,
        task,
        contextFiles: options.contextFile,
        argv: ['council', 'run'],
      });
      if (result.runDir) console.log(result.runDir);
      printResult(result);
    });

  council
    .command('wait')
    .description('Wait until a council round writes summary.json')
    .requiredOption('--run-dir <dir>', 'run directory printed by omc council run')
    .option('--timeout <sec>', 'seconds to wait before exit code 2', '570')
    .action(async (options: { runDir: string; timeout: string }) => {
      const result = await waitCouncilRun({ runDir: options.runDir, timeoutSec: positiveInt(options.timeout, 570) });
      printResult(result);
    });

  council
    .command('status')
    .description('Print whether a council round is running or done')
    .requiredOption('--run-dir <dir>', 'run directory printed by omc council run')
    .action((options: { runDir: string }) => {
      const state = councilRunStatus(options.runDir);
      if (state.state === 'error') {
        printResult({ exitCode: 1, message: `[council] ${state.message}` });
        return;
      }
      console.log(JSON.stringify(state));
    });

  return council;
}
