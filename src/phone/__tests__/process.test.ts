import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import type { RunCommand } from '../python-env.js';
import {
  callActive,
  callDriverContext,
  clearVoiceLeftovers,
  phoneUnitPath,
  serviceStopNote,
  spawnVoiceProcess,
  startVoice,
  stopVoice,
  VOICE_LOG_MAX_BYTES,
  venvPythonOf,
  voiceEnvironment,
  voiceLogPlace,
  voiceReadyPath,
  voiceRunning,
  voiceVersionDir,
} from '../process.js';
import { getProcessStartIdentitySync } from '../../platform/index.js';
import { phonePaths } from '../paths.js';
import { RESTART_DELAY_MS, runVoiceSupervisor, type SessionStatus, superviseVoice, type SupervisorOptions } from '../supervisor.js';
import { INCOMING_PIN_NAME, readSecrets, writeSecrets } from '../secrets.js';
import { readPhoneConfig, writePhoneConfig } from '../config.js';
import type { SessionDriver } from '../session-driver.js';
import { callsConfigPath } from '../../voice/calls/config.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
vi.mock('../../lib/security-config.js', () => ({ isExternalLLMDisabled: vi.fn(() => false) }));

const real = await vi.importActual<typeof import('node:child_process')>('node:child_process');
const SLEEPER = 'setInterval(() => {}, 1000)';
const LIVEKIT_KEY = 'lk-test-key-0001';
const LIVEKIT_SECRET = 'lk-test-secret-0001';
const OPENAI_KEY = 'sk-test-openai-0001';

const ENV_KEYS = [
  'OMC_HOME',
  'XDG_RUNTIME_DIR',
  'CLAUDE_CONFIG_DIR',
  'HOME',
  'USERPROFILE',
  'PATH',
  'FAKE_NODE',
  'FAKE_SYSTEMCTL_LOG',
  'FAKE_UNIT_PID',
  'FAKE_SPAWN_LOG',
  'FAKE_SUPERVISOR',
  'OMC_TWILIO_AUTH_TOKEN',
  'OMC_PHONE_INCOMING_PIN',
] as const;
const saved: Record<string, string | undefined> = {};
let root: string;
/** Every real child a test starts; killed after the test so nothing outlives it. */
const started: ChildProcess[] = [];

/**
 * Makes the next spawn of the phone run `script` in node instead of the real command; the arguments are recorded by spawn.
 * `beforeStart` runs when spawn is called, before the child starts.
 */
function nextSpawnRuns(script: string, beforeStart: () => void = () => {}): void {
  vi.mocked(spawn).mockImplementationOnce(((_command: string, _args: readonly string[], options: SpawnOptions) => {
    beforeStart();
    const child = real.spawn(process.execPath, ['-e', script], options);
    started.push(child);
    return child;
  }) as unknown as typeof spawn);
}

/** A real harmless child that stays alive until it is killed. */
function sleeper(): ChildProcess {
  const child = real.spawn(process.execPath, ['-e', SLEEPER], { stdio: 'ignore' });
  started.push(child);
  return child;
}

/** A supervisor stand-in that registers at once: it writes the voice-ready mark the start waits for, then stays alive. */
function registeringSleeper(): string {
  return `require('node:fs').writeFileSync(${JSON.stringify(voiceReadyPath())}, ''); ${SLEEPER}`;
}

/** A pid of a process that has exited, so nothing owns it. */
async function deadPid(): Promise<number> {
  const child = real.spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid as number;
}

/** The folder of this package's version. */
const ownDir = (): string => phonePaths(getRuntimePackageVersion()).versionDir as string;

/** A version folder with a finished install: a venv Python and the mark, which the tests need not run. */
function installedVersion(version: string): string {
  const dir = phonePaths(version).versionDir as string;
  mkdirSync(join(dir, 'venv', 'bin'), { recursive: true });
  writeFileSync(venvPythonOf(dir), '');
  writeFileSync(join(dir, '.installed'), 'digest\n');
  return dir;
}

/** This package's version, installed. */
function installFixture(): string {
  return installedVersion(getRuntimePackageVersion());
}

function writePidRecord(pid: number, start: string | null, dir: string = ownDir()): void {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  writeFileSync(phonePaths().pidFile, JSON.stringify({ pid, start, dir }));
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  root = mkdtempSync(join(tmpdir(), 'omc-phone-process-'));
  process.env.OMC_HOME = join(root, 'omc');
  process.env.XDG_RUNTIME_DIR = join(root, 'runtime');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  // The phone unit lives under the home directory, so the tests never see the real one.
  process.env.HOME = join(root, 'home');
  process.env.USERPROFILE = join(root, 'home');
  vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
});

afterEach(() => {
  for (const child of started.splice(0)) {
    if (child.pid !== undefined) {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('startVoice', () => {
  it('starts a detached supervisor, keeps the keys out of its arguments, and records its pid', async () => {
    const dir = installFixture();
    writeSecrets({ LIVEKIT_API_KEY: LIVEKIT_KEY, LIVEKIT_API_SECRET: LIVEKIT_SECRET, OPENAI_API_KEY: OPENAI_KEY });
    nextSpawnRuns(registeringSleeper());

    const started = await startVoice({ readySettleMs: 0 });

    expect(started.alreadyRunning).toBe(false);
    const [command, args, options] = vi.mocked(spawn).mock.calls.at(-1) as unknown as [string, string[], SpawnOptions];
    expect(command).toBe(process.execPath);
    expect(options).toMatchObject({ detached: true, cwd: dir });
    expect(args).toEqual([process.argv[1], 'phone', 'supervise']);
    const argsText = JSON.stringify(args);
    for (const secret of [LIVEKIT_KEY, LIVEKIT_SECRET, OPENAI_KEY]) expect(argsText).not.toContain(secret);
    const record = JSON.parse(readFileSync(phonePaths().pidFile, 'utf8'));
    expect(record).toMatchObject({ pid: started.pid, dir });
    expect(voiceRunning()).toBe(true);
  });

  it('writes runtime.json without keys, mode 0600', async () => {
    installFixture();
    writeSecrets({ LIVEKIT_API_KEY: LIVEKIT_KEY, LIVEKIT_API_SECRET: LIVEKIT_SECRET });
    nextSpawnRuns(registeringSleeper());

    await startVoice({ readySettleMs: 0 });

    const file = phonePaths().runtimeFile;
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).not.toContain(LIVEKIT_SECRET);
  });

  it('starts nothing more while the voice process runs', async () => {
    installFixture();
    nextSpawnRuns(registeringSleeper());
    const first = await startVoice({ readySettleMs: 0 });

    const second = await startVoice();

    expect(second).toEqual({ pid: first.pid, alreadyRunning: true });
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  });

  it('ends at once when the supervisor exits before the voice process registers, and records nothing', async () => {
    installFixture();
    nextSpawnRuns('process.exit(3)');
    const began = Date.now();

    await expect(startVoice({ readyWaitMs: 60_000 })).rejects.toThrow('did not register with LiveKit');
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(existsSync(phonePaths().pidFile)).toBe(false);
  });

  it('starts when the voice process registers inside the wait', async () => {
    installFixture();
    const ready = voiceReadyPath();
    nextSpawnRuns(`setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(ready)}, ''), 50); ${SLEEPER}`);

    const result = await startVoice({ readyWaitMs: 5_000, readyPollMs: 10, readySettleMs: 0 });

    expect(result.alreadyRunning).toBe(false);
    expect(voiceRunning()).toBe(true);
  });

  it('fails with the log when the voice process stops inside the settle window after it registered', async () => {
    installFixture();
    nextSpawnRuns(
      `require('node:fs').writeFileSync(${JSON.stringify(voiceReadyPath())}, ''); setTimeout(() => process.exit(3), 100);`,
    );

    await expect(startVoice({ readyWaitMs: 5_000, readyPollMs: 10, readySettleMs: 5_000 })).rejects.toThrow(
      `stopped after it registered with LiveKit; its log is ${join(phonePaths().runDir, 'voice.log')}.`,
    );
    expect(existsSync(phonePaths().pidFile)).toBe(false);
  });

  it('stops the supervisor and fails with the log when the voice process never registers', async () => {
    installFixture();
    nextSpawnRuns(SLEEPER);

    await expect(startVoice({ readyWaitMs: 100, readyPollMs: 10 })).rejects.toThrow(
      `did not register with LiveKit; its log is ${join(phonePaths().runDir, 'voice.log')}.`,
    );
    const child = started.at(-1) as ChildProcess;
    await waitFor(() => child.signalCode !== null);
    expect(child.signalCode).toBe('SIGTERM');
    expect(voiceRunning()).toBe(false);
    expect(existsSync(phonePaths().pidFile)).toBe(false);
  });

  it('does not count a voice-ready mark that an earlier run left', async () => {
    installFixture();
    mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
    writeFileSync(voiceReadyPath(), '');
    nextSpawnRuns(SLEEPER);

    await expect(startVoice({ readyWaitMs: 100, readyPollMs: 10 })).rejects.toThrow('did not register with LiveKit');
    expect(existsSync(voiceReadyPath())).toBe(false);
  });

  it('writes the pid file as soon as the supervisor is spawned, so a stop finds it inside the start window', async () => {
    installFixture();
    nextSpawnRuns(registeringSleeper());

    const starting = startVoice({ readySettleMs: 0 });
    try {
      await waitFor(() => vi.mocked(spawn).mock.calls.length > 0);
      expect(existsSync(phonePaths().pidFile)).toBe(true);
      expect(voiceRunning()).toBe(true);
    } finally {
      await starting;
    }
  });

  it('writes the launcher before a start, also when this version is installed already', async () => {
    installFixture();
    mkdirSync(dirname(phonePaths().bridgeLauncher), { recursive: true });
    writeFileSync(phonePaths().bridgeLauncher, '#!/bin/sh\nexec /old/version/python\n');
    nextSpawnRuns(registeringSleeper());

    await startVoice({ readySettleMs: 0 });

    expect(readFileSync(phonePaths().bridgeLauncher, 'utf8')).toContain(join(ownDir(), 'bridge.py'));
  });

  it('moves an oversized voice.log aside at start, replacing the earlier copy, and the new log keeps mode 0600', async () => {
    installFixture();
    const log = join(phonePaths().runDir, 'voice.log');
    mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
    writeFileSync(`${log}.old`, 'an even older run\n');
    writeFileSync(log, 'x'.repeat(VOICE_LOG_MAX_BYTES + 1));
    nextSpawnRuns(registeringSleeper());

    await startVoice({ readySettleMs: 0 });

    expect(readFileSync(`${log}.old`, 'utf8')).toBe('x'.repeat(VOICE_LOG_MAX_BYTES + 1));
    expect(statSync(log).size).toBeLessThan(VOICE_LOG_MAX_BYTES);
    expect(statSync(log).mode & 0o777).toBe(0o600);
  });

  it('leaves a voice.log at the limit where it is', async () => {
    installFixture();
    const log = join(phonePaths().runDir, 'voice.log');
    mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
    writeFileSync(log, 'x'.repeat(VOICE_LOG_MAX_BYTES));
    nextSpawnRuns(registeringSleeper());

    await startVoice({ readySettleMs: 0 });

    expect(existsSync(`${log}.old`)).toBe(false);
    expect(statSync(log).size).toBe(VOICE_LOG_MAX_BYTES);
  });

  it('refuses when external models are disabled, and spawns nothing', async () => {
    installFixture();
    vi.mocked(isExternalLLMDisabled).mockReturnValueOnce(true);

    await expect(startVoice()).rejects.toThrow('External models are disabled');
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  });

  it('refuses when only an unfinished install exists, and installs nothing', async () => {
    mkdirSync(join(ownDir(), 'venv', 'bin'), { recursive: true });
    writeFileSync(venvPythonOf(ownDir()), '');
    const run = vi.fn();

    await expect(startVoice({ run })).rejects.toThrow('not installed');
    expect(run).not.toHaveBeenCalled();
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  });

  it('installs this version from an older finished install, writes the launcher, and starts it', async () => {
    const older = installedVersion('1.0.0-older');
    const run: RunCommand = async (_command, args) => {
      if (args[0] === '-c') return { code: 0, stdout: '3.12\n', stderr: '' };
      if (args[0] === '-m' && args[1] === 'venv') {
        mkdirSync(join(args[2], 'bin'), { recursive: true });
        writeFileSync(join(args[2], 'bin', 'python'), '');
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    nextSpawnRuns(registeringSleeper());

    await startVoice({ run, readySettleMs: 0 });

    expect(existsSync(join(ownDir(), '.installed'))).toBe(true);
    expect(existsSync(join(ownDir(), 'bridge.py'))).toBe(true);
    expect(existsSync(phonePaths().bridgeLauncher)).toBe(true);
    expect(existsSync(join(older, '.installed'))).toBe(true);
    expect(vi.mocked(spawn).mock.calls.at(-1)?.[2]).toMatchObject({ cwd: ownDir() });
    expect(JSON.parse(readFileSync(phonePaths().pidFile, 'utf8')).dir).toBe(ownDir());
  });

  it('refuses without the program path of the CLI, and starts nothing', async () => {
    installFixture();
    const argv = process.argv;
    process.argv = [argv[0]];
    try {
      await expect(startVoice()).rejects.toThrow('program path is missing');
    } finally {
      process.argv = argv;
    }
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  });

  it('clears what a call left in the bridge inbox, and keeps the turn numbers', async () => {
    installFixture();
    const inbox = phonePaths().bridgeDir;
    mkdirSync(inbox, { recursive: true, mode: 0o700 });
    for (const name of ['call', 'blocked', 'agent-waiting', 'later-5', 'part-3-1', 'answer-3', 'taken-3']) {
      writeFileSync(join(inbox, name), '1');
    }
    writeFileSync(join(inbox, 'turn-3'), 'the owner spoke');
    nextSpawnRuns(registeringSleeper());

    await startVoice({ readySettleMs: 0 });

    for (const name of ['call', 'blocked', 'agent-waiting', 'later-5', 'part-3-1', 'answer-3']) {
      expect(existsSync(join(inbox, name))).toBe(false);
    }
    expect(readFileSync(join(inbox, 'turn-3'), 'utf8')).toBe('');
    expect(existsSync(join(inbox, 'taken-3'))).toBe(true);
  });

  it('clears the incoming marker the session driver leaves before a start', async () => {
    installFixture();
    const inbox = phonePaths().bridgeDir;
    mkdirSync(inbox, { recursive: true, mode: 0o700 });
    writeFileSync(join(inbox, 'incoming'), '');
    nextSpawnRuns(registeringSleeper());

    await startVoice({ readySettleMs: 0 });

    expect(existsSync(join(inbox, 'incoming'))).toBe(false);
  });

  it('leaves the bridge inbox alone while a voice process runs', async () => {
    installFixture();
    const child = sleeper();
    writePidRecord(child.pid as number, null);
    const inbox = phonePaths().bridgeDir;
    mkdirSync(inbox, { recursive: true, mode: 0o700 });
    writeFileSync(join(inbox, 'blocked'), 'blocked\n');

    expect(await startVoice()).toEqual({ pid: child.pid, alreadyRunning: true });
    expect(readFileSync(join(inbox, 'blocked'), 'utf8')).toBe('blocked\n');
  });
});

describe('voiceVersionDir', () => {
  it('is the folder the running voice process records', () => {
    installFixture();
    const older = installedVersion('1.0.0-older');
    const child = sleeper();
    writePidRecord(child.pid as number, null, older);

    expect(voiceVersionDir()).toBe(older);
  });

  it('is this package folder when it has a finished install', () => {
    installedVersion('1.0.0-older');
    const own = installFixture();

    expect(voiceVersionDir()).toBe(own);
  });

  it('is the newest finished install when this package is not installed, and skips an unfinished one', async () => {
    installedVersion('1.0.0-older');
    await sleep(20);
    const newer = installedVersion('1.0.0-newer');
    await sleep(20);
    mkdirSync(join(phonePaths().versionsDir, '1.0.0-unfinished', 'venv', 'bin'), { recursive: true });
    writeFileSync(venvPythonOf(join(phonePaths().versionsDir, '1.0.0-unfinished')), '');

    expect(voiceVersionDir()).toBe(newer);
  });

  it('throws the refusal when only an unfinished install exists', () => {
    mkdirSync(join(ownDir(), 'venv', 'bin'), { recursive: true });
    writeFileSync(venvPythonOf(ownDir()), '');

    expect(() => voiceVersionDir()).toThrow('not installed');
  });
});

describe('voiceRunning', () => {
  it('is false when the recorded pid is gone', async () => {
    writePidRecord(await deadPid(), null);

    expect(voiceRunning()).toBe(false);
  });

  it('is false when the start identity of the pid differs, so a reused pid is not the supervisor', () => {
    const child = sleeper();
    writePidRecord(child.pid as number, '0');

    expect(voiceRunning()).toBe(false);
  });

  it('is true for a live pid whose start identity is unknown', () => {
    const child = sleeper();
    writePidRecord(child.pid as number, null);

    expect(voiceRunning()).toBe(true);
  });
});

describe('stopVoice', () => {
  it('passes SIGTERM on, waits until the process is gone, and removes the pid file', async () => {
    const child = sleeper();
    const exited = new Promise((resolve) => child.once('exit', resolve));
    writePidRecord(child.pid as number, null);

    await stopVoice();

    await exited;
    expect(voiceRunning()).toBe(false);
    expect(existsSync(phonePaths().pidFile)).toBe(false);
  });

  it('removes the voice-ready mark with the pid file', async () => {
    const child = sleeper();
    writePidRecord(child.pid as number, null);
    writeFileSync(voiceReadyPath(), '');

    await stopVoice();

    expect(existsSync(voiceReadyPath())).toBe(false);
  });
});

describe('bridge inbox', () => {
  it('stays under the state root, whatever XDG_RUNTIME_DIR names', () => {
    expect(process.env.XDG_RUNTIME_DIR).toBeTruthy();
    expect(phonePaths().bridgeDir).toBe(join(phonePaths().runDir, 'bridge'));
  });
});

describe('callActive', () => {
  it('is false for a pid of another user, which exists but cannot be signalled', () => {
    const child = sleeper();
    mkdirSync(phonePaths().bridgeDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(phonePaths().bridgeDir, 'call'), String(child.pid));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    try {
      expect(callActive()).toBe(false);
    } finally {
      kill.mockRestore();
    }
  });

  it('is true while the bridge call file names a live process', () => {
    const child = sleeper();
    mkdirSync(phonePaths().bridgeDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(phonePaths().bridgeDir, 'call'), String(child.pid));

    expect(callActive()).toBe(true);
  });

  it('is true while the bridge incoming-call file names a live process', () => {
    const child = sleeper();
    mkdirSync(phonePaths().bridgeDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(phonePaths().bridgeDir, 'incoming-call'), String(child.pid));

    expect(callActive()).toBe(true);
  });

  it('is false when the incoming-call file names a process that is gone', async () => {
    mkdirSync(phonePaths().bridgeDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(phonePaths().bridgeDir, 'incoming-call'), String(await deadPid()));

    expect(callActive()).toBe(false);
  });

  it('is false when the named process is gone or there is no call file', async () => {
    mkdirSync(phonePaths().bridgeDir, { recursive: true, mode: 0o700 });
    expect(callActive()).toBe(false);

    writeFileSync(join(phonePaths().bridgeDir, 'call'), String(await deadPid()));
    expect(callActive()).toBe(false);
  });
});

/** A child the supervisor sees as a process: it reports exit when signalled, unless `dieOn` says otherwise. */
class FakeChild extends EventEmitter {
  readonly kills: string[] = [];
  constructor(private readonly dieOn: readonly string[] = ['SIGTERM']) {
    super();
  }
  kill(signal: string): boolean {
    this.kills.push(signal);
    if (this.dieOn.includes(signal)) this.emit('exit', null, signal);
    return true;
  }
}

const asChild = (child: FakeChild): ChildProcess => child as unknown as ChildProcess;

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await sleep(2);
  }
}

function supervisorOptions(overrides: Partial<SupervisorOptions>): SupervisorOptions {
  return {
    spawnVoice: () => asChild(new FakeChild()),
    callActive: () => false,
    statusOf: async (): Promise<SessionStatus> => 'working',
    markBlocked: () => {},
    clearBlocked: () => {},
    clearReady: () => {},
    restartDelayMs: 10,
    statusPollMs: 5,
    stopWaitMs: 50,
    ...overrides,
  };
}

describe('superviseVoice', () => {
  it('restarts the voice process after a clean exit, and passes SIGTERM on when stopped', async () => {
    const children: FakeChild[] = [];
    const spawnVoice = vi.fn(() => {
      const child = new FakeChild();
      children.push(child);
      return asChild(child);
    });
    const stop = new AbortController();
    const run = superviseVoice(supervisorOptions({ spawnVoice }), stop.signal);

    await waitFor(() => children.length === 1);
    children[0].emit('exit', 0, null);
    await waitFor(() => children.length === 2);
    stop.abort();
    await run;

    expect(spawnVoice).toHaveBeenCalledTimes(2);
    expect(children[1].kills).toEqual(['SIGTERM']);
  });

  it('does not restart when stopped during the restart delay', async () => {
    const children: FakeChild[] = [];
    const spawnVoice = vi.fn(() => {
      const child = new FakeChild();
      children.push(child);
      return asChild(child);
    });
    const stop = new AbortController();
    const run = superviseVoice(supervisorOptions({ spawnVoice, restartDelayMs: 1000 }), stop.signal);

    await waitFor(() => children.length === 1);
    children[0].emit('exit', 1, null);
    stop.abort();
    await run;

    expect(spawnVoice).toHaveBeenCalledTimes(1);
  });

  it('removes the voice-ready mark before each start and after each exit', async () => {
    const events: string[] = [];
    const children: FakeChild[] = [];
    const spawnVoice = vi.fn(() => {
      events.push('spawn');
      const child = new FakeChild();
      children.push(child);
      return asChild(child);
    });
    const clearReady = vi.fn(() => events.push('clear'));
    const stop = new AbortController();
    const run = superviseVoice(supervisorOptions({ spawnVoice, clearReady }), stop.signal);

    await waitFor(() => children.length === 1);
    children[0].emit('exit', 0, null);
    await waitFor(() => children.length === 2);
    stop.abort();
    await run;

    expect(events).toEqual(['clear', 'spawn', 'clear', 'clear', 'spawn', 'clear']);
  });

  it('starts nothing when stopped before the first start', async () => {
    const spawnVoice = vi.fn(() => asChild(new FakeChild()));
    const stop = new AbortController();
    stop.abort();

    await superviseVoice(supervisorOptions({ spawnVoice }), stop.signal);

    expect(spawnVoice).not.toHaveBeenCalled();
  });

  it('kills the voice process after stopWaitMs when it ignores SIGTERM', async () => {
    const child = new FakeChild(['SIGKILL']);
    const stop = new AbortController();
    const run = superviseVoice(supervisorOptions({ spawnVoice: () => asChild(child), stopWaitMs: 30 }), stop.signal);

    stop.abort();
    await run;

    expect(child.kills).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('asks the session only during a call, and marks the bridge blocked when it is blocked', async () => {
    let inCall = false;
    const statusOf = vi.fn(async (): Promise<SessionStatus> => 'blocked');
    const markBlocked = vi.fn();
    const child = new FakeChild();
    const stop = new AbortController();
    const run = superviseVoice(
      supervisorOptions({ spawnVoice: () => asChild(child), callActive: () => inCall, statusOf, markBlocked }),
      stop.signal,
    );

    await sleep(40);
    expect(statusOf).not.toHaveBeenCalled();
    expect(markBlocked).not.toHaveBeenCalled();

    inCall = true;
    await waitFor(() => markBlocked.mock.calls.length > 0);
    stop.abort();
    await run;
  });

  it('removes the blocked mark once the session is no longer blocked', async () => {
    const states: SessionStatus[] = ['blocked'];
    const statusOf = vi.fn(async (): Promise<SessionStatus> => states.shift() ?? 'working');
    const markBlocked = vi.fn();
    const clearBlocked = vi.fn();
    const stop = new AbortController();
    const run = superviseVoice(
      supervisorOptions({
        spawnVoice: () => asChild(new FakeChild()),
        callActive: () => true,
        statusOf,
        markBlocked,
        clearBlocked,
      }),
      stop.signal,
    );

    await waitFor(() => clearBlocked.mock.calls.length > 0);
    stop.abort();
    await run;

    expect(markBlocked).toHaveBeenCalledTimes(1);
    expect(markBlocked.mock.invocationCallOrder[0]).toBeLessThan(clearBlocked.mock.invocationCallOrder[0]);
  });

  it('a failed session check neither marks nor clears the bridge', async () => {
    let inCall = true;
    const markBlocked = vi.fn();
    const clearBlocked = vi.fn();
    const child = new FakeChild();
    const stop = new AbortController();
    const run = superviseVoice(
      supervisorOptions({
        spawnVoice: () => asChild(child),
        callActive: () => inCall,
        statusOf: async () => {
          throw new Error('session query failed');
        },
        markBlocked,
        clearBlocked,
      }),
      stop.signal,
    );

    await sleep(40);
    inCall = false;
    stop.abort();
    await run;

    expect(markBlocked).not.toHaveBeenCalled();
    expect(clearBlocked).not.toHaveBeenCalled();
  });

  it('keeps the blocked mark when a later session check fails', async () => {
    let checks = 0;
    const statusOf = vi.fn(async (): Promise<SessionStatus> => {
      checks += 1;
      if (checks === 1) return 'blocked';
      throw new Error('session query failed');
    });
    const markBlocked = vi.fn();
    const clearBlocked = vi.fn();
    const stop = new AbortController();
    const run = superviseVoice(
      supervisorOptions({
        spawnVoice: () => asChild(new FakeChild()),
        callActive: () => true,
        statusOf,
        markBlocked,
        clearBlocked,
      }),
      stop.signal,
    );

    await waitFor(() => statusOf.mock.calls.length >= 3);
    stop.abort();
    await run;

    expect(markBlocked).toHaveBeenCalledTimes(1);
    expect(clearBlocked).not.toHaveBeenCalled();
  });
});

describe('runVoiceSupervisor', () => {
  it('passes every SIGTERM on as one stop, and returns only after the voice process has exited', async () => {
    installFixture();
    installPhoneConfig();
    const ready = join(root, 'voice-ready');
    const stopped = join(root, 'voice-stopped');
    nextSpawnRuns(
      `const fs = require('node:fs');` +
        `process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(stopped)}, 'stop'); setTimeout(() => process.exit(0), 100); });` +
        `fs.writeFileSync(${JSON.stringify(ready)}, 'ready'); setInterval(() => {}, 1000);`,
    );
    const driver: SessionDriver = {
      prepare: vi.fn(async () => {}),
      ensureWaiting: vi.fn(async () => ({ ok: true as const })),
      status: vi.fn(async () => 'waiting' as const),
      stop: vi.fn(async () => {}),
    };

    const run = runVoiceSupervisor({ driver });
    await waitFor(() => existsSync(ready));
    // The first SIGTERM asks for the stop; the second, while the call ends, must not kill this process.
    process.kill(process.pid, 'SIGTERM');
    await waitFor(() => existsSync(stopped));
    process.kill(process.pid, 'SIGTERM');
    await run;

    expect(existsSync(stopped)).toBe(true);
    expect(started.at(-1)?.exitCode).toBe(0);
  });
});

/** A systemctl stand-in for the phone unit: `start` runs the supervisor stand-in once, `stop` ends it; every call is logged. */
const FAKE_SYSTEMCTL = [
  '#!/bin/sh',
  'echo "$*" >> "$FAKE_SYSTEMCTL_LOG"',
  'pid=$(cat "$FAKE_UNIT_PID" 2>/dev/null)',
  'alive() { [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; }',
  'case "$*" in',
  '  "--user start omc-phone.service")',
  '    if ! alive; then',
  '      "$FAKE_NODE" -e "$FAKE_SUPERVISOR" >/dev/null 2>&1 </dev/null &',
  '      echo $! > "$FAKE_UNIT_PID"',
  '    fi ;;',
  '  "--user stop omc-phone.service")',
  '    if alive; then',
  '      kill -TERM "$pid"',
  '      i=0',
  '      while kill -0 "$pid" 2>/dev/null && [ $i -lt 200 ]; do sleep 0.05; i=$((i + 1)); done',
  '    fi',
  '    rm -f "$FAKE_UNIT_PID" ;;',
  'esac',
  'exit 0',
].join('\n');

/** The unit omc writes: it carries the OMC marker, which is what makes startVoice and stopVoice use systemd. */
const OMC_UNIT = `# Installed by omc service\n[Service]\nExecStart=${process.execPath} ${process.argv[1]} phone supervise\n`;

/** A stand-in for the supervisor the unit runs: it records its pid as the real one does, counts its starts, and registers unless told not to. */
function unitSupervisor(register: boolean): string {
  return [
    "const fs = require('node:fs');",
    `fs.appendFileSync(${JSON.stringify(process.env.FAKE_SPAWN_LOG)}, 'start\\n');`,
    `fs.writeFileSync(${JSON.stringify(phonePaths().pidFile)}, JSON.stringify({ pid: process.pid, start: null, dir: ${JSON.stringify(ownDir())} }));`,
    ...(register ? [`fs.writeFileSync(${JSON.stringify(voiceReadyPath())}, '');`] : []),
    "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 50));",
    'setInterval(() => {}, 1000);',
  ].join(' ');
}

describe('startVoice and stopVoice with the phone unit', () => {
  let systemctlLog: string;
  let spawnLog: string;
  let unitPidFile: string;

  const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : []);

  beforeEach(() => {
    installFixture();
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    const systemctl = join(bin, 'systemctl');
    writeFileSync(systemctl, `${FAKE_SYSTEMCTL}\n`);
    chmodSync(systemctl, 0o755);
    systemctlLog = join(root, 'systemctl.log');
    spawnLog = join(root, 'supervisor-starts.log');
    unitPidFile = join(root, 'unit.pid');
    process.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
    process.env.FAKE_NODE = process.execPath;
    process.env.FAKE_SYSTEMCTL_LOG = systemctlLog;
    process.env.FAKE_UNIT_PID = unitPidFile;
    process.env.FAKE_SPAWN_LOG = spawnLog;
    mkdirSync(dirname(phoneUnitPath()), { recursive: true });
    writeFileSync(phoneUnitPath(), OMC_UNIT);
  });

  afterEach(() => {
    if (!existsSync(unitPidFile)) return;
    const pid = Number(readFileSync(unitPidFile, 'utf8'));
    // Only a real pid is signalled: a 0 would signal the whole process group of the test run.
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  });

  it('starts the unit instead of a second process, and a start while it runs starts nothing', async () => {
    process.env.FAKE_SUPERVISOR = unitSupervisor(true);

    const first = await startVoice({ readySettleMs: 0, readyPollMs: 10 });
    const second = await startVoice();

    expect(first.alreadyRunning).toBe(false);
    expect(second).toEqual({ pid: first.pid, alreadyRunning: true });
    expect(lines(spawnLog)).toEqual(['start']);
    expect(lines(systemctlLog).filter((line) => line === '--user start omc-phone.service')).toHaveLength(1);
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  });

  it('stops the unit through systemd, and the unit stays down for 5 s', async () => {
    process.env.FAKE_SUPERVISOR = unitSupervisor(true);
    await startVoice({ readySettleMs: 0, readyPollMs: 10 });

    await stopVoice();

    expect(voiceRunning()).toBe(false);
    expect(lines(systemctlLog).at(-1)).toBe('--user stop omc-phone.service');
    expect(existsSync(unitPidFile)).toBe(false);
    await sleep(RESTART_DELAY_MS + 500);
    expect(lines(spawnLog)).toEqual(['start']);
    expect(existsSync(unitPidFile)).toBe(false);
  }, 20_000);

  it('stops the unit when the voice process never registers, and the start fails with the log', async () => {
    process.env.FAKE_SUPERVISOR = unitSupervisor(false);

    await expect(startVoice({ readyWaitMs: 100, readyPollMs: 10 })).rejects.toThrow('did not register with LiveKit');

    expect(lines(systemctlLog).at(-1)).toBe('--user stop omc-phone.service');
    expect(existsSync(phonePaths().pidFile)).toBe(false);
  });

  it('never starts or stops a unit that omc did not write', async () => {
    writeFileSync(phoneUnitPath(), '[Service]\nExecStart=/usr/bin/other\n');
    nextSpawnRuns(registeringSleeper());

    await startVoice({ readySettleMs: 0 });

    expect(lines(systemctlLog)).toEqual([]);
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  });

  it.runIf(process.platform === 'linux')('accepts a unit that runs this CLI through a link, comparing real paths', async () => {
    process.env.FAKE_SUPERVISOR = unitSupervisor(true);
    const link = join(root, 'cli-link.js');
    symlinkSync(process.argv[1], link);
    writeFileSync(phoneUnitPath(), `# Installed by omc service\n[Service]\nExecStart=${process.execPath} ${link} phone supervise\n`);

    const started = await startVoice({ readySettleMs: 0, readyPollMs: 10 });

    expect(started.alreadyRunning).toBe(false);
    expect(lines(systemctlLog)).toContain('--user start omc-phone.service');
  });
});

/** The file of the voice child record, which a supervisor writes for the voice process it starts. */
const voiceChildFile = (): string => join(phonePaths().runDir, 'voice-child.json');

/** Resolves once the child has exited. */
const exitedOf = (child: ChildProcess): Promise<void> => new Promise((resolve) => child.once('exit', () => resolve()));

/** Records a voice child as a supervisor that died left it: its pid and the start identity it had. */
function writeVoiceChild(pid: number, start: string | null): void {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  writeFileSync(voiceChildFile(), JSON.stringify({ pid, start }));
}

/** A venv whose python is this node, so spawnVoiceProcess runs a real child; agent.py is not there, so it exits at once. */
function linkedVenv(): string {
  const dir = installFixture();
  rmSync(venvPythonOf(dir));
  symlinkSync(process.execPath, venvPythonOf(dir));
  return dir;
}

describe('callDriverContext', () => {
  it('gives the session driver a copy of the environment without the Twilio token and the incoming-call PIN', () => {
    installPhoneConfig();
    process.env.OMC_TWILIO_AUTH_TOKEN = 'twilio-test-token-0001';
    process.env[INCOMING_PIN_NAME] = '482917';

    const { env } = callDriverContext(readPhoneConfig());

    expect(env).not.toHaveProperty('OMC_TWILIO_AUTH_TOKEN');
    expect(env).not.toHaveProperty(INCOMING_PIN_NAME);
    expect(env.HOME).toBe(process.env.HOME);
    expect(process.env.OMC_TWILIO_AUTH_TOKEN).toBe('twilio-test-token-0001');
    expect(process.env[INCOMING_PIN_NAME]).toBe('482917');
  });
});

describe('voiceEnvironment', () => {
  const shell = (): NodeJS.ProcessEnv => ({
    PATH: '/usr/bin:/bin',
    HOME: '/home/owner',
    CLAUDE_CONFIG_DIR: '/home/owner/.claude-praca',
    OMC_HOME: '/home/owner/.omc',
    OMC_STATE_DIR: '',
    XDG_CONFIG_HOME: '/home/owner/.config',
    OMC_COORDINATOR_MCP_ROOTS: '/home/owner/projects',
    UNRELATED_SETTING: 'not passed on',
  });

  it('gives the voice process OMC_PHONE=1 and the contract variables that are set, and nothing else of the shell', () => {
    installPhoneConfig();

    const env = voiceEnvironment(readPhoneConfig(), {}, phonePaths(), shell());

    expect(env).toMatchObject({
      OMC_PHONE: '1',
      CLAUDE_CONFIG_DIR: '/home/owner/.claude-praca',
      OMC_HOME: '/home/owner/.omc',
      XDG_CONFIG_HOME: '/home/owner/.config',
      OMC_COORDINATOR_MCP_ROOTS: '/home/owner/projects',
    });
    expect(env).not.toHaveProperty('OMC_STATE_DIR');
    expect(env).not.toHaveProperty('UNRELATED_SETTING');
  });

  it('gives the incoming-call PIN only while incomingCall is on', () => {
    installPhoneConfig();
    const keys = { [INCOMING_PIN_NAME]: '482917', OPENAI_API_KEY: OPENAI_KEY };

    const off = voiceEnvironment(readPhoneConfig(), keys, phonePaths(), shell());
    expect(off).not.toHaveProperty(INCOMING_PIN_NAME);
    expect(off.OPENAI_API_KEY).toBe(OPENAI_KEY);

    const on = voiceEnvironment({ ...readPhoneConfig(), incomingCall: true }, keys, phonePaths(), shell());
    expect(on[INCOMING_PIN_NAME]).toBe('482917');
  });

  it('gives the incoming-call PIN of the environment over the one in secrets.env, and the saved one without it', () => {
    installPhoneConfig();
    const keys = { [INCOMING_PIN_NAME]: '482917' };
    const config = { ...readPhoneConfig(), incomingCall: true };

    const fromEnvironment = voiceEnvironment(config, keys, phonePaths(), { ...shell(), [INCOMING_PIN_NAME]: '123456' });
    expect(fromEnvironment[INCOMING_PIN_NAME]).toBe('123456');

    const saved = voiceEnvironment(config, keys, phonePaths(), shell());
    expect(saved[INCOMING_PIN_NAME]).toBe('482917');
  });

  it('stores the incoming-call PIN only as six to twelve digits, and names no value in its refusal', () => {
    writeSecrets({ [INCOMING_PIN_NAME]: '123456' });
    writeSecrets({ [INCOMING_PIN_NAME]: '123456789012' });
    expect(readSecrets()[INCOMING_PIN_NAME]).toBe('123456789012');

    for (const pin of ['12345', '1234567890123', '12345a']) {
      let message = '';
      try {
        writeSecrets({ [INCOMING_PIN_NAME]: pin });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe(`secret ${INCOMING_PIN_NAME} must be 6 to 12 digits`);
      expect(message).not.toContain(pin);
    }
  });
});

describe('spawnVoiceProcess', () => {
  it.runIf(process.platform === 'linux')('under the phone unit the voice process writes to the journal, and its pid is recorded until it exits', async () => {
    const dir = linkedVenv();
    mkdirSync(dirname(phoneUnitPath()), { recursive: true });
    writeFileSync(phoneUnitPath(), OMC_UNIT);

    const child = spawnVoiceProcess(dir, { ...process.env });

    const [, args, options] = vi.mocked(spawn).mock.calls.at(-1) as unknown as [string, string[], SpawnOptions];
    expect(args).toEqual(['agent.py', 'start']);
    expect(options).toMatchObject({ cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] });
    expect(JSON.parse(readFileSync(voiceChildFile(), 'utf8')).pid).toBe(child.pid);
    await exitedOf(child);
    expect(existsSync(voiceChildFile())).toBe(false);
  });

  it('outside the unit the voice process writes to run/voice.log, which an oversized log leaves aside at each start', async () => {
    const dir = linkedVenv();
    const log = join(phonePaths().runDir, 'voice.log');
    mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
    writeFileSync(log, 'x'.repeat(VOICE_LOG_MAX_BYTES + 1));

    const child = spawnVoiceProcess(dir, { ...process.env });

    const [, , options] = vi.mocked(spawn).mock.calls.at(-1) as unknown as [string, string[], SpawnOptions];
    expect(typeof (options.stdio as unknown[])[1]).toBe('number');
    expect(readFileSync(`${log}.old`, 'utf8')).toBe('x'.repeat(VOICE_LOG_MAX_BYTES + 1));
    await exitedOf(child);
    expect(readFileSync(log, 'utf8')).toContain('agent.py');
  });
});

describe.runIf(process.platform === 'linux')('voice leftovers of a dead supervisor', () => {
  it('a start ends the voice process a dead supervisor left, and starts its own only after that one is gone', async () => {
    installFixture();
    const orphan = sleeper();
    const orphanExit = exitedOf(orphan);
    const start = getProcessStartIdentitySync(orphan.pid as number);
    expect(start).not.toBeNull();
    writeVoiceChild(orphan.pid as number, start);
    // Node sets exitCode or signalCode once it has reaped the child, so both mean the orphan is gone.
    let goneWhenSpawned = false;
    nextSpawnRuns(registeringSleeper(), () => {
      goneWhenSpawned = orphan.exitCode !== null || orphan.signalCode !== null;
    });

    await startVoice({ readySettleMs: 0 });

    await orphanExit;
    expect(orphan.signalCode).toBe('SIGTERM');
    expect(goneWhenSpawned).toBe(true);
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  });

  it('stop ends the voice process a dead supervisor left, and removes its record', async () => {
    const orphan = sleeper();
    const orphanExit = exitedOf(orphan);
    writeVoiceChild(orphan.pid as number, getProcessStartIdentitySync(orphan.pid as number));

    await stopVoice();

    await orphanExit;
    expect(existsSync(voiceChildFile())).toBe(false);
    expect(existsSync(phonePaths().pidFile)).toBe(false);
  });

  it('never signals a pid whose start identity is another one now', async () => {
    const other = sleeper();
    writeVoiceChild(other.pid as number, '0');

    await stopVoice();
    await sleep(50);

    expect(other.signalCode).toBeNull();
    expect(other.exitCode).toBeNull();
    expect(existsSync(voiceChildFile())).toBe(false);
  });

  it('stop names a live voice process whose identity cannot be read, with its pid and the record, and signals nothing', async () => {
    const other = sleeper();
    writeVoiceChild(other.pid as number, null);

    const failure = await stopVoice().then(() => '', (error: Error) => error.message);
    await sleep(50);

    expect(failure).toContain('cannot be identified');
    expect(failure).toContain(`pid ${other.pid}`);
    expect(failure).toContain('removing run/voice-child.json is enough');
    expect(other.signalCode).toBeNull();
    expect(existsSync(voiceChildFile())).toBe(true);
  });

  it('a start while a supervisor runs signals none of its voice process', async () => {
    installFixture();
    const supervisor = sleeper();
    writePidRecord(supervisor.pid as number, getProcessStartIdentitySync(supervisor.pid as number));
    const voice = sleeper();
    writeVoiceChild(voice.pid as number, getProcessStartIdentitySync(voice.pid as number));

    expect(await startVoice()).toEqual({ pid: supervisor.pid, alreadyRunning: true });
    await sleep(50);

    expect(voice.signalCode).toBeNull();
  });

  it('clears the call files a finished call left, and keeps the turn numbers', async () => {
    const inbox = phonePaths().bridgeDir;
    mkdirSync(inbox, { recursive: true, mode: 0o700 });
    writeFileSync(join(inbox, 'call'), String(await deadPid()));
    writeFileSync(join(inbox, 'turn-2'), 'the owner spoke');

    await clearVoiceLeftovers();

    expect(existsSync(join(inbox, 'call'))).toBe(false);
    expect(readFileSync(join(inbox, 'turn-2'), 'utf8')).toBe('');
  });

  it('clears the incoming-call mark a finished call left', async () => {
    const inbox = phonePaths().bridgeDir;
    mkdirSync(inbox, { recursive: true, mode: 0o700 });
    writeFileSync(join(inbox, 'incoming-call'), String(await deadPid()));

    await clearVoiceLeftovers();

    expect(existsSync(join(inbox, 'incoming-call'))).toBe(false);
  });

  it('clears the incoming-call claim a dead process left', async () => {
    const inbox = phonePaths().bridgeDir;
    mkdirSync(inbox, { recursive: true, mode: 0o700 });
    writeFileSync(join(inbox, 'incoming-claim'), String(await deadPid()));

    await clearVoiceLeftovers();

    expect(existsSync(join(inbox, 'incoming-claim'))).toBe(false);
  });

  it('keeps the incoming-call claim of a live process', async () => {
    const inbox = phonePaths().bridgeDir;
    mkdirSync(inbox, { recursive: true, mode: 0o700 });
    writeFileSync(join(inbox, 'incoming-claim'), String(process.pid));

    await clearVoiceLeftovers();

    expect(readFileSync(join(inbox, 'incoming-claim'), 'utf8')).toBe(String(process.pid));
  });

  it('refuses a unit that runs another CLI, and spawns nothing', async () => {
    installFixture();
    const old = join(root, 'old', 'cli.js');
    mkdirSync(dirname(phoneUnitPath()), { recursive: true });
    writeFileSync(phoneUnitPath(), `# Installed by omc service\n[Service]\nExecStart=${process.execPath} ${old} phone supervise\n`);

    await expect(startVoice()).rejects.toThrow('omc phone service install');
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  });
});

describe('what the owner is told about the log and the stop', () => {
  it.runIf(process.platform === 'linux')('names voice.log without the phone unit, and the journal with it, and the stop says the service returns', () => {
    expect(voiceLogPlace()).toBe(join(phonePaths().runDir, 'voice.log'));
    expect(serviceStopNote()).toBeNull();

    mkdirSync(dirname(phoneUnitPath()), { recursive: true });
    writeFileSync(phoneUnitPath(), OMC_UNIT);

    expect(voiceLogPlace()).toBe('the journal (journalctl --user -u omc-phone.service)');
    const note = serviceStopNote() ?? '';
    expect(note).toContain('starts again at your next login');
    expect(note).toContain('omc phone service uninstall');
  });
});

/** A phone with its settings, as setup leaves it; the numbers are made up. */
function installPhoneConfig(): void {
  mkdirSync(dirname(callsConfigPath()), { recursive: true });
  writeFileSync(callsConfigPath(), JSON.stringify({ defaultMode: 'classic', port: 8080 }));
  writePhoneConfig({
    accountId: `AC${'a'.repeat(32)}`,
    from: '+48600300400',
    ownerNumber: '+48500100200',
    language: 'pl-PL',
    fishVoiceId: 'voice-test-0001',
    livekitUrl: 'wss://lk.test.invalid',
    trunkId: 'ST_testtrunk1',
  });
}
