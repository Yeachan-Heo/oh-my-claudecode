/**
 * `omc phone`: the switch, the exit codes, the status and latency output, and remove. The voice process, the call and
 * the session are fakes; the state lives in a temporary directory. Numbers are made up, and no test reaches the network
 * or a real claude.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lockPathFor } from '../../../lib/file-lock.js';
import { callsConfigPath } from '../../../voice/calls/config.js';
import { placeCall, type CallResult } from '../../../phone/call.js';
import { readPhoneConfig, writePhoneConfig } from '../../../phone/config.js';
import { getRuntimePackageVersion } from '../../../lib/version.js';
import { phonePaths } from '../../../phone/paths.js';
import { callActive, startVoice, stopVoice, venvPythonOf, voiceRunning, voiceVersionDir } from '../../../phone/process.js';
import { writeRuntimeFile, type CommandResult, type RunCommand } from '../../../phone/python-env.js';
import type { SessionDriver } from '../../../phone/session-driver.js';
import { writeSecrets } from '../../../phone/secrets.js';
import type { SetupIo } from '../../../phone/setup.js';
import { runVoiceSupervisor } from '../../../phone/supervisor.js';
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
const ENV_KEYS = ['OMC_HOME', 'OMC_PHONE', 'CLAUDE_CONFIG_DIR', 'XDG_RUNTIME_DIR', 'OMC_TWILIO_AUTH_TOKEN', 'CLAUDECODE', 'CLAUDE_PID'] as const;

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' });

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
  it('has the six commands, and supervise is hidden from the help', () => {
    const command = phoneCommand({ driver, io });
    expect(command.commands.map((item) => item.name())).toEqual(['setup', 'start', 'stop', 'status', 'call', 'remove', 'supervise']);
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

describe('omc phone supervise', () => {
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

  it('refuses without OMC_PHONE=1 and runs no supervisor', async () => {
    delete process.env.OMC_PHONE;
    expect(await run('supervise')).toBe(1);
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
      expect(phone?.commands.map((command) => command.name())).toEqual(['setup', 'start', 'stop', 'status', 'call', 'remove', 'supervise']);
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
    expect(allText()).toContain('the trunks and the files are deleted');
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
