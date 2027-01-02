/**
 * `omc phone`: the switch, the exit codes, the status and latency output, and remove. The voice process, the call and
 * the session are fakes; the state lives in a temporary directory. Numbers are made up, and no test reaches the network
 * or a real claude.
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import type { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoordinatorError } from '../../../coordinator/envelope.js';
import { registerSession, sendPrompt, waitTurn } from '../../../coordinator/turns.js';
import { lockPathFor } from '../../../lib/file-lock.js';
import { callsConfigPath } from '../../../voice/calls/config.js';
import { placeCall, type CallResult } from '../../../phone/call.js';
import { readPhoneConfig, writePhoneConfig } from '../../../phone/config.js';
import { isExternalLLMDisabled } from '../../../lib/security-config.js';
import { getRuntimePackageVersion } from '../../../lib/version.js';
import { incomingCallDeps } from '../../../phone/incoming-call.js';
import { installLivekit, livekitDir, livekitStatus, removeLivekit, startLivekit, stopLivekit } from '../../../phone/livekit.js';
import { missedCallDeps } from '../../../phone/missed-call.js';
import { phonePaths } from '../../../phone/paths.js';
import { callActive, phoneUnitPath, startVoice, stopVoice, venvPythonOf, voiceRunning, voiceVersionDir } from '../../../phone/process.js';
import { writeRuntimeFile, type CommandResult, type RunCommand } from '../../../phone/python-env.js';
import type { SessionDriver } from '../../../phone/session-driver.js';
import { readSecrets, writeSecrets } from '../../../phone/secrets.js';
import type { SetupIo } from '../../../phone/setup.js';
import { runVoiceSupervisor } from '../../../phone/supervisor.js';
import { runTrial } from '../../../phone/try.js';
import { phoneCommand } from '../phone.js';

vi.mock('../../../phone/process.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../phone/process.js')>();
  return {
    ...actual,
    callActive: vi.fn(() => false),
    voiceRunning: vi.fn(() => false),
    startVoice: vi.fn(async () => ({ pid: 4242, alreadyRunning: false })),
    stopVoice: vi.fn(async () => undefined),
    voiceVersionDir: vi.fn(actual.voiceVersionDir),
  };
});
vi.mock('../../../phone/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../phone/config.js')>();
  return { ...actual, readPhoneConfig: vi.fn(actual.readPhoneConfig) };
});
vi.mock('../../../phone/supervisor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../phone/supervisor.js')>()),
  runVoiceSupervisor: vi.fn(async () => undefined),
}));
vi.mock('../../../phone/call.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../phone/call.js')>()),
  placeCall: vi.fn(),
}));
vi.mock('../../../coordinator/turns.js', () => ({
  registerSession: vi.fn(),
  sendPrompt: vi.fn(),
  waitTurn: vi.fn(),
}));
vi.mock('../../../phone/try.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../phone/try.js')>()),
  runTrial: vi.fn(),
}));
vi.mock('../../../phone/missed-call.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../phone/missed-call.js')>()),
  missedCallDeps: vi.fn(),
}));
vi.mock('../../../phone/incoming-call.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../phone/incoming-call.js')>()),
  incomingCallDeps: vi.fn(),
}));
vi.mock('../../../phone/livekit.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../phone/livekit.js')>()),
  installLivekit: vi.fn(),
  startLivekit: vi.fn(),
  stopLivekit: vi.fn(),
  removeLivekit: vi.fn(),
  livekitStatus: vi.fn(),
}));
vi.mock('../../../lib/security-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/security-config.js')>()),
  isExternalLLMDisabled: vi.fn(() => false),
}));

// Made-up numbers and values: none of them may appear in any output.
const OWNER = '+48500100200';
const STRANGER = '+48600300400';
const ACCOUNT_SID = `AC${'a'.repeat(32)}`;
const SECRET_VALUES = ['twilio-test-token-0001', 'lk-test-key-0001', 'lk-test-secret-0001', 'sk-test-openai-0001', 'fish-test-0001'];
const NEW_OWNER = '+48700500600';
const ENV_KEYS = [
  'OMC_HOME',
  'OMC_PHONE',
  'OMC_PHONE_INCOMING_PIN',
  'CLAUDE_CONFIG_DIR',
  'XDG_RUNTIME_DIR',
  'OMC_TWILIO_AUTH_TOKEN',
  'CLAUDECODE',
  'CLAUDE_PID',
  'HOME',
  'USERPROFILE',
  'PATH',
  'FAKE_SYSTEMCTL_LOG',
  'FAKE_ACTIVE',
  'FAKE_LINGER',
] as const;

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' });

/** Values of the features next to the phone: a session, its prompt, the trial's summary, the missed call and LiveKit. */
const SESSION_ID = 'session-test-0001';
const PROMPT_TEXT = 'Check the open tasks, please.';
const PUBLIC_URL = 'https://phone.test.invalid/omc';
const NUMBER_SID = `PN${'b'.repeat(32)}`;
const TRUNK_SID = `TK${'c'.repeat(32)}`;
const OLD_TRUNK = `TK${'d'.repeat(32)}`;
/** The LiveKit Cloud address of the incoming calls, and the SIP address the Twilio trunk is routed to. */
const CLOUD_URL = 'wss://phone-test.livekit.cloud';
const SIP_URL = 'sip:vjnxecm0tjk.sip.livekit.cloud;transport=tcp';
const OLD_VOICE_URL = 'https://old.test.invalid/voice';
const FIREWALL_TEXT = '  ufw allow from 203.0.113.10 to any port 5060 proto tcp';
const LIVEKIT_OFF = { installed: false, running: { livekit: false, sip: false, redis: false }, sip5060: 'unknown' as const, warnings: [] };
const LIVEKIT_ON = {
  installed: true,
  running: { livekit: true, sip: false, redis: true },
  sip5060: 'open' as const,
  warnings: ['Port 5060 is open to all addresses. Allow SIP only from the Twilio addresses.'],
};
const TRIAL_SUMMARY = { turns: 2, silence_median_ms: 900, silence_p90_ms: 1200, silence_max_ms: 1500, unanswered: 0 };

/** Answers prompts in order, runs commands through `results`, and records what it was asked and what it printed. */
class FakeIo implements SetupIo {
  readonly printed: string[] = [];
  readonly asked: string[] = [];
  readonly commands: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];

  constructor(
    private readonly answers: string[] = [],
    private readonly results: (args: string[]) => CommandResult = () => ok(''),
  ) {}

  ask = async (question: string): Promise<string> => {
    this.asked.push(question);
    return this.answers.shift() ?? '';
  };

  print = (line: string): void => {
    this.printed.push(line);
  };

  run: RunCommand = async (command, args, options) => {
    this.commands.push({ command, args, env: options?.env });
    return this.results(args);
  };

  fetch = async (): Promise<Response> => {
    throw new Error('no network in tests');
  };
}

function fakeDriver(overrides: Partial<SessionDriver> = {}): SessionDriver {
  return {
    prepare: vi.fn(async () => {}),
    ensureWaiting: vi.fn(async () => ({ ok: true as const })),
    status: vi.fn(async () => 'waiting' as const),
    stop: vi.fn(async () => {}),
    ...overrides,
  };
}

/** The version directory of this package, where setup puts the venv. */
function versionDir(): string {
  const dir = phonePaths(getRuntimePackageVersion()).versionDir;
  if (dir === undefined) throw new Error('no version directory');
  return dir;
}

/** Writes what a finished setup leaves behind: calls.json with the phone object, keys, a session folder and a venv. */
function installPhone(): void {
  mkdirSync(dirname(callsConfigPath()), { recursive: true });
  writeFileSync(callsConfigPath(), JSON.stringify({ defaultMode: 'classic', port: 8080 }));
  writePhoneConfig({
    accountId: ACCOUNT_SID,
    from: STRANGER,
    ownerNumber: OWNER,
    language: 'pl-PL',
    fishVoiceId: 'voice-test-0001',
    livekitUrl: 'wss://lk.test.invalid',
    trunkId: 'ST_testtrunk1',
  });
  writeSecrets({
    LIVEKIT_API_KEY: 'lk-test-key-0001',
    LIVEKIT_API_SECRET: 'lk-test-secret-0001',
    OPENAI_API_KEY: 'sk-test-openai-0001',
    FISH_API_KEY: 'fish-test-0001',
  });
  const paths = phonePaths();
  mkdirSync(paths.sessionDir, { recursive: true });
  writeFileSync(join(paths.sessionDir, 'CLAUDE.md'), '# session\n');
  mkdirSync(paths.bridgeDir, { recursive: true });
  installVenv(versionDir());
}

/** The pid file of a supervisor the start command recorded; the start identity is unknown, so the pid alone counts. */
function writePidRecord(pid: number): void {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  writeFileSync(phonePaths().pidFile, JSON.stringify({ pid, start: null, dir: versionDir() }));
}

/** A finished install: the venv's Python and the mark setup writes last. */
function installVenv(dir: string): void {
  mkdirSync(join(dir, 'venv', 'bin'), { recursive: true });
  writeFileSync(venvPythonOf(dir), '');
  writeFileSync(join(dir, '.installed'), 'digest\n');
}

let root: string;
let saved: Record<string, string | undefined>;
let io: FakeIo;
let driver: SessionDriver;
let logs: string[];
let errors: string[];

beforeEach(() => {
  vi.clearAllMocks();
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-phone-cli-')));
  process.env.OMC_HOME = root;
  // The phone unit is written under the home directory, so the tests use a home of their own.
  process.env.HOME = join(root, 'home');
  process.env.USERPROFILE = join(root, 'home');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.XDG_RUNTIME_DIR = join(root, 'xdg');
  process.env.OMC_PHONE = '1';
  process.env.OMC_TWILIO_AUTH_TOKEN = 'twilio-test-token-0001';
  delete process.env.CLAUDECODE;
  delete process.env.CLAUDE_PID;
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
  vi.mocked(callActive).mockReturnValue(false);
  vi.mocked(voiceRunning).mockReturnValue(false);
  vi.mocked(startVoice).mockResolvedValue({ pid: 4242, alreadyRunning: false });
  vi.mocked(stopVoice).mockResolvedValue(undefined);
  vi.mocked(placeCall).mockReset();
  io = new FakeIo();
  driver = fakeDriver();
  vi.mocked(livekitStatus).mockResolvedValue(LIVEKIT_OFF);
  vi.mocked(installLivekit).mockResolvedValue({ ok: true, firewallRules: FIREWALL_TEXT });
  vi.mocked(startLivekit).mockResolvedValue({ ok: true });
  vi.mocked(stopLivekit).mockResolvedValue({ ok: true });
  vi.mocked(removeLivekit).mockResolvedValue({ ok: true });
  vi.mocked(runTrial).mockResolvedValue({ ok: true, summary: TRIAL_SUMMARY });
  vi.mocked(registerSession).mockReturnValue({ key: SESSION_ID, registered: true });
  vi.mocked(sendPrompt).mockReturnValue({ key: SESSION_ID, after_seq: 7, id: null, forked: false });
  vi.mocked(waitTurn).mockResolvedValue({ completed: true, turn_id: 8, last_assistant_message: 'Done.' });
  vi.mocked(missedCallDeps).mockReset();
  vi.mocked(incomingCallDeps).mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

/** Runs `omc phone <args>` and returns the exit code it set. */
async function run(...args: string[]): Promise<number> {
  process.exitCode = undefined;
  await phoneCommand({ driver, io }).parseAsync(args, { from: 'user' });
  return process.exitCode ?? 0;
}

/** Everything the command printed, from the console and from the setup IO. */
function allText(): string {
  return [...logs, ...errors, ...io.printed].join('\n');
}

describe('omc phone: command surface', () => {
  it('describes remove with the missed call on the Twilio number and the own LiveKit', () => {
    const remove = phoneCommand({ driver, io }).commands.find((item) => item.name() === 'remove');
    expect(remove?.description()).toContain('Twilio number');
    expect(remove?.description()).toContain('LiveKit');
  });

  it('has the commands, and supervise is hidden from the help', () => {
    const command = phoneCommand({ driver, io });
    expect(command.commands.map((item) => item.name())).toEqual([
      'setup',
      'start',
      'stop',
      'status',
      'call',
      'prompt',
      'check',
      'try',
      'missed-call',
      'incoming-call',
      'livekit',
      'call-note',
      'service',
      'remove',
      'supervise',
    ]);
    expect(command.helpInformation()).not.toContain('supervise');
  });
});

describe('omc phone: the switch', () => {
  it('refuses setup, start and call without OMC_PHONE=1, creates nothing and starts nothing', async () => {
    delete process.env.OMC_PHONE;
    for (const command of ['setup', 'start', 'call']) {
      expect(await run(command)).toBe(1);
    }
    expect(errors.join('\n')).toContain('OMC_PHONE=1');
    expect(existsSync(phonePaths().root)).toBe(false);
    expect(existsSync(callsConfigPath())).toBe(false);
    expect(startVoice).not.toHaveBeenCalled();
    expect(placeCall).not.toHaveBeenCalled();
    expect(driver.ensureWaiting).not.toHaveBeenCalled();
    expect(io.commands).toHaveLength(0);
  });

  it('keeps stop, status and remove working without the switch', async () => {
    delete process.env.OMC_PHONE;
    expect(await run('status')).toBe(0);
    expect(logs.join('\n')).toContain('Switch OMC_PHONE: off');
    expect(await run('stop')).toBe(0);
    expect(stopVoice).toHaveBeenCalledTimes(1);
    expect(await run('remove')).toBe(0);
  });

  it('runs setup itself with OMC_PHONE=1, and a setup without Python changes nothing', async () => {
    io = new FakeIo([], () => ({ code: 127, stdout: '', stderr: '' }));
    expect(await run('setup')).toBe(1);
    expect(io.printed.join('\n')).toContain('Python 3.12 to 3.14 was not found');
    expect(existsSync(phonePaths().root)).toBe(false);
  });
});

describe('omc phone call', () => {
  it('places one call from the command line and exits 0', async () => {
    vi.mocked(placeCall).mockResolvedValueOnce({ ok: true });
    expect(await run('call')).toBe(0);
    expect(placeCall).toHaveBeenCalledWith(driver, { source: 'cli' });
    expect(logs.join('\n')).toContain('The call is requested.');
    expect(logs.join('\n')).toContain(join(phonePaths().runDir, 'voice.log'));
  });

  it('passes the agent source when the shell runs under Claude Code', async () => {
    process.env.CLAUDECODE = '1';
    vi.mocked(placeCall).mockResolvedValueOnce({ ok: true });
    expect(await run('call')).toBe(0);
    expect(placeCall).toHaveBeenCalledWith(driver, { source: 'agent' });
  });

  it('passes the agent source when only CLAUDE_PID is set', async () => {
    process.env.CLAUDE_PID = '4242';
    vi.mocked(placeCall).mockResolvedValueOnce({ ok: true });
    expect(await run('call')).toBe(0);
    expect(placeCall).toHaveBeenCalledWith(driver, { source: 'agent' });
  });

  it.each([
    ['untrusted', 3],
    ['limit', 3],
    ['blocked', 3],
    ['busy', 3],
    ['start_failed', 3],
    ['claude_too_old', 3],
    ['hour_limit', 1],
    ['locked', 1],
    ['voice_down', 1],
    ['active', 1],
    ['dial_failed', 1],
    ['external_disabled', 1],
  ] as const)('a refusal with reason %s prints its hint and exits %i', async (reason, code) => {
    vi.mocked(placeCall).mockResolvedValueOnce({ ok: false, reason, hint: `hint for ${reason}` } as CallResult);
    expect(await run('call')).toBe(code);
    expect(errors.join('\n')).toContain(`hint for ${reason}`);
  });
});

describe('omc phone check', () => {
  const SESSION = 'f3b2c1d0-1111-4222-8333-444455556666';

  it('answers hooks_not_enabled with exit 0 while the coordinator is off, as one JSON line', async () => {
    expect(await run('check', '--session', SESSION)).toBe(0);
    expect(JSON.parse(logs[logs.length - 1])).toMatchObject({ ok: false, code: 'hooks_not_enabled' });
  });

  it('answers session_id_invalid for an id that is not a key, and reads no host state', async () => {
    mkdirSync(process.env.CLAUDE_CONFIG_DIR as string, { recursive: true });
    writeFileSync(join(process.env.CLAUDE_CONFIG_DIR as string, '.omc-config.json'), JSON.stringify({ coordinator: { enabled: true } }));

    expect(await run('check', '--session', 'not a session id')).toBe(0);
    expect(JSON.parse(logs[logs.length - 1])).toMatchObject({ ok: false, code: 'session_id_invalid' });
  });

  it('exits 1 without --session', async () => {
    expect(await run('check')).toBe(1);
    expect(errors.join('\n')).toContain('Give --session');
  });

  it('exits 3 without OMC_PHONE=1, and prints no answer', async () => {
    delete process.env.OMC_PHONE;
    expect(await run('check', '--session', SESSION)).toBe(3);
    expect(errors.join('\n')).toContain('OMC_PHONE=1');
    expect(logs).toEqual([]);
  });
});

describe('omc phone supervise', () => {
  beforeEach(() => {
    installPhone();
  });

  it('refuses with exit 78 while external models are disabled, and starts nothing', async () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValueOnce(true);
    expect(await run('supervise')).toBe(78);
    expect(errors.join('\n')).toContain('External models are disabled');
    expect(runVoiceSupervisor).not.toHaveBeenCalled();
    expect(existsSync(phonePaths().pidFile)).toBe(false);
  });

  it('exits 78 when no voice version is installed, and runs nothing', async () => {
    vi.mocked(voiceVersionDir).mockImplementationOnce(() => {
      throw new Error('The phone is not installed. Run omc phone setup.');
    });
    expect(await run('supervise')).toBe(78);
    expect(errors.join('\n')).toContain('omc phone setup');
    expect(runVoiceSupervisor).not.toHaveBeenCalled();
  });

  it('runs the voice supervisor with the session driver', async () => {
    expect(await run('supervise')).toBe(0);
    expect(runVoiceSupervisor).toHaveBeenCalledWith({ driver });
  });

  it('runs when the pid file names this process, as the supervisor that start runs', async () => {
    writePidRecord(process.pid);
    expect(await run('supervise')).toBe(0);
    expect(runVoiceSupervisor).toHaveBeenCalledWith({ driver });
  });

  it('refuses to run beside another voice supervisor, exits 1 and runs none', async () => {
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      writePidRecord(other.pid as number);
      expect(await run('supervise')).toBe(1);
      expect(errors.join('\n')).toContain('Another voice supervisor already runs');
      expect(runVoiceSupervisor).not.toHaveBeenCalled();
    } finally {
      other.kill('SIGKILL');
    }
  });

  it('exits 78 without OMC_PHONE=1 and runs no supervisor, so the unit does not start it again', async () => {
    delete process.env.OMC_PHONE;
    expect(await run('supervise')).toBe(78);
    expect(errors.join('\n')).toContain('OMC_PHONE=1');
    expect(runVoiceSupervisor).not.toHaveBeenCalled();
  });
});

describe('omc phone start', () => {
  it('writes the settings file from calls.json when the voice process runs already', async () => {
    installPhone();
    vi.mocked(startVoice).mockResolvedValueOnce({ pid: 4242, alreadyRunning: true });
    writePhoneConfig({ ownerNumber: NEW_OWNER });
    expect(await run('start')).toBe(0);
    expect(readFileSync(phonePaths().runtimeFile, 'utf8')).toContain(NEW_OWNER);
    expect(driver.ensureWaiting).toHaveBeenCalledTimes(1);
  });

  it('starts the voice process and exits 0 when the session answers', async () => {
    expect(await run('start')).toBe(0);
    expect(startVoice).toHaveBeenCalledTimes(1);
    expect(driver.ensureWaiting).toHaveBeenCalledWith(expect.objectContaining({ sessionName: 'omc-phone', purpose: 'call' }), {
      liveMs: 120_000,
      startMs: 60_000,
    });
  });

  it('starts the voice process, prints the session reason and exits 3 when the session cannot answer', async () => {
    driver = fakeDriver({
      ensureWaiting: vi.fn(async () => ({ ok: false as const, reason: 'untrusted' as const, hint: 'The session folder is not trusted.' })),
    });
    expect(await run('start')).toBe(3);
    expect(startVoice).toHaveBeenCalledTimes(1);
    expect(errors.join('\n')).toContain('The session folder is not trusted.');
  });

  it('exits 1 and does not look at the session when the voice process does not start', async () => {
    vi.mocked(startVoice).mockRejectedValueOnce(new Error('The voice process did not start.'));
    expect(await run('start')).toBe(1);
    expect(errors.join('\n')).toContain('The voice process did not start.');
    expect(driver.ensureWaiting).not.toHaveBeenCalled();
  });
});

describe('omc phone stop', () => {
  it('stops the voice process and exits 0', async () => {
    expect(await run('stop')).toBe(0);
    expect(stopVoice).toHaveBeenCalledTimes(1);
  });

  it('exits 1 with the reason when the voice process does not stop', async () => {
    vi.mocked(stopVoice).mockRejectedValueOnce(new Error('The voice process did not stop.'));
    expect(await run('stop')).toBe(1);
    expect(errors.join('\n')).toContain('The voice process did not stop.');
  });
});

describe('omc phone status', () => {
  it('shows the states and neither a number nor a key', async () => {
    installPhone();
    vi.mocked(voiceRunning).mockReturnValue(true);
    driver = fakeDriver({ status: vi.fn(async () => 'blocked' as const) });
    expect(await run('status')).toBe(0);
    const text = allText();
    expect(text).toContain('Voice process: running');
    expect(text).toContain('Session: blocked');
    expect(text).toContain('Installed: yes');
    expect(text).not.toContain(OWNER);
    expect(text).not.toContain(STRANGER);
    for (const value of SECRET_VALUES) expect(text).not.toContain(value);
  });

  it('reads the latency through the venv of the installed version and prints the three statistics', async () => {
    installPhone();
    io = new FakeIo([], (args) =>
      args[0] === '-c' ? ok(JSON.stringify({ turns: 3, silence_median_ms: 850, silence_p90_ms: 1200, silence_max_ms: 1500 })) : ok(''),
    );
    expect(await run('status', '--latency')).toBe(0);
    const reading = io.commands.find((command) => command.args[0] === '-c');
    expect(reading?.command).toBe(venvPythonOf(versionDir()));
    expect(reading?.args[1]).toContain('metrics.summarize');
    expect(reading?.args[2]).toBe(phonePaths().turnsFile);
    const text = logs.join('\n');
    expect(text).toContain('Turns: 3');
    expect(text).toContain('Silence median: 850 ms');
    expect(text).toContain('Silence p90: 1200 ms');
    expect(text).toContain('Silence max: 1500 ms');
  });

  it('reads the latency through the venv of the version the voice process uses', async () => {
    installPhone();
    const running = phonePaths('0.0.1-test').versionDir as string;
    installVenv(running);
    vi.mocked(voiceVersionDir).mockReturnValueOnce(running);
    io = new FakeIo([], (args) =>
      args[0] === '-c' ? ok(JSON.stringify({ turns: 0, silence_median_ms: null, silence_p90_ms: null, silence_max_ms: null })) : ok(''),
    );
    expect(await run('status', '--latency')).toBe(0);
    expect(io.commands.find((command) => command.args[0] === '-c')?.command).toBe(venvPythonOf(running));
  });

  it('refuses --latency when the phone is not installed', async () => {
    expect(await run('status', '--latency')).toBe(1);
    expect(errors.join('\n')).toContain('omc phone setup');
    expect(io.commands).toHaveLength(0);
  });
});

describe('registration in the CLI', () => {
  it('is registered under omc with its subcommands; loading the CLI reads no settings and starts nothing', async () => {
    const skip = process.env.OMC_CLI_SKIP_PARSE;
    process.env.OMC_CLI_SKIP_PARSE = '1';
    try {
      const { buildProgram } = await import('../../index.js');
      const phone = buildProgram().commands.find((command) => command.name() === 'phone');
      expect(phone?.commands.map((command) => command.name())).toEqual([
        'setup',
        'start',
        'stop',
        'status',
        'call',
        'prompt',
        'check',
        'try',
        'missed-call',
        'incoming-call',
        'livekit',
        'call-note',
        'service',
        'remove',
        'supervise',
      ]);
    } finally {
      if (skip === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
      else process.env.OMC_CLI_SKIP_PARSE = skip;
    }
    expect(readPhoneConfig).not.toHaveBeenCalled();
    expect(startVoice).not.toHaveBeenCalled();
    expect(runVoiceSupervisor).not.toHaveBeenCalled();
    expect(placeCall).not.toHaveBeenCalled();
    expect(existsSync(phonePaths().root)).toBe(false);
    expect(existsSync(callsConfigPath())).toBe(false);
  }, 60_000);
});

describe('omc phone remove', () => {
  it('ends the call and the session, deletes the trunks and the files, and keeps the other keys of calls.json', async () => {
    installPhone();
    io = new FakeIo([], () => ok(''));
    expect(await run('remove')).toBe(0);

    expect(stopVoice).toHaveBeenCalledTimes(1);
    expect(driver.stop).toHaveBeenCalledTimes(1);
    const trunk = io.commands.find((command) => command.args[1]?.includes('twilio_trunk.remove'));
    expect(trunk?.command).toBe(venvPythonOf(versionDir()));
    expect(trunk?.env?.OMC_TWILIO_AUTH_TOKEN).toBe('twilio-test-token-0001');
    expect(trunk?.env?.LIVEKIT_API_KEY).toBe('lk-test-key-0001');

    expect(existsSync(phonePaths().root)).toBe(false);
    expect(existsSync(phonePaths().bridgeDir)).toBe(false);
    expect(JSON.parse(readFileSync(callsConfigPath(), 'utf8'))).toEqual({ defaultMode: 'classic', port: 8080 });

    const text = allText();
    for (const value of SECRET_VALUES) expect(text).not.toContain(value);
    expect(text).not.toContain(OWNER);
  });

  it('removes the trunks through the venv of the version the voice process uses', async () => {
    installPhone();
    const running = phonePaths('0.0.1-test').versionDir as string;
    installVenv(running);
    vi.mocked(voiceVersionDir).mockReturnValueOnce(running);
    io = new FakeIo([], () => ok(''));
    expect(await run('remove')).toBe(0);
    const trunk = io.commands.find((command) => command.args[1]?.includes('twilio_trunk.remove'));
    expect(trunk?.command).toBe(venvPythonOf(running));
  });

  it('keeps the settings and says so when Twilio or LiveKit refuses to remove the trunks', async () => {
    installPhone();
    io = new FakeIo([], (args) =>
      args[1]?.includes('twilio_trunk.remove')
        ? {
            code: 1,
            stdout: '',
            stderr: `Traceback (most recent call last):\n  File "x.py", line 1\ntwilio_trunk.TrunkError: LiveKit refused (lk-test-secret-0001)`,
          }
        : ok(''),
    );
    expect(await run('remove')).toBe(1);

    const text = allText();
    expect(text).toContain('Removing the trunks failed');
    expect(text).toContain('The settings are kept');
    expect(text).not.toContain('lk-test-secret-0001');
    expect(existsSync(phonePaths().root)).toBe(true);
    expect(existsSync(phonePaths().secretsFile)).toBe(true);
    expect(readFileSync(callsConfigPath(), 'utf8')).toContain('accountId');
  });

  it('keeps the settings when the session does not stop, and removes no trunk', async () => {
    installPhone();
    driver = fakeDriver({
      stop: vi.fn(async (): Promise<void> => {
        throw new TypeError('session refused');
      }),
    });
    expect(await run('remove')).toBe(1);
    expect(allText()).toContain('The settings are kept');
    expect(io.commands.some((command) => command.args[1]?.includes('twilio_trunk.remove'))).toBe(false);
    expect(existsSync(phonePaths().root)).toBe(true);
  });

  it('refuses to remove trunks without the Python environment, and keeps the settings', async () => {
    installPhone();
    rmSync(versionDir(), { recursive: true, force: true });
    expect(await run('remove')).toBe(1);
    expect(allText()).toContain('omc phone setup');
    expect(existsSync(phonePaths().root)).toBe(true);
    expect(readFileSync(callsConfigPath(), 'utf8')).toContain('accountId');
  });

  it('asks for the Twilio Auth Token when the environment has none, and never prints it', async () => {
    installPhone();
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    io = new FakeIo(['twilio-test-token-0001'], () => ok(''));
    expect(await run('remove')).toBe(0);
    expect(io.asked).toContain('Twilio Auth Token');
    const trunk = io.commands.find((command) => command.args[1]?.includes('twilio_trunk.remove'));
    expect(trunk?.env?.OMC_TWILIO_AUTH_TOKEN).toBe('twilio-test-token-0001');
    expect(allText()).not.toContain('twilio-test-token-0001');
  });

  it('removes the trunk when setup stopped after it wrote runtime.json and before calls.json named the trunk', async () => {
    installPhone();
    writePhoneConfig({ trunkId: undefined });
    writeRuntimeFile(readPhoneConfig());
    io = new FakeIo([], () => ok(''));
    expect(await run('remove')).toBe(0);
    expect(io.commands.some((command) => command.args[1]?.includes('twilio_trunk.remove'))).toBe(true);
    expect(allText()).toContain('the trunks are deleted, and the files are deleted');
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it('names no trunk when setup never made one: no trunk step, and the message does not mention trunks', async () => {
    installPhone();
    writePhoneConfig({ trunkId: undefined });
    io = new FakeIo([], () => ok(''));
    expect(await run('remove')).toBe(0);
    expect(io.commands.some((command) => command.args[1]?.includes('twilio_trunk.remove'))).toBe(false);
    expect(io.asked).toEqual([]);
    expect(allText()).toContain('and the files are deleted');
    expect(allText()).not.toContain('trunks');
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it('an unfinished install whose Python environment is gone deletes its files after a yes and names the trunks to delete by hand', async () => {
    installPhone();
    writePhoneConfig({ trunkId: undefined });
    writeRuntimeFile(readPhoneConfig());
    rmSync(versionDir(), { recursive: true, force: true });
    io = new FakeIo(['yes'], () => ok(''));
    expect(await run('remove')).toBe(1);
    expect(io.asked).toContain('Delete the phone files anyway? (yes/no)');
    expect(allText()).toContain('omc-phone-twilio');
    expect(allText()).not.toContain('omc phone setup');
    expect(allText()).not.toContain('The settings are kept');
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it.each(['no', ''])(
    'an unfinished install whose trunks cannot be removed keeps its files when the answer is %j',
    async (answer) => {
      installPhone();
      writePhoneConfig({ trunkId: undefined });
      writeRuntimeFile(readPhoneConfig());
      io = new FakeIo([answer], (args) =>
        args[1]?.includes('twilio_trunk.remove') ? { code: 1, stdout: '', stderr: 'LiveKit refused' } : ok(''),
      );
      expect(await run('remove')).toBe(1);
      expect(io.asked).toContain('Delete the phone files anyway? (yes/no)');
      expect(allText()).toContain('Removing the trunks failed');
      expect(allText()).toContain('The settings are kept');
      expect(allText()).not.toContain('The phone files are deleted');
      expect(existsSync(phonePaths().secretsFile)).toBe(true);
      expect(existsSync(phonePaths().runtimeFile)).toBe(true);
      expect(readFileSync(callsConfigPath(), 'utf8')).toContain('accountId');
    },
  );

  it('an unfinished install whose trunks cannot be removed deletes its files after a yes, and exits 1', async () => {
    installPhone();
    writePhoneConfig({ trunkId: undefined });
    writeRuntimeFile(readPhoneConfig());
    io = new FakeIo(['yes'], (args) =>
      args[1]?.includes('twilio_trunk.remove') ? { code: 1, stdout: '', stderr: 'LiveKit refused' } : ok(''),
    );
    expect(await run('remove')).toBe(1);
    expect(io.asked).toContain('Delete the phone files anyway? (yes/no)');
    expect(allText()).toContain('omc-phone-twilio');
    expect(allText()).toContain('The phone files are deleted');
    expect(existsSync(phonePaths().root)).toBe(false);
  });

  it('keeps an unfinished install when no Twilio Auth Token is given, so a later remove can ask again', async () => {
    installPhone();
    writePhoneConfig({ trunkId: undefined });
    writeRuntimeFile(readPhoneConfig());
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    io = new FakeIo([''], () => ok(''));
    expect(await run('remove')).toBe(1);
    expect(io.commands.some((command) => command.args[1]?.includes('twilio_trunk.remove'))).toBe(false);
    expect(allText()).toContain('The settings are kept');
    expect(existsSync(phonePaths().root)).toBe(true);
  });

  it('deletes nothing while another live process holds the lock on calls.json, and a later remove finishes the job', async () => {
    installPhone();
    io = new FakeIo([], () => ok(''));
    const lock = lockPathFor(callsConfigPath());
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      // The lock names another live pid, so it is not this process's lock and must not be taken over.
      writeFileSync(lock, JSON.stringify({ pid: other.pid, timestamp: Date.now() }));
      expect(await run('remove')).toBe(1);
      expect(allText()).toContain('Deleting the files failed');
      expect(existsSync(phonePaths().root)).toBe(true);
      expect(existsSync(phonePaths().bridgeDir)).toBe(true);
      expect(readFileSync(callsConfigPath(), 'utf8')).toContain('accountId');
    } finally {
      other.kill('SIGKILL');
    }

    rmSync(lock, { force: true });
    expect(await run('remove')).toBe(0);
    expect(existsSync(phonePaths().root)).toBe(false);
    expect(JSON.parse(readFileSync(callsConfigPath(), 'utf8'))).toEqual({ defaultMode: 'classic', port: 8080 });
  });
});

let trial: SessionDriver;

beforeEach(() => {
  trial = fakeDriver();
});

/** Runs `omc phone <args>` with the fake driver of the session and of the trial, and returns the exit code it set. */
async function runPhone(...args: string[]): Promise<number> {
  process.exitCode = undefined;
  await phoneCommand({ driver, io, trialDriver: trial }).parseAsync(args, { from: 'user' });
  return process.exitCode ?? 0;
}

/** Writes the prompt file of a test and returns its path. */
function writePrompt(): string {
  const file = join(root, 'prompt.txt');
  writeFileSync(file, PROMPT_TEXT);
  return file;
}

/** The Twilio calls, the receiver and the probe of the missed call, as fakes. */
function fakeMissedDeps() {
  return {
    twilio: {
      find: vi.fn(async () => ({ sid: NUMBER_SID, voiceUrl: OLD_VOICE_URL, voiceMethod: 'GET', trunkSid: '', appManaged: false })),
      update: vi.fn(async () => undefined),
    },
    receiver: {
      running: vi.fn(() => false),
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    },
    probe: vi.fn(async () => undefined),
  };
}

/** The Twilio calls and the LiveKit step of the incoming calls, as fakes. */
function fakeIncomingDeps() {
  return {
    twilio: {
      number: vi.fn(
        async (): Promise<{ sid: string; trunkSid: string; appManaged: boolean } | null> => ({
          sid: NUMBER_SID,
          trunkSid: '',
          appManaged: false,
        }),
      ),
      trunk: vi.fn(async (): Promise<string | null> => TRUNK_SID),
      trunkExists: vi.fn(async () => true),
      attach: vi.fn(async () => undefined),
      detach: vi.fn(async () => undefined),
      route: vi.fn(async () => undefined),
      unroute: vi.fn(async () => undefined),
    },
    livekit: {
      ensure: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    },
  };
}

/** The turn records of calls/turns.jsonl, one JSON object per line. */
function writeTurns(records: object[]): void {
  mkdirSync(dirname(phonePaths().turnsFile), { recursive: true, mode: 0o700 });
  writeFileSync(phonePaths().turnsFile, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
}

describe('omc phone: the new commands need the switch', () => {
  const gated: Array<[string, () => string[]]> = [
    ['try', () => ['try']],
    ['prompt', () => ['prompt', '--session', SESSION_ID, '--body-file', writePrompt()]],
    ['missed-call on', () => ['missed-call', 'on', PUBLIC_URL]],
    ['incoming-call on', () => ['incoming-call', 'on']],
    ['livekit install', () => ['livekit', 'install']],
    ['livekit start', () => ['livekit', 'start']],
    ['call-note on', () => ['call-note', 'on']],
  ];

  it.each(gated)('%s refuses without OMC_PHONE=1 with exit 3 and the next step, and starts nothing', async (_name, args) => {
    delete process.env.OMC_PHONE;
    expect(await runPhone(...args())).toBe(3);
    expect(errors.join('\n')).toContain('OMC_PHONE=1');
    expect(startVoice).not.toHaveBeenCalled();
    expect(runTrial).not.toHaveBeenCalled();
    expect(registerSession).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(missedCallDeps).not.toHaveBeenCalled();
    expect(incomingCallDeps).not.toHaveBeenCalled();
    expect(installLivekit).not.toHaveBeenCalled();
    expect(startLivekit).not.toHaveBeenCalled();
    expect(existsSync(callsConfigPath())).toBe(false);
  });

  it.each([
    ['missed-call off', ['missed-call', 'off']],
    ['livekit stop', ['livekit', 'stop']],
    ['livekit remove', ['livekit', 'remove']],
    ['call-note off', ['call-note', 'off']],
  ])('%s works without the switch and starts nothing', async (_name, args) => {
    delete process.env.OMC_PHONE;
    vi.mocked(missedCallDeps).mockReturnValue(fakeMissedDeps());
    expect(await runPhone(...args)).toBe(0);
    expect(startVoice).not.toHaveBeenCalled();
    expect(startLivekit).not.toHaveBeenCalled();
    expect(runTrial).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
  });
});

describe('omc phone try', () => {
  it('runs the trial with the trial driver and prints its summary', async () => {
    expect(await runPhone('try')).toBe(0);
    expect(runTrial).toHaveBeenCalledWith(trial, {});
    expect(logs).toContain('Turns: 2');
    expect(logs).toContain('Silence median: 900 ms');
    expect(logs).toContain('Silence p90: 1200 ms');
  });

  it('passes the questions file as an absolute path', async () => {
    const questions = join(root, 'questions.txt');
    writeFileSync(questions, 'How are you?\n');
    expect(await runPhone('try', '--questions', questions)).toBe(0);
    expect(runTrial).toHaveBeenCalledWith(trial, { questions });
  });

  it('refuses a questions file that does not exist, with exit 3, and runs no trial', async () => {
    expect(await runPhone('try', '--questions', join(root, 'missing.txt'))).toBe(3);
    expect(errors.join('\n')).toContain('The questions file does not exist');
    expect(runTrial).not.toHaveBeenCalled();
  });

  it('refuses with exit 3 and the next step the trial gives', async () => {
    vi.mocked(runTrial).mockResolvedValueOnce({
      ok: false,
      reason: 'keys_missing',
      hint: 'Missing settings: FISH_API_KEY. Run omc phone setup.',
    });
    expect(await runPhone('try')).toBe(3);
    expect(errors.join('\n')).toContain('omc phone setup');
  });

  it('prints no keys and no owner number', async () => {
    installPhone();
    await runPhone('try');
    const text = allText();
    for (const value of [...SECRET_VALUES, OWNER]) expect(text).not.toContain(value);
  });
});

describe('omc phone prompt', () => {
  it('sends the file content, waits for the turn after the send, and prints one JSON line', async () => {
    const body = writePrompt();
    expect(await runPhone('prompt', '--session', SESSION_ID, '--body-file', body, '--wait-ms', '60000')).toBe(0);
    expect(registerSession).toHaveBeenCalledWith({ session_id: SESSION_ID }, expect.anything());
    expect(sendPrompt).toHaveBeenCalledWith({ session: SESSION_ID, prompt: PROMPT_TEXT }, expect.anything());
    expect(waitTurn).toHaveBeenCalledWith({ session: SESSION_ID }, expect.anything(), 7, 60000);
    expect(JSON.parse(logs[logs.length - 1])).toEqual({ state: 'done', turn: '8', text: 'Done.' });
  });

  it('reports a busy session as failed, with exit 0, and waits for nothing', async () => {
    vi.mocked(sendPrompt).mockImplementationOnce(() => {
      throw new CoordinatorError('session_busy', 'the session is working');
    });
    expect(await runPhone('prompt', '--session', SESSION_ID, '--body-file', writePrompt())).toBe(0);
    expect(JSON.parse(logs[logs.length - 1])).toEqual({ state: 'failed', turn: null, text: '' });
    expect(waitTurn).not.toHaveBeenCalled();
  });

  it('takes --turn and sends nothing', async () => {
    expect(await runPhone('prompt', '--session', SESSION_ID, '--turn', '12')).toBe(0);
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(waitTurn).toHaveBeenCalledWith({ session: SESSION_ID }, expect.anything(), 12, 900000);
  });

  it('exits 1 for a body file together with a turn, and for no session', async () => {
    expect(await runPhone('prompt', '--session', SESSION_ID, '--body-file', writePrompt(), '--turn', '3')).toBe(1);
    expect(await runPhone('prompt', '--body-file', writePrompt())).toBe(1);
    expect(errors.join('\n')).toContain('--session');
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it('exits 1 and sends nothing when the body file does not exist', async () => {
    expect(await runPhone('prompt', '--session', SESSION_ID, '--body-file', join(root, 'missing.txt'))).toBe(1);
    expect(registerSession).not.toHaveBeenCalled();
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it('prints no keys and no owner number', async () => {
    installPhone();
    await runPhone('prompt', '--session', SESSION_ID, '--body-file', writePrompt());
    const text = allText();
    for (const value of [...SECRET_VALUES, OWNER]) expect(text).not.toContain(value);
  });
});

describe('omc phone missed-call', () => {
  let deps: ReturnType<typeof fakeMissedDeps>;

  beforeEach(() => {
    installPhone();
    deps = fakeMissedDeps();
    vi.mocked(missedCallDeps).mockReturnValue(deps);
  });

  it('turns the missed call on: the receiver starts, the address is checked, and the number points at the receiver', async () => {
    expect(await runPhone('missed-call', 'on', PUBLIC_URL)).toBe(0);
    expect(deps.receiver.start).toHaveBeenCalledTimes(1);
    expect(deps.probe).toHaveBeenCalledWith(PUBLIC_URL, STRANGER);
    expect(deps.twilio.update).toHaveBeenCalledWith(NUMBER_SID, { url: `${PUBLIC_URL}/voice/twilio`, method: 'POST' });
    expect(readPhoneConfig().missedCall).toBe(true);
  });

  it('turns it off again: the number gets its saved settings back, and the receiver stops', async () => {
    expect(await runPhone('missed-call', 'on', PUBLIC_URL)).toBe(0);
    expect(await runPhone('missed-call', 'off')).toBe(0);
    expect(deps.twilio.update).toHaveBeenLastCalledWith(NUMBER_SID, { url: OLD_VOICE_URL, method: 'GET' });
    expect(deps.receiver.stop).toHaveBeenCalledTimes(1);
    expect(readPhoneConfig().missedCall).toBe(false);
  });

  it('refuses an address that is not https, with exit 3, and changes nothing', async () => {
    expect(await runPhone('missed-call', 'on', 'http://phone.test.invalid')).toBe(3);
    expect(errors.join('\n')).toContain('https://');
    expect(deps.twilio.update).not.toHaveBeenCalled();
    expect(deps.receiver.start).not.toHaveBeenCalled();
  });

  it('refuses a number that a Twilio application answers, with exit 3, before anything starts', async () => {
    deps.twilio.find.mockResolvedValueOnce({ sid: NUMBER_SID, voiceUrl: OLD_VOICE_URL, voiceMethod: 'GET', trunkSid: '', appManaged: true });
    expect(await runPhone('missed-call', 'on', PUBLIC_URL)).toBe(3);
    expect(deps.receiver.start).not.toHaveBeenCalled();
    expect(deps.twilio.update).not.toHaveBeenCalled();
  });

  it('asks for the Twilio Auth Token when neither the environment nor secrets.env has it, and refuses an empty answer', async () => {
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    expect(await runPhone('missed-call', 'on', PUBLIC_URL)).toBe(3);
    expect(io.asked).toEqual(['Twilio Auth Token']);
    expect(errors.join('\n')).toContain('OMC_TWILIO_AUTH_TOKEN');
    expect(missedCallDeps).not.toHaveBeenCalled();
  });

  it('turns it off with the Twilio Auth Token of secrets.env alone, and asks nothing', async () => {
    expect(await runPhone('missed-call', 'on', PUBLIC_URL)).toBe(0);
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    writeSecrets({ ...readSecrets(), OMC_TWILIO_AUTH_TOKEN: 'twilio-stored-token-0001' });
    vi.mocked(missedCallDeps).mockClear();

    expect(await runPhone('missed-call', 'off')).toBe(0);

    expect(io.asked).toEqual([]);
    expect(missedCallDeps).toHaveBeenCalledWith(expect.anything(), 'twilio-stored-token-0001');
    expect(deps.receiver.stop).toHaveBeenCalledTimes(1);
    expect(allText()).not.toContain('twilio-stored-token-0001');
  });

  it('passes a typed token to the receiver, prints no token, and says it is not stored and that the voice process is needed', async () => {
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    io = new FakeIo(['typed-token-0000000000000001']);

    expect(await runPhone('missed-call', 'on', PUBLIC_URL)).toBe(0);
    expect(io.asked).toEqual(['Twilio Auth Token']);
    expect(vi.mocked(missedCallDeps)).toHaveBeenCalledWith(expect.anything(), 'typed-token-0000000000000001');
    expect(logs.join('\n')).toContain('A token typed here is not stored.');
    expect(logs.join('\n')).toContain('omc phone service install');
    expect(logs.join('\n')).toContain('missed-call off');
    expect(logs.join('\n')).toContain('omc phone start');
    expect(allText()).not.toContain('typed-token-0000000000000001');
  });

  it('shows why the receiver does not run while the missed call is on', async () => {
    writePhoneConfig({ missedCall: true, publicBaseUrl: PUBLIC_URL });
    mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(phonePaths().runDir, 'missed-call-reason'), 'The Twilio Auth Token is not in any source.\n');

    expect(await run('status')).toBe(0);
    expect(logs).toContain('Missed-call receiver: stopped');
    expect(logs).toContain('Missed-call receiver reason: The Twilio Auth Token is not in any source.');
  });

  it('prints no token and no owner number', async () => {
    expect(await runPhone('missed-call', 'on', PUBLIC_URL)).toBe(0);
    expect(await runPhone('missed-call', 'off')).toBe(0);
    const text = allText();
    expect(text).not.toContain('twilio-test-token-0001');
    expect(text).not.toContain(OWNER);
  });
});

describe('omc phone incoming-call', () => {
  let deps: ReturnType<typeof fakeIncomingDeps>;

  beforeEach(() => {
    installPhone();
    installVenv(versionDir());
    writePhoneConfig({ model: 'claude-p', livekitUrl: CLOUD_URL, livekitSipUri: 'vjnxecm0tjk.sip.livekit.cloud' });
    process.env.OMC_PHONE_INCOMING_PIN = '123456';
    deps = fakeIncomingDeps();
    vi.mocked(incomingCallDeps).mockReturnValue(deps);
    vi.mocked(voiceRunning).mockReturnValue(true);
  });

  it('turns the incoming calls on: the LiveKit rule is made, the number is routed and moved, and the voice process restarts', async () => {
    expect(await runPhone('incoming-call', 'on')).toBe(0);
    expect(deps.livekit.ensure).toHaveBeenCalledWith(OWNER, STRANGER);
    expect(deps.twilio.route).toHaveBeenCalledWith(TRUNK_SID, SIP_URL);
    expect(deps.twilio.attach).toHaveBeenCalledWith(TRUNK_SID, NUMBER_SID);
    expect(readPhoneConfig().incomingCall).toBe(true);
    expect(JSON.parse(readFileSync(phonePaths().runtimeFile, 'utf8'))).toMatchObject({ incomingCall: true });
    expect(stopVoice).toHaveBeenCalledTimes(1);
    expect(startVoice).toHaveBeenCalledTimes(1);
    expect(vi.mocked(stopVoice).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(startVoice).mock.invocationCallOrder[0]);
  });

  /** Runs the real LiveKit step of `on` with the fake Twilio calls. Its venv Python records the LiveKit pair and runtime.json it gets. */
  async function recordLivekitStep(): Promise<{ pair: () => string; runtime: () => unknown }> {
    const actual = await vi.importActual<typeof import('../../../phone/incoming-call.js')>('../../../phone/incoming-call.js');
    vi.mocked(incomingCallDeps).mockImplementation((accountSid, token, python, dir) => ({
      ...deps,
      livekit: actual.incomingCallDeps(accountSid, token, python, dir).livekit,
    }));
    const pairFile = join(root, 'livekit-pair.txt');
    const runtimeCopy = join(root, 'livekit-runtime.json');
    writeFileSync(
      venvPythonOf(versionDir()),
      `#!/bin/sh\nprintf '%s %s\\n' "$LIVEKIT_API_KEY" "$LIVEKIT_API_SECRET" > '${pairFile}'\ncp "$OMC_PHONE_RUNTIME" '${runtimeCopy}'\n`,
    );
    // writeFileSync keeps the mode of the file it overwrites, and installVenv made this one without the execute bit.
    chmodSync(venvPythonOf(versionDir()), 0o700);
    return {
      pair: () => readFileSync(pairFile, 'utf8'),
      runtime: () => JSON.parse(readFileSync(runtimeCopy, 'utf8')) as unknown,
    };
  }

  it.skipIf(process.platform === 'win32')('gives the LiveKit step the address of calls.json when runtime.json names another one', async () => {
    // runtime.json names the own server, whose pair is in keys.json; calls.json names LiveKit Cloud, whose pair is in secrets.env.
    writePhoneConfig({ livekitUrl: 'ws://127.0.0.1:7880' });
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(livekitDir(), 'keys.json'), JSON.stringify({ apiKey: 'own-api-key-0001', apiSecret: 'own-api-secret-0001' }), { mode: 0o600 });
    writeRuntimeFile(readPhoneConfig());
    writePhoneConfig({ livekitUrl: CLOUD_URL });
    const step = await recordLivekitStep();

    expect(await runPhone('incoming-call', 'on')).toBe(0);
    expect(step.runtime()).toMatchObject({ livekitUrl: CLOUD_URL });
    expect(step.pair()).toBe('lk-test-key-0001 lk-test-secret-0001\n');
  });

  it.skipIf(process.platform === 'win32')('leaves runtime.json to setup when the phone has no trunk yet', async () => {
    writePhoneConfig({ trunkId: undefined, livekitUrl: 'ws://127.0.0.1:7880' });
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(livekitDir(), 'keys.json'), JSON.stringify({ apiKey: 'own-api-key-0001', apiSecret: 'own-api-secret-0001' }), { mode: 0o600 });
    writeRuntimeFile(readPhoneConfig());
    writePhoneConfig({ livekitUrl: CLOUD_URL });
    const step = await recordLivekitStep();

    expect(await runPhone('incoming-call', 'on')).toBe(0);
    expect(step.runtime()).toMatchObject({ livekitUrl: 'ws://127.0.0.1:7880' });
    expect(step.pair()).toBe('own-api-key-0001 own-api-secret-0001\n');
  });

  it('turns them off: the LiveKit rule goes, the number gets its saved trunk back, and the voice process restarts', async () => {
    writePhoneConfig({ incomingCall: true });
    mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(phonePaths().runDir, 'incoming-call-number.json'), JSON.stringify({ sid: NUMBER_SID, trunkSid: OLD_TRUNK }));
    deps.twilio.number.mockResolvedValueOnce({ sid: NUMBER_SID, trunkSid: TRUNK_SID, appManaged: false });

    expect(await runPhone('incoming-call', 'off')).toBe(0);
    expect(deps.livekit.remove).toHaveBeenCalledTimes(1);
    expect(deps.twilio.unroute).toHaveBeenCalledWith(TRUNK_SID);
    expect(deps.twilio.detach).toHaveBeenCalledWith(TRUNK_SID, NUMBER_SID);
    expect(deps.twilio.attach).toHaveBeenCalledWith(OLD_TRUNK, NUMBER_SID);
    expect(readPhoneConfig().incomingCall).toBe(false);
    expect(JSON.parse(readFileSync(phonePaths().runtimeFile, 'utf8'))).toMatchObject({ incomingCall: false });
    expect(stopVoice).toHaveBeenCalledTimes(1);
    expect(startVoice).toHaveBeenCalledTimes(1);
  });

  it('says on success when the trunk the number had is gone, and does not move the number back to it', async () => {
    writePhoneConfig({ incomingCall: true });
    mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(phonePaths().runDir, 'incoming-call-number.json'), JSON.stringify({ sid: NUMBER_SID, trunkSid: OLD_TRUNK }));
    deps.twilio.number.mockResolvedValueOnce({ sid: NUMBER_SID, trunkSid: TRUNK_SID, appManaged: false });
    deps.twilio.trunkExists.mockResolvedValueOnce(false);

    expect(await runPhone('incoming-call', 'off')).toBe(0);
    expect(deps.twilio.attach).not.toHaveBeenCalledWith(OLD_TRUNK, NUMBER_SID);
    expect(logs.join('\n')).toContain('The incoming calls are off. The trunk the number was on before the incoming calls is no longer in Twilio');
  });

  it('refuses the on without the PIN, with exit 3, before anything changes', async () => {
    delete process.env.OMC_PHONE_INCOMING_PIN;
    expect(await runPhone('incoming-call', 'on')).toBe(3);
    expect(errors.join('\n')).toContain('OMC_PHONE_INCOMING_PIN');
    expect(deps.twilio.number).not.toHaveBeenCalled();
    expect(deps.livekit.ensure).not.toHaveBeenCalled();
    expect(readPhoneConfig().incomingCall).toBe(false);
  });

  it('writes the setting and starts nothing when the voice process does not run', async () => {
    vi.mocked(voiceRunning).mockReturnValue(false);
    expect(await runPhone('incoming-call', 'on')).toBe(0);
    expect(stopVoice).not.toHaveBeenCalled();
    expect(startVoice).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(phonePaths().runtimeFile, 'utf8'))).toMatchObject({ incomingCall: true });
    expect(logs.join('\n')).toContain('omc phone start');
  });

  it('refuses the on while the missed call is on, with exit 3, and changes nothing', async () => {
    writePhoneConfig({ missedCall: true });
    expect(await runPhone('incoming-call', 'on')).toBe(3);
    expect(errors.join('\n')).toContain('The missed call is on');
    expect(deps.twilio.number).not.toHaveBeenCalled();
    expect(deps.livekit.ensure).not.toHaveBeenCalled();
    expect(readPhoneConfig().incomingCall).toBe(false);
    expect(stopVoice).not.toHaveBeenCalled();
  });

  it('refuses the on and leaves runtime.json as it is, when calls.json names another LiveKit address', async () => {
    writeRuntimeFile(readPhoneConfig());
    const before = readFileSync(phonePaths().runtimeFile, 'utf8');
    writePhoneConfig({ missedCall: true, livekitUrl: 'ws://127.0.0.1:7880' });
    expect(await runPhone('incoming-call', 'on')).toBe(3);
    expect(errors.join('\n')).toContain('The missed call is on');
    expect(readFileSync(phonePaths().runtimeFile, 'utf8')).toBe(before);
    expect(deps.livekit.ensure).not.toHaveBeenCalled();
  });

  it('refuses the on with the agent model, with exit 3, and names the direct model', async () => {
    writePhoneConfig({ model: 'agent' });
    expect(await runPhone('incoming-call', 'on')).toBe(3);
    expect(errors.join('\n')).toContain('Choose a direct model first.');
    expect(deps.twilio.number).not.toHaveBeenCalled();
    expect(stopVoice).not.toHaveBeenCalled();
  });

  it('refuses the off while a call is in progress, with exit 3, and changes nothing', async () => {
    writePhoneConfig({ incomingCall: true });
    vi.mocked(callActive).mockReturnValue(true);

    expect(await runPhone('incoming-call', 'off')).toBe(3);
    expect(errors.join('\n')).toContain('A call is in progress.');
    expect(incomingCallDeps).not.toHaveBeenCalled();
    expect(readPhoneConfig().incomingCall).toBe(true);
    expect(stopVoice).not.toHaveBeenCalled();
  });

  /** callActive reads the bridge files, as the voice process does; the stub above would hide the incoming call's file. */
  async function readBridgeFiles(): Promise<void> {
    const actual = await vi.importActual<typeof import('../../../phone/process.js')>('../../../phone/process.js');
    vi.mocked(callActive).mockImplementation(actual.callActive);
  }

  it('refuses the off while an incoming call is in progress, with exit 3, and changes nothing', async () => {
    writePhoneConfig({ incomingCall: true });
    await readBridgeFiles();
    writeFileSync(join(phonePaths().bridgeDir, 'incoming-call'), String(process.pid));

    expect(await runPhone('incoming-call', 'off')).toBe(3);
    expect(errors.join('\n')).toContain('A call is in progress.');
    expect(incomingCallDeps).not.toHaveBeenCalled();
    expect(readPhoneConfig().incomingCall).toBe(true);
    expect(stopVoice).not.toHaveBeenCalled();
  });

  it('status says a call is in progress while an incoming call runs', async () => {
    await readBridgeFiles();
    writeFileSync(join(phonePaths().bridgeDir, 'incoming-call'), String(process.pid));

    expect(await runPhone('status')).toBe(0);
    expect(logs).toContain('Call: in progress');
  });

  it('refuses while a call is in progress, before any change, and does not restart the voice process', async () => {
    vi.mocked(callActive).mockReturnValue(true);
    expect(await runPhone('incoming-call', 'on')).toBe(3);
    expect(errors.join('\n')).toContain('A call is in progress.');
    expect(incomingCallDeps).not.toHaveBeenCalled();
    expect(readPhoneConfig().incomingCall).toBe(false);
    expect(stopVoice).not.toHaveBeenCalled();
    expect(startVoice).not.toHaveBeenCalled();
  });

  it('refuses with exit 3 when Twilio does not find the number, and keeps the voice process', async () => {
    deps.twilio.number.mockRejectedValueOnce(new Error('the number is not in this Twilio account'));
    expect(await runPhone('incoming-call', 'on')).toBe(3);
    expect(errors.join('\n')).toContain('The Twilio number could not be read');
    expect(deps.livekit.ensure).not.toHaveBeenCalled();
    expect(stopVoice).not.toHaveBeenCalled();
  });

  it('asks for the Twilio Auth Token, and refuses the on with exit 3 when none is given', async () => {
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    expect(await runPhone('incoming-call', 'on')).toBe(3);
    expect(io.asked).toEqual(['Twilio Auth Token']);
    expect(errors.join('\n')).toContain('OMC_TWILIO_AUTH_TOKEN');
    expect(incomingCallDeps).not.toHaveBeenCalled();
  });

  it('names a restart that failed, with exit 1, and keeps the setting', async () => {
    vi.mocked(startVoice).mockRejectedValueOnce(new Error('The voice process did not register with LiveKit; its log is x.'));
    expect(await runPhone('incoming-call', 'on')).toBe(1);
    expect(errors.join('\n')).toContain('The voice process did not restart');
    expect(errors.join('\n')).toContain('omc phone start');
    expect(readPhoneConfig().incomingCall).toBe(true);
  });

  it('off without the Twilio Auth Token exits 1 and changes nothing', async () => {
    writePhoneConfig({ incomingCall: true });
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    expect(await runPhone('incoming-call', 'off')).toBe(1);
    expect(deps.livekit.remove).not.toHaveBeenCalled();
    expect(readPhoneConfig().incomingCall).toBe(true);
  });

  it('off works without the switch while the voice process is stopped, and starts nothing', async () => {
    writePhoneConfig({ incomingCall: true });
    delete process.env.OMC_PHONE;
    vi.mocked(voiceRunning).mockReturnValue(false);
    expect(await runPhone('incoming-call', 'off')).toBe(0);
    expect(readPhoneConfig().incomingCall).toBe(false);
    expect(startVoice).not.toHaveBeenCalled();
  });

  it('off refuses without the switch while the voice process runs, and changes nothing', async () => {
    writePhoneConfig({ incomingCall: true });
    delete process.env.OMC_PHONE;
    expect(await runPhone('incoming-call', 'off')).toBe(3);
    expect(errors.join('\n')).toContain('OMC_PHONE=1');
    expect(incomingCallDeps).not.toHaveBeenCalled();
    expect(readPhoneConfig().incomingCall).toBe(true);
    expect(stopVoice).not.toHaveBeenCalled();
  });

  it('shows the incoming calls next to the missed call in status', async () => {
    writePhoneConfig({ incomingCall: true });
    expect(await runPhone('status')).toBe(0);
    expect(logs).toContain('Missed call: off');
    expect(logs).toContain('Incoming calls: on');
    expect(allText()).not.toContain(OWNER);
  });
});

describe('omc phone livekit', () => {
  it('install prints the firewall rules as text and starts nothing', async () => {
    expect(await runPhone('livekit', 'install')).toBe(0);
    expect(logs.join('\n')).toContain(FIREWALL_TEXT);
    expect(startLivekit).not.toHaveBeenCalled();
  });

  it('install refused for a busy port exits 3 with the message', async () => {
    vi.mocked(installLivekit).mockResolvedValueOnce({ ok: false, message: 'Port 5060 (tcp) is in use. Free the port, then install again.' });
    expect(await runPhone('livekit', 'install')).toBe(3);
    expect(errors.join('\n')).toContain('Port 5060 (tcp) is in use');
  });

  it('start runs the containers, and a refusal exits 3 with its message', async () => {
    expect(await runPhone('livekit', 'start')).toBe(0);
    expect(startLivekit).toHaveBeenCalledTimes(1);
    vi.mocked(startLivekit).mockResolvedValueOnce({ ok: false, message: 'LiveKit is not installed. Install it first.' });
    expect(await runPhone('livekit', 'start')).toBe(3);
    expect(errors.join('\n')).toContain('Install it first');
  });

  it('stop and remove work without the switch and start nothing', async () => {
    delete process.env.OMC_PHONE;
    expect(await runPhone('livekit', 'stop')).toBe(0);
    expect(await runPhone('livekit', 'remove')).toBe(0);
    expect(stopLivekit).toHaveBeenCalledTimes(1);
    expect(removeLivekit).toHaveBeenCalledTimes(1);
    expect(startLivekit).not.toHaveBeenCalled();
  });

  it('status shows the containers and the SIP warning', async () => {
    installPhone();
    vi.mocked(livekitStatus).mockResolvedValueOnce(LIVEKIT_ON);
    expect(await runPhone('status')).toBe(0);
    expect(logs).toContain('LiveKit: installed');
    expect(logs).toContain('LiveKit containers: livekit running, sip stopped, redis running');
    expect(logs).toContain('SIP port 5060: open');
    expect(logs).toContain(LIVEKIT_ON.warnings[0]);
  });
});

describe('omc phone call-note', () => {
  it('is off by default, and call-note on needs an installed phone', async () => {
    expect(await runPhone('call-note', 'on')).toBe(3);
    expect(errors.join('\n')).toContain('omc phone setup');
    expect(existsSync(callsConfigPath())).toBe(false);
    installPhone();
    expect(readPhoneConfig().callNote).toBe(false);
    expect(await runPhone('call-note', 'on')).toBe(0);
    expect(readPhoneConfig().callNote).toBe(true);
  });

  it('call-note off works without the switch', async () => {
    installPhone();
    writePhoneConfig({ callNote: true });
    delete process.env.OMC_PHONE;
    expect(await runPhone('call-note', 'off')).toBe(0);
    expect(readPhoneConfig().callNote).toBe(false);
  });

  it('writes a note of the call when the supervisor stops, and keeps the words out unless storeText is on', async () => {
    installPhone();
    writePhoneConfig({ callNote: true });
    writeTurns([{ call: 'call-a', end_of_speech: 1_700_000_000.5, first_sound: 1_700_000_002, heard: 'Hello there', answer: 'Hi' }]);
    expect(await runPhone('supervise')).toBe(0);
    const note = join(phonePaths().root, 'calls', 'notes', 'call-a.md');
    expect(existsSync(note)).toBe(true);
    expect(readFileSync(note, 'utf8')).not.toContain('Hello there');
  });

  it('writes no note while callNote is off', async () => {
    installPhone();
    writeTurns([{ call: 'call-a', end_of_speech: 1_700_000_000.5, first_sound: 1_700_000_002, heard: 'Hello', answer: 'Hi' }]);
    expect(await runPhone('supervise')).toBe(0);
    expect(existsSync(join(phonePaths().root, 'calls', 'notes', 'call-a.md'))).toBe(false);
  });

  it('writes no note while a call is in progress', async () => {
    installPhone();
    writePhoneConfig({ callNote: true });
    writeTurns([{ call: 'call-a', end_of_speech: 1_700_000_000.5, first_sound: 1_700_000_002, heard: 'Hello', answer: 'Hi' }]);
    vi.mocked(callActive).mockReturnValue(true);
    expect(await runPhone('supervise')).toBe(0);
    expect(existsSync(join(phonePaths().root, 'calls', 'notes', 'call-a.md'))).toBe(false);
  });
});

describe('omc phone status: the new lines', () => {
  it('shows the missed call, the call notes and LiveKit, with no numbers and no keys', async () => {
    installPhone();
    writePhoneConfig({ missedCall: true });
    expect(await runPhone('status')).toBe(0);
    expect(logs).toContain('Missed call: on');
    expect(logs).toContain('Missed-call receiver: stopped');
    expect(logs).toContain('Call notes: off');
    expect(logs).toContain('LiveKit: not installed');
    const text = allText();
    for (const value of [...SECRET_VALUES, OWNER, STRANGER]) expect(text).not.toContain(value);
  });
});

/** The command paths of the command tree a user types, from the top level down. Hidden commands are left out. */
const HIDDEN_COMMANDS = ['supervise'];

function visiblePaths(command: Command, prefix: string[] = []): string[] {
  return command.commands
    .filter((item) => !HIDDEN_COMMANDS.includes(item.name()))
    .flatMap((item) => {
      const path = [...prefix, item.name()];
      return item.commands.length > 0 ? visiblePaths(item, path) : [path.join(' ')];
    });
}

/** A systemctl and loginctl stand-in for the phone unit: systemctl calls are logged, and FAKE_ACTIVE answers is-active. */
const PHONE_SYSTEMCTL = [
  '#!/bin/sh',
  'echo "systemctl $*" >> "$FAKE_SYSTEMCTL_LOG"',
  'case "$*" in',
  '  *is-active*) echo "$FAKE_ACTIVE"; [ "$FAKE_ACTIVE" = active ]; exit $? ;;',
  '  *is-enabled*) echo enabled; exit 0 ;;',
  'esac',
  'exit 0',
].join('\n');
const FAKE_LOGINCTL = ['#!/bin/sh', 'echo "$FAKE_LINGER"', 'exit 0'].join('\n');

describe('omc phone service', () => {
  let systemctlLog: string;
  let savedPlatform: PropertyDescriptor | undefined;

  const systemctlLines = (): string[] =>
    existsSync(systemctlLog) ? readFileSync(systemctlLog, 'utf8').trim().split('\n') : [];

  beforeEach(() => {
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    for (const [name, body] of [
      ['systemctl', PHONE_SYSTEMCTL],
      ['loginctl', FAKE_LOGINCTL],
    ]) {
      const path = join(bin, name);
      writeFileSync(path, `${body}\n`);
      chmodSync(path, 0o755);
    }
    systemctlLog = join(root, 'systemctl.log');
    process.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
    process.env.FAKE_SYSTEMCTL_LOG = systemctlLog;
    process.env.FAKE_ACTIVE = 'inactive';
    process.env.FAKE_LINGER = 'no';
    savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  });

  afterEach(() => {
    if (savedPlatform !== undefined) Object.defineProperty(process, 'platform', savedPlatform);
  });

  it('install needs OMC_PHONE=1 and writes nothing', async () => {
    installPhone();
    delete process.env.OMC_PHONE;

    expect(await run('service', 'install')).toBe(1);

    expect(errors.join('\n')).toContain('OMC_PHONE=1');
    expect(existsSync(phoneUnitPath())).toBe(false);
    expect(systemctlLines()).toEqual([]);
  });

  it('uninstall and status work without the switch', async () => {
    delete process.env.OMC_PHONE;

    expect(await run('service', 'status')).toBe(0);
    expect(logs.join('\n')).toContain('not installed');
    expect(await run('service', 'uninstall')).toBe(0);
    expect(systemctlLines()).toEqual([]);
  });

  it('install writes and starts the unit, and names the loginctl command when lingering is off', async () => {
    installPhone();

    expect(await run('service', 'install')).toBe(0);

    expect(existsSync(phoneUnitPath())).toBe(true);
    expect(systemctlLines()).toEqual([
      'systemctl --user daemon-reload',
      'systemctl --user enable omc-phone.service',
      'systemctl --user start omc-phone.service',
    ]);
    expect(logs.join('\n')).toContain(`loginctl enable-linger ${userInfo().username}`);
  });

  it('install names no loginctl command when lingering is on', async () => {
    installPhone();
    process.env.FAKE_LINGER = 'yes';

    expect(await run('service', 'install')).toBe(0);

    expect(logs.join('\n')).not.toContain('enable-linger');
  });

  it('install prints the warning when incoming calls are on and secrets.env has no PIN, and still exits 0', async () => {
    installPhone();
    writePhoneConfig({ incomingCall: true });

    expect(await run('service', 'install')).toBe(0);

    expect(errors.join('\n')).toContain('Warning: The phone service reads OMC_PHONE_INCOMING_PIN only from secrets.env of the phone');
  });

  it('install prints no warning when incoming calls are on and secrets.env holds a valid PIN', async () => {
    installPhone();
    writePhoneConfig({ incomingCall: true });
    writeSecrets({ ...readSecrets(), OMC_PHONE_INCOMING_PIN: '482917' });

    expect(await run('service', 'install')).toBe(0);

    expect(errors.join('\n')).not.toContain('Warning:');
  });

  it('install refuses while omc phone start runs a voice process, and writes nothing', async () => {
    installPhone();
    vi.mocked(voiceRunning).mockReturnValue(true);

    expect(await run('service', 'install')).toBe(1);

    expect(errors.join('\n')).toContain('omc phone stop');
    expect(existsSync(phoneUnitPath())).toBe(false);
    expect(systemctlLines()).toEqual([]);
  });

  it('install refuses when the phone is not installed', async () => {
    expect(await run('service', 'install')).toBe(1);

    expect(errors.join('\n')).toContain('omc phone setup');
    expect(existsSync(phoneUnitPath())).toBe(false);
  });

  it('status names a unit whose program is gone, and asks for install again', async () => {
    const gone = join(root, 'gone', 'cli.js');
    mkdirSync(dirname(phoneUnitPath()), { recursive: true });
    writeFileSync(phoneUnitPath(), `# Installed by omc service\n[Service]\nExecStart=${process.execPath} ${gone} phone supervise\n`);

    expect(await run('service', 'status')).toBe(0);

    expect(logs.join('\n')).toContain(`The program in the unit does not exist: ${gone}. Run omc phone service install again.`);
  });

  it.each(['darwin', 'win32'] as const)('on %s refuses every service command and names omc phone start', async (platform) => {
    installPhone();
    Object.defineProperty(process, 'platform', { ...savedPlatform, value: platform });

    expect(await run('service', 'install')).toBe(1);
    expect(await run('service', 'status')).toBe(1);
    expect(await run('service', 'uninstall')).toBe(1);

    expect(errors.join('\n')).toContain('omc phone start');
    expect(existsSync(phoneUnitPath())).toBe(false);
    expect(systemctlLines()).toEqual([]);
  });
});

describe('omc phone supervise', () => {
  it('records its own pid, as start does for the supervisor it spawns', async () => {
    installPhone();

    expect(await run('supervise')).toBe(0);

    expect(JSON.parse(readFileSync(phonePaths().pidFile, 'utf8'))).toMatchObject({ pid: process.pid });
  });
});

/** The command paths that the docs name as `omc phone <command>`; a parent command takes its subcommand after it. */
function documentedPaths(text: string, parents: readonly string[]): string[] {
  return [...text.matchAll(/omc phone ([a-z][a-z-]*)((?: [a-z][a-z-]*)?)/g)].map(([, first, rest]) =>
    parents.includes(first) ? `${first} ${rest.trim()}` : first,
  );
}

describe('omc phone: the command list in docs/PHONE.md', () => {
  const docs = readFileSync(join(import.meta.dirname, '../../../../docs/PHONE.md'), 'utf8');
  const tree = phoneCommand({ driver: fakeDriver(), io: new FakeIo() });
  const leaves = visiblePaths(tree);
  const parents = tree.commands.filter((item) => item.commands.length > 0).map((item) => item.name());

  it.each(leaves)('documents `omc phone %s`', (leaf) => {
    expect(docs).toContain(`omc phone ${leaf}`);
  });

  it('names no command that the command tree does not have', () => {
    const known = new Set(leaves);
    expect(documentedPaths(docs, parents).filter((path) => !known.has(path))).toEqual([]);
  });

  it('does not document the hidden supervise command', () => {
    expect(docs).not.toContain('omc phone supervise');
  });
});
