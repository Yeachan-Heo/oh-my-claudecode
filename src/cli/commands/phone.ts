/**
 * `omc phone`: the phone from the command line. The session driver comes from the caller, so this command never picks
 * one; the trial runs on the claude driver with the trial's access, unless the caller gives its own trial driver.
 *
 * Commands that start, change or call something need OMC_PHONE=1 and refuse without it, before anything is read or
 * changed: setup, start, call and service install exit 1; supervise exits 78 without the switch; try, prompt, check, missed-call on, incoming-call on, livekit
 * install and start, and call-note on exit 3. stop, status, remove, missed-call off, livekit stop and remove, and call-note off
 * work without the switch, so a phone that is switched off can still be stopped, inspected, undone and removed. incoming-call
 * off works without the switch only while the voice process is stopped: its restart starts a process. service uninstall and
 * service status work without the switch too.
 * Exit codes: 0 done; 3 refused, with the reason and the next step printed; 1 any other failure; 78 the voice supervisor cannot
 * run (phone off, external models disabled, no version installed); the phone unit does not restart it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { Command } from 'commander';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { placeCall, SESSION_WAITS, type CallSource } from '../../phone/call.js';
import { phoneEnabled, readPhoneConfig, writePhoneConfig } from '../../phone/config.js';
import { writeCallNote } from '../../phone/call-note.js';
import { createClaudeDriver } from '../../phone/drivers/claude.js';
import { disableIncomingCall, enableIncomingCall, incomingCallDeps } from '../../phone/incoming-call.js';
import { livekitStatus, installLivekit, removeLivekit, startLivekit, stopLivekit } from '../../phone/livekit.js';
import {
  detachedReceiver,
  disableMissedCall,
  enableMissedCall,
  missedCallDeps,
  missedCallReason,
  missedCallStatus,
} from '../../phone/missed-call.js';
import { phonePaths } from '../../phone/paths.js';
import {
  EXTERNAL_REFUSED,
  SUPERVISOR_REFUSED_EXIT,
  callActive,
  callDriverContext,
  serviceStopNote,
  childBaseEnvironment,
  otherSupervisorRunning,
  recordOwnPid,
  startVoice,
  stopVoice,
  venvPythonOf,
  voiceLogPlace,
  voiceRunning,
  voiceVersionDir,
} from '../../phone/process.js';
import { writeRuntimeFile } from '../../phone/python-env.js';
import { removePhone } from '../../phone/remove.js';
import { checkSession, PROMPT_DEFAULT_WAIT_MS, promptSession } from '../../phone/sessions.js';
import { secretForRun } from '../../phone/secrets.js';
import { disablePhoneService, enablePhoneService, phoneServiceStatus } from '../../phone/service.js';
import { runSetup, terminalSetupIo, type SetupIo } from '../../phone/setup.js';
import type { Readiness, SessionDriver } from '../../phone/session-driver.js';
import { runVoiceSupervisor } from '../../phone/supervisor.js';
import { runTrial, tryAccess } from '../../phone/try.js';

const EXIT_DONE = 0;
const EXIT_OTHER = 1;
/** A refusal: the command cannot do what was asked now. The reason and the next step are printed. */
const EXIT_REFUSED = 3;
/** The refusals that mean the session cannot answer. Every other refusal of a session start exits 1. */
const SESSION_REASONS: readonly string[] = ['untrusted', 'limit', 'blocked', 'busy', 'start_failed', 'claude_too_old'];
const SWITCH_OFF = 'The phone is off. Set OMC_PHONE=1 to use it.';
const NOT_INSTALLED = 'The phone is not installed. Run omc phone setup.';
const TOKEN_NEEDED = 'The Twilio Auth Token is needed. Set OMC_TWILIO_AUTH_TOKEN, keep it in secrets.env, or type it when asked.';
/** Said after missed-call on: a restart starts the receiver on its own only from a token that is stored, never from a typed one. */
const RESTART_TOKEN =
  'After a restart of the computer the receiver starts by itself only when the token is in secrets.env or the secrets helper, and the phone service is installed (omc phone service install, Linux only). ' +
  'A token typed here is not stored.';
const VOICE_NEEDED = 'The voice process does not run, and a callback needs it. Run omc phone start.';
/** The call ids that writeCallNote accepts. A turn record with another id gets no note. */
const CALL_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** How often the supervisor checks whether a call has ended, to write its note. */
const CALL_END_POLL_MS = 10_000;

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

interface PromptFlags {
  session?: string;
  bodyFile?: string;
  turn?: string;
  waitMs?: string;
}

export interface PhoneCommandOptions {
  /** The session driver: the only part of the phone that knows how a Claude Code session is run. */
  driver: SessionDriver;
  /**
   * The driver of the trial. runTrial checks the write ban in the settings this driver writes, so the driver must take the
   * trial's access. Defaults to the claude driver with that access.
   */
  trialDriver?: SessionDriver;
  /** Terminal by default; tests pass fakes for prompts, commands and the output of Python. */
  io?: SetupIo;
}

export function phoneCommand(options: PhoneCommandOptions): Command {
  const { driver } = options;
  const trialDriver = options.trialDriver ?? createClaudeDriver({ starter: 'claude', access: tryAccess });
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
    .description(
      'Call the owner number; refused with a reason when the session cannot answer. An agent runs it only when the user asked for a call in this conversation',
    )
    .action(async () => {
      process.exitCode = await switched(() => callCommand(driver));
    });

  cmd
    .command('prompt')
    .description('Send one prompt to a session and wait for its answer; the prompt comes from a file and the reply is one JSON line')
    .option('--session <id>', 'the full session id of the session')
    .option(
      '--body-file <path>',
      'file with the prompt, so this command does not take it on its command line; the host gets it as an argument of its own command, which other users of the computer may see in the process list',
    )
    .option('--turn <turn>', 'turn an earlier reply named as working: wait for it again, and send nothing')
    .option('--wait-ms <ms>', `how long to wait for the turn, in milliseconds (default ${PROMPT_DEFAULT_WAIT_MS})`)
    .action(async (flags: PromptFlags) => {
      process.exitCode = await switched(() => promptCommand(flags), EXIT_REFUSED);
    });

  cmd
    .command('check')
    .description('Say whether a prompt to a session could go now, with the coordinator checks; sends nothing')
    .option('--session <id>', 'the full session id of the session')
    .action(async (flags: { session?: string }) => {
      process.exitCode = await switched(() => checkCommand(flags), EXIT_REFUSED);
    });

  cmd
    .command('try')
    .description('Run a trial with no phone number: a session answers in a LiveKit room, and the result is printed')
    .option('--questions <file>', 'text file with the questions, one per line, instead of the fixed ones')
    .action(async (flags: { questions?: string }) => {
      process.exitCode = await switched(() => tryCommand(trialDriver, flags), EXIT_REFUSED);
    });

  const missed = cmd.command('missed-call').description('Missed call: a call from the owner number gets a busy reject and a callback');
  missed
    .command('on <address>')
    .description('Turn on; <address> is the public https address that Twilio reaches the receiver at')
    .action(async (address: string) => {
      process.exitCode = await switched(() => missedCallOn(address, io), EXIT_REFUSED);
    });
  missed
    .command('off')
    .description('Turn off: the number gets its saved voice settings back, and the receiver stops')
    .action(async () => {
      process.exitCode = await attempt(() => missedCallOff(io));
    });

  const incoming = cmd
    .command('incoming-call')
    .description(
      'Incoming calls: a call from the owner number reaches a direct model. Off by default. On needs OMC_PHONE_INCOMING_PIN (6 to 12 digits)',
    );
  incoming
    .command('on')
    .description('Turn on: the Twilio number routes its calls to the phone; needs LiveKit Cloud and a direct model, and no missed call')
    .action(async () => {
      process.exitCode = await switched(() => incomingCallOn(io), EXIT_REFUSED);
    });
  incoming
    .command('off')
    .description('Turn off: the LiveKit rule goes and the number gets its saved trunk back')
    .action(async () => {
      process.exitCode = await attempt(() => incomingCallOff(io));
    });

  const livekit = cmd.command('livekit').description('Your own LiveKit: its server, SIP service and Redis, in Docker on this computer');
  livekit
    .command('install')
    .description('Write the config files and pull the images; starts nothing and prints the firewall rules for Twilio')
    .action(async () => {
      process.exitCode = await switched(livekitInstall, EXIT_REFUSED);
    });
  livekit
    .command('start')
    .description('Start the three containers')
    .action(async () => {
      process.exitCode = await switched(livekitStart, EXIT_REFUSED);
    });
  livekit
    .command('stop')
    .description('Stop the containers; their files stay, so start brings them back')
    .action(async () => {
      process.exitCode = await attempt(livekitStop);
    });
  livekit
    .command('remove')
    .description('Remove the containers, their volumes and the LiveKit files; the keys in secrets.env stay')
    .action(async () => {
      process.exitCode = await attempt(livekitRemove);
    });

  const note = cmd
    .command('call-note')
    .description(
      'A note of each call in calls/notes: its start, end, length and turn count, from the turn records; the words of the call only when storeText is on. Off by default',
    );
  note
    .command('on')
    .description('Turn on: a note is written when each call ends; the voice supervisor writes it, so the voice process must run')
    .action(async () => {
      process.exitCode = await switched(callNoteOn, EXIT_REFUSED);
    });
  note
    .command('off')
    .description('Turn off: no new notes; the notes that exist stay')
    .action(async () => {
      process.exitCode = await attempt(callNoteOff);
    });

  const service = cmd
    .command('service')
    .description('Run the voice process as a systemd user service on Linux: it starts at login and restarts after a crash');
  service
    .command('install')
    .description('Write the service and start it; the voice process then runs without omc phone start')
    .action(async () => {
      process.exitCode = await switched(serviceInstallCommand);
    });
  service
    .command('uninstall')
    .description('Stop the service and remove it; a call in progress ends first')
    .action(async () => {
      process.exitCode = await attempt(serviceUninstallCommand);
    });
  service
    .command('status')
    .description('Show whether the service runs, and whether the program it starts still exists')
    .action(async () => {
      process.exitCode = await attempt(serviceStatusCommand);
    });

  cmd
    .command('remove')
    .description(
      'End the call and the session, turn the missed call and the incoming calls off on the Twilio number, remove the service, delete the trunks, remove your own LiveKit and every file of the phone',
    )
    .action(async () => {
      process.exitCode = await attempt(() => removePhone({ io, driver }));
    });

  cmd
    .command('supervise', { hidden: true })
    .description('Run the voice supervisor in this process; start runs it detached')
    .action(async () => {
      process.exitCode = await switched(() => superviseCommand(driver), SUPERVISOR_REFUSED_EXIT);
    });

  return cmd;
}

/**
 * Runs a command that changes or starts something. Without the switch it says so, exits with `refused`, and changes
 * nothing.
 */
async function switched(task: () => Promise<number>, refused: number = EXIT_OTHER): Promise<number> {
  if (!phoneEnabled()) {
    console.error(SWITCH_OFF);
    return refused;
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
  const config = readPhoneConfig();
  // A process that started now wrote the settings itself; one that runs already reads the file as it is now.
  if (started.alreadyRunning) writeRuntimeFile(config);
  const readiness = await driver.ensureWaiting(callDriverContext(config), SESSION_WAITS);
  return readinessExit(readiness);
}

async function stopCommand(): Promise<number> {
  if (callActive()) console.log('A call is in progress. Waiting for it to end.');
  await stopVoice();
  console.log('The voice process is stopped.');
  const note = serviceStopNote();
  if (note !== null) console.log(note);
  return EXIT_DONE;
}

async function serviceInstallCommand(): Promise<number> {
  const installed = await enablePhoneService();
  console.log(installed.changed ? `Installed ${installed.unit}.` : `Installed ${installed.unit} (unchanged).`);
  if (installed.restarting) console.log('The service restarts now; a call in progress ends first.');
  if (installed.warning !== null) console.error(`Warning: ${installed.warning}`);
  if (!installed.startsAtBoot) {
    console.log(`It starts at login. To start it at boot, run: loginctl enable-linger ${userInfo().username}`);
  }
  return EXIT_DONE;
}

async function serviceUninstallCommand(): Promise<number> {
  const removed = await disablePhoneService();
  console.log(removed.removed ? `Removed ${removed.unit}; the voice process is stopped.` : `Nothing removed: ${removed.reason}.`);
  return EXIT_DONE;
}

async function serviceStatusCommand(): Promise<number> {
  const status = await phoneServiceStatus();
  console.log(`${status.unit}: ${status.state}${status.enabled ? ', starts at login' : ''}`);
  if (status.reason !== null) console.log(status.reason);
  return EXIT_DONE;
}

/** The supervisor that start runs detached. It returns when SIGTERM ends it. */
async function superviseCommand(driver: SessionDriver): Promise<number> {
  // A supervisor that cannot run exits with SUPERVISOR_REFUSED_EXIT, which the phone unit does not start again.
  if (isExternalLLMDisabled()) {
    console.error(EXTERNAL_REFUSED);
    return SUPERVISOR_REFUSED_EXIT;
  }
  try {
    voiceVersionDir();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'The voice supervisor cannot run.');
    return SUPERVISOR_REFUSED_EXIT;
  }
  if (otherSupervisorRunning()) {
    console.error('Another voice supervisor already runs; stop it with omc phone stop first.');
    return EXIT_OTHER;
  }
  // The pid file names this process, as startVoice does for a supervisor it spawns; a unit starts the supervisor itself.
  recordOwnPid();
  // A call note is written when a call ends, and again when the supervisor stops, so no call is left without one.
  let inCall = false;
  const timer = setInterval(() => {
    const active = callActive();
    if (inCall && !active) writeCallNotes();
    inCall = active;
  }, CALL_END_POLL_MS);
  try {
    await runVoiceSupervisor({ driver });
  } finally {
    clearInterval(timer);
    writeCallNotes();
  }
  return EXIT_DONE;
}

/** A shell that runs under Claude Code is a session agent; its calls count against the hourly limit. */
function callSource(env: NodeJS.ProcessEnv): CallSource {
  return env.CLAUDECODE || env.CLAUDE_PID ? 'agent' : 'cli';
}

async function callCommand(driver: SessionDriver): Promise<number> {
  const result = await placeCall(driver, { source: callSource(process.env) });
  if (result.ok) {
    // The phone network decides after the dial; a refusal of it is logged by the voice process.
    console.log(
      `The call is requested. The phone network decides later; if the phone does not ring, look for its refusal in ${voiceLogPlace()}.`,
    );
    return EXIT_DONE;
  }
  console.error(result.hint);
  return exitFor(result.reason);
}

async function tryCommand(driver: SessionDriver, flags: { questions?: string }): Promise<number> {
  const questions = flags.questions === undefined ? undefined : resolve(flags.questions);
  if (questions !== undefined && !existsSync(questions)) {
    console.error(`The questions file does not exist: ${flags.questions}. Give the path of a text file with one question per line.`);
    return EXIT_REFUSED;
  }
  const result = await runTrial(driver, questions === undefined ? {} : { questions });
  if (!result.ok) {
    console.error(result.hint);
    return EXIT_REFUSED;
  }
  const { summary } = result;
  console.log(`Turns: ${summary.turns}`);
  console.log(`Unanswered: ${summary.unanswered}`);
  console.log(`Silence median: ${milliseconds(summary.silence_median_ms)}`);
  console.log(`Silence p90: ${milliseconds(summary.silence_p90_ms)}`);
  console.log(`Silence max: ${milliseconds(summary.silence_max_ms)}`);
  return EXIT_DONE;
}

/** One JSON line: the state of the reply, the turn and the text. Every state exits 0; only a usage error does not. */
async function promptCommand(flags: PromptFlags): Promise<number> {
  if (flags.session === undefined || flags.session.trim() === '') {
    console.error('Give --session with the full id of the session.');
    return EXIT_OTHER;
  }
  if ((flags.bodyFile === undefined) === (flags.turn === undefined)) {
    console.error('Give --body-file with the prompt, or --turn to wait for an earlier turn; not both and not neither.');
    return EXIT_OTHER;
  }
  const waitMs = flags.waitMs === undefined ? PROMPT_DEFAULT_WAIT_MS : Number(flags.waitMs);
  const reply = await promptSession({ session: flags.session, bodyFile: flags.bodyFile, turn: flags.turn, waitMs });
  console.log(JSON.stringify(reply));
  return EXIT_DONE;
}

/** One JSON line: {"ok": true, "code": null}, or {"ok": false, "code": ...} with the check that refuses. Exits 0 on any answer. */
async function checkCommand(flags: { session?: string }): Promise<number> {
  if (flags.session === undefined || flags.session.trim() === '') {
    console.error('Give --session with the full id of the session.');
    return EXIT_OTHER;
  }
  console.log(JSON.stringify(checkSession(flags.session)));
  return EXIT_DONE;
}

/**
 * The Twilio Auth Token as setup and remove take it: the environment, then secrets.env, then a hidden question. It is used
 * for this run only and is never printed or stored. An empty answer gives an empty string.
 */
async function twilioTokenOrAsk(io: SetupIo): Promise<string> {
  return (await secretForRun(io, 'OMC_TWILIO_AUTH_TOKEN', 'OMC_TWILIO_AUTH_TOKEN', 'Twilio Auth Token')).value;
}

async function missedCallOn(address: string, io: SetupIo): Promise<number> {
  const token = await twilioTokenOrAsk(io);
  if (token === '') {
    console.error(TOKEN_NEEDED);
    return EXIT_REFUSED;
  }
  const outcome = await enableMissedCall(address, missedCallDeps(readPhoneConfig(), token));
  if (!outcome.ok) {
    console.error(outcome.hint);
    return EXIT_REFUSED;
  }
  console.log('The missed call is on. A call from the owner number gets a busy reject and a callback after 10 seconds.');
  if (outcome.hint !== '') console.log(outcome.hint);
  console.log(RESTART_TOKEN);
  if (!voiceRunning()) console.log(VOICE_NEEDED);
  return EXIT_DONE;
}

async function missedCallOff(io: SetupIo): Promise<number> {
  const token = await twilioTokenOrAsk(io);
  if (token === '') {
    console.error(TOKEN_NEEDED);
    return EXIT_OTHER;
  }
  const outcome = await disableMissedCall(missedCallDeps(readPhoneConfig(), token));
  if (!outcome.ok) {
    console.error(outcome.hint);
    return EXIT_REFUSED;
  }
  console.log(outcome.hint === '' ? 'The missed call is off.' : `The missed call is off. ${outcome.hint}`);
  return EXIT_DONE;
}

async function incomingCallOn(io: SetupIo): Promise<number> {
  const dir = installedDirOrNull();
  if (dir === null) {
    console.error(NOT_INSTALLED);
    return EXIT_REFUSED;
  }
  const refusal = voiceChangeRefusal();
  if (refusal !== null) {
    console.error(refusal);
    return EXIT_REFUSED;
  }
  const token = await twilioTokenOrAsk(io);
  if (token === '') {
    console.error(TOKEN_NEEDED);
    return EXIT_REFUSED;
  }
  const config = readPhoneConfig();
  // The LiveKit step connects to the address runtime.json names, so runtime.json follows calls.json first. Without a trunk the
  // runtime file may belong to an unfinished setup, which setup and remove read as it is, so it is left alone then.
  if (config.trunkId !== undefined) writeRuntimeFile(config);
  const deps = incomingCallDeps(config.accountId, token, venvPythonOf(dir), dir);
  const outcome = await enableIncomingCall(deps);
  if (!outcome.ok) {
    console.error(outcome.hint);
    return EXIT_REFUSED;
  }
  return applyIncomingCall('The incoming calls are on. A call from the owner number reaches the direct model.');
}

async function incomingCallOff(io: SetupIo): Promise<number> {
  const dir = installedDirOrNull();
  if (dir === null) {
    console.error(NOT_INSTALLED);
    return EXIT_REFUSED;
  }
  const refusal = voiceChangeRefusal();
  if (refusal !== null) {
    console.error(refusal);
    return EXIT_REFUSED;
  }
  const token = await twilioTokenOrAsk(io);
  if (token === '') {
    console.error(TOKEN_NEEDED);
    return EXIT_OTHER;
  }
  const deps = incomingCallDeps(readPhoneConfig().accountId, token, venvPythonOf(dir), dir);
  const outcome = await disableIncomingCall(deps);
  if (!outcome.ok) {
    console.error(outcome.hint);
    return EXIT_REFUSED;
  }
  const done = outcome.hint === '' ? 'The incoming calls are off.' : `The incoming calls are off. ${outcome.hint}`;
  return applyIncomingCall(done);
}

/**
 * A change the voice process reads at start restarts it. A call in progress is never cut, so the change is refused before
 * anything changes. A restart starts a process, so a voice process that runs needs the switch for it.
 */
function voiceChangeRefusal(): string | null {
  if (callActive()) return 'A call is in progress. Run the command again after it ends.';
  if (voiceRunning() && !phoneEnabled()) {
    return 'The voice process runs, and restarting it needs OMC_PHONE=1. Set OMC_PHONE=1, or run omc phone stop first.';
  }
  return null;
}

/**
 * Writes the settings the voice process reads at start, then restarts it when it runs: stop, then start, as setup restarts it
 * on a new version. Without a voice process, the next start reads the settings.
 */
async function applyIncomingCall(done: string): Promise<number> {
  writeRuntimeFile(readPhoneConfig());
  if (!voiceRunning()) {
    console.log(`${done} The voice process reads it when omc phone start runs it.`);
    return EXIT_DONE;
  }
  try {
    await stopVoice();
    await startVoice();
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    console.error(`${done} The voice process did not restart: ${reason} Run omc phone stop, then omc phone start.`);
    return EXIT_OTHER;
  }
  console.log(`${done} The voice process was restarted to read it.`);
  return EXIT_DONE;
}

/** Whether the incoming calls are on in calls.json. A settings error reads as unknown. */
function incomingCallState(): string {
  try {
    return readPhoneConfig().incomingCall ? 'on' : 'off';
  } catch {
    return 'unknown';
  }
}

async function livekitInstall(): Promise<number> {
  const result = await installLivekit();
  if (!result.ok) {
    console.error(result.message);
    return EXIT_REFUSED;
  }
  console.log('LiveKit is installed. Nothing runs yet: run omc phone livekit start.');
  console.log('Twilio needs these firewall rules for SIP. They are printed here; no command applies them:');
  console.log(result.firewallRules);
  return EXIT_DONE;
}

async function livekitStart(): Promise<number> {
  const result = await startLivekit();
  if (!result.ok) {
    console.error(result.message);
    return EXIT_REFUSED;
  }
  console.log('LiveKit runs: the server, its SIP service and Redis.');
  return EXIT_DONE;
}

async function livekitStop(): Promise<number> {
  const result = await stopLivekit();
  if (!result.ok) {
    console.error(result.message);
    return EXIT_REFUSED;
  }
  console.log('LiveKit is stopped. Its files stay; omc phone livekit start brings it back.');
  return EXIT_DONE;
}

async function livekitRemove(): Promise<number> {
  const result = await removeLivekit();
  if (!result.ok) {
    console.error(result.message);
    return EXIT_REFUSED;
  }
  console.log('LiveKit is removed: its containers, their volumes and its files. The keys in secrets.env stay until omc phone remove.');
  return EXIT_DONE;
}

async function callNoteOn(): Promise<number> {
  if (installedDirOrNull() === null) {
    console.error(NOT_INSTALLED);
    return EXIT_REFUSED;
  }
  writePhoneConfig({ callNote: true });
  console.log('Call notes are on. A note is written when each call ends.');
  return EXIT_DONE;
}

async function callNoteOff(): Promise<number> {
  writePhoneConfig({ callNote: false });
  console.log('Call notes are off. The notes that exist stay in calls/notes.');
  return EXIT_DONE;
}

/**
 * Writes the note of each call in the turn records that has none yet. Nothing is written while a call is in progress, so
 * no note covers part of a call. A note that exists is kept by writeCallNote, so a repeat adds nothing.
 */
function writeCallNotes(): void {
  try {
    if (callActive()) return;
    const config = readPhoneConfig();
    if (!config.callNote) return;
    for (const callId of callIdsOf(phonePaths().turnsFile)) {
      writeCallNote(callId, { enabled: true, storeText: config.storeText });
    }
  } catch (error) {
    console.error(`A call note could not be written: ${error instanceof Error ? error.message : 'unknown error'}.`);
  }
}

/** The distinct call ids of the turn records, in the order they first appear. A line that is not a record has none. */
function callIdsOf(file: string): string[] {
  if (!existsSync(file)) return [];
  const ids = new Set<string>();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const call = typeof record === 'object' && record !== null ? (record as { call?: unknown }).call : undefined;
    if (typeof call === 'string' && CALL_ID.test(call)) ids.add(call);
  }
  return [...ids];
}

async function statusCommand(driver: SessionDriver, io: SetupIo, latency: boolean): Promise<number> {
  const dir = installedDirOrNull();
  console.log(`Switch OMC_PHONE: ${phoneEnabled() ? 'on' : 'off'}`);
  console.log(`Installed: ${dir === null ? 'no' : 'yes'}`);
  console.log(`Voice process: ${voiceRunning() ? 'running' : 'stopped'}`);
  console.log(`Call: ${callActive() ? 'in progress' : 'none'}`);
  console.log(`Session: ${await sessionState(driver)}`);
  for (const line of missedCallLines()) console.log(line);
  console.log(`Incoming calls: ${incomingCallState()}`);
  console.log(`Call notes: ${callNotesState()}`);
  for (const line of await livekitLines()) console.log(line);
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

/** Whether the missed call is on, and whether its receiver runs. A settings error reads as unknown. */
function missedCallLines(): string[] {
  try {
    const state = missedCallStatus({ receiver: detachedReceiver() });
    const lines = [
      `Missed call: ${state.on ? 'on' : 'off'}`,
      `Missed-call receiver: ${state.receiverRunning ? 'running' : 'stopped'}`,
    ];
    // The voice supervisor writes why the receiver does not run while the missed call is on.
    const reason = state.on && !state.receiverRunning ? missedCallReason() : null;
    if (reason !== null) lines.push(`Missed-call receiver reason: ${reason}`);
    return lines;
  } catch {
    return ['Missed call: unknown'];
  }
}

/** Whether a call note is written after each call. A settings error reads as unknown. */
function callNotesState(): string {
  try {
    return readPhoneConfig().callNote ? 'on' : 'off';
  } catch {
    return 'unknown';
  }
}

/** Your own LiveKit: whether it is installed, which containers run, and the SIP port with the warnings that follow. */
async function livekitLines(): Promise<string[]> {
  const state = await livekitStatus();
  if (!state.installed) return ['LiveKit: not installed'];
  const services = Object.entries(state.running).map(([name, running]) => `${name} ${running ? 'running' : 'stopped'}`);
  return ['LiveKit: installed', `LiveKit containers: ${services.join(', ')}`, `SIP port 5060: ${state.sip5060}`, ...state.warnings];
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
  return SESSION_REASONS.includes(reason) ? EXIT_REFUSED : EXIT_OTHER;
}

function installedDirOrNull(): string | null {
  try {
    return voiceVersionDir();
  } catch {
    return null;
  }
}
