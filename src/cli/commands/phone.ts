/**
 * `omc phone`: the phone from the command line. The session driver comes from the caller, so this command never picks
 * one. setup, start and call need OMC_PHONE=1 and refuse without it, before anything is read or changed. stop, status
 * and remove work without the switch, so a phone that is switched off can still be stopped, inspected and removed.
 * Exit codes: 0 done, 3 the session cannot answer, 1 any other refusal.
 */
import { Command } from 'commander';
import { placeCall } from '../../phone/call.js';
import { phoneEnabled, readPhoneConfig } from '../../phone/config.js';
import { phonePaths } from '../../phone/paths.js';
import {
  callActive,
  callDriverContext,
  childBaseEnvironment,
  installedVersionDir,
  startVoice,
  stopVoice,
  venvPythonOf,
  voiceRunning,
} from '../../phone/process.js';
import { removePhone } from '../../phone/remove.js';
import { runSetup, terminalSetupIo, type SetupIo } from '../../phone/setup.js';
import type { Readiness, SessionDriver } from '../../phone/session-driver.js';

const EXIT_DONE = 0;
const EXIT_OTHER = 1;
const EXIT_SESSION = 3;
/** The refusals that mean the session cannot answer. Every other refusal exits 1. */
const SESSION_REASONS: readonly string[] = ['untrusted', 'limit', 'blocked', 'busy', 'start_failed', 'claude_too_old'];
/** The waits of a call: a live session has 120 s to come back to the phone, a new one 60 s to start. */
const SESSION_WAITS = { liveMs: 120_000, startMs: 60_000 } as const;
const SWITCH_OFF = 'The phone is off. Set OMC_PHONE=1 to use it.';
const NOT_INSTALLED = 'The phone is not installed. Run omc phone setup.';

/** Prints the silence statistics of the saved turns. The script prints numbers only, never the text of a turn. */
const LATENCY_SCRIPT = [
  'import json, os, sys, metrics',
  'path = sys.argv[1]',
  'turns = metrics.load_turns(path) if os.path.exists(path) else []',
  'print(json.dumps(metrics.summarize(turns)))',
].join('\n');

interface Latency {
  turns: number;
  silence_median_ms: number | null;
  silence_p90_ms: number | null;
  silence_max_ms: number | null;
}

export interface PhoneCommandOptions {
  /** The session driver: the only part of the phone that knows how a Claude Code session is run. */
  driver: SessionDriver;
  /** Terminal by default; tests pass fakes for prompts, commands and the output of Python. */
  io?: SetupIo;
}

export function phoneCommand(options: PhoneCommandOptions): Command {
  const { driver } = options;
  const io = options.io ?? terminalSetupIo();
  const cmd = new Command('phone');
  cmd.description('Phone calls to a Claude Code session (off unless OMC_PHONE=1)');

  cmd
    .command('setup')
    .description('Install the phone: asks for the accounts and settings, then creates the Twilio trunk')
    .action(async () => {
      process.exitCode = await switched(() => runSetup(io, driver));
    });

  cmd
    .command('start')
    .description('Start the voice process and check that the session answers')
    .action(async () => {
      process.exitCode = await switched(() => startCommand(driver));
    });

  cmd
    .command('stop')
    .description('Stop the voice process; a call in progress ends first')
    .action(async () => {
      process.exitCode = await attempt(stopCommand);
    });

  cmd
    .command('status')
    .description('Show the state of the phone; --latency adds the silence before the answers')
    .option('--latency', 'show the silence statistics of the saved turns')
    .action(async (options: { latency?: boolean }) => {
      process.exitCode = await attempt(() => statusCommand(driver, io, options.latency === true));
    });

  cmd
    .command('call')
    .description('Call the owner number; refused with a reason when the session cannot answer')
    .action(async () => {
      process.exitCode = await switched(() => callCommand(driver));
    });

  cmd
    .command('remove')
    .description('End the call and the session, delete the trunks and every file of the phone')
    .action(async () => {
      process.exitCode = await attempt(() => removePhone({ io, driver }));
    });

  return cmd;
}

/** Runs a command that changes or starts something. Without the switch it says so and changes nothing. */
async function switched(task: () => Promise<number>): Promise<number> {
  if (!phoneEnabled()) {
    console.error(SWITCH_OFF);
    return EXIT_OTHER;
  }
  return attempt(task);
}

/** Runs a command and turns an unexpected error into a message and exit 1. */
async function attempt(task: () => Promise<number>): Promise<number> {
  try {
    return await task();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'The command failed.');
    return EXIT_OTHER;
  }
}

async function startCommand(driver: SessionDriver): Promise<number> {
  let started: { pid: number; alreadyRunning: boolean };
  try {
    started = await startVoice();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'The voice process did not start.');
    return EXIT_OTHER;
  }
  console.log(
    started.alreadyRunning
      ? `The voice process runs already (pid ${started.pid}).`
      : `The voice process started (pid ${started.pid}).`,
  );
  const readiness = await driver.ensureWaiting(callDriverContext(readPhoneConfig()), SESSION_WAITS);
  return readinessExit(readiness);
}

async function stopCommand(): Promise<number> {
  if (callActive()) console.log('A call is in progress. Waiting for it to end.');
  await stopVoice();
  console.log('The voice process is stopped.');
  return EXIT_DONE;
}

async function callCommand(driver: SessionDriver): Promise<number> {
  const result = await placeCall(driver, { source: 'cli' });
  if (result.ok) {
    console.log('The call is placed.');
    return EXIT_DONE;
  }
  console.error(result.hint);
  return exitFor(result.reason);
}

async function statusCommand(driver: SessionDriver, io: SetupIo, latency: boolean): Promise<number> {
  const dir = installedDirOrNull();
  console.log(`Switch OMC_PHONE: ${phoneEnabled() ? 'on' : 'off'}`);
  console.log(`Installed: ${dir === null ? 'no' : 'yes'}`);
  console.log(`Voice process: ${voiceRunning() ? 'running' : 'stopped'}`);
  console.log(`Call: ${callActive() ? 'in progress' : 'none'}`);
  console.log(`Session: ${await sessionState(driver)}`);
  if (!latency) return EXIT_DONE;
  if (dir === null) {
    console.error(NOT_INSTALLED);
    return EXIT_OTHER;
  }
  return latencyReport(io, dir);
}

/** The state of the session as the driver reports it; a driver or settings error reads as unknown. */
async function sessionState(driver: SessionDriver): Promise<string> {
  try {
    return await driver.status(callDriverContext(readPhoneConfig()));
  } catch {
    return 'unknown';
  }
}

async function latencyReport(io: SetupIo, dir: string): Promise<number> {
  const result = await io.run(venvPythonOf(dir), ['-c', LATENCY_SCRIPT, phonePaths().turnsFile], {
    cwd: dir,
    env: childBaseEnvironment(process.env),
  });
  if (result.code !== 0) {
    console.error(`Reading the latency failed (exit ${result.code}).`);
    return EXIT_OTHER;
  }
  const summary = JSON.parse(result.stdout) as Latency;
  console.log(`Turns: ${summary.turns}`);
  console.log(`Silence median: ${milliseconds(summary.silence_median_ms)}`);
  console.log(`Silence p90: ${milliseconds(summary.silence_p90_ms)}`);
  console.log(`Silence max: ${milliseconds(summary.silence_max_ms)}`);
  return EXIT_DONE;
}

function milliseconds(value: number | null): string {
  return value === null ? 'no turns yet' : `${value} ms`;
}

function readinessExit(readiness: Readiness): number {
  if (readiness.ok) {
    console.log('The session answers. Run omc phone call.');
    return EXIT_DONE;
  }
  console.error(readiness.hint);
  return exitFor(readiness.reason);
}

function exitFor(reason: string): number {
  return SESSION_REASONS.includes(reason) ? EXIT_SESSION : EXIT_OTHER;
}

function installedDirOrNull(): string | null {
  try {
    return installedVersionDir();
  } catch {
    return null;
  }
}
