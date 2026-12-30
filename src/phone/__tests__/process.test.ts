import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { callActive, startVoice, stopVoice, venvPythonOf, voiceRunning } from '../process.js';
import { phonePaths } from '../paths.js';
import { type SessionStatus, superviseVoice, type SupervisorOptions } from '../supervisor.js';
import { writeSecrets } from '../secrets.js';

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

const ENV_KEYS = ['OMC_HOME', 'XDG_RUNTIME_DIR', 'CLAUDE_CONFIG_DIR'] as const;
const saved: Record<string, string | undefined> = {};
let root: string;
/** Every real child a test starts; killed after the test so nothing outlives it. */
const started: ChildProcess[] = [];

/** Makes the next spawn of the phone run `script` in node instead of the real command; the arguments are recorded by spawn. */
function nextSpawnRuns(script: string): void {
  vi.mocked(spawn).mockImplementationOnce(((_command: string, _args: readonly string[], options: SpawnOptions) => {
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

/** A pid of a process that has exited, so nothing owns it. */
async function deadPid(): Promise<number> {
  const child = real.spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('exit', resolve));
  return child.pid as number;
}

/** The directory of the installed version, with a venv Python that the tests need not run. */
function installFixture(): string {
  const dir = phonePaths(getRuntimePackageVersion()).versionDir as string;
  mkdirSync(join(dir, 'venv', 'bin'), { recursive: true });
  writeFileSync(venvPythonOf(dir), '');
  return dir;
}

function writePidRecord(pid: number, start: string | null): void {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  writeFileSync(phonePaths().pidFile, JSON.stringify({ pid, start }));
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  root = mkdtempSync(join(tmpdir(), 'omc-phone-process-'));
  process.env.OMC_HOME = join(root, 'omc');
  process.env.XDG_RUNTIME_DIR = join(root, 'runtime');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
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
    nextSpawnRuns(SLEEPER);

    const started = await startVoice();

    expect(started.alreadyRunning).toBe(false);
    const [command, args, options] = vi.mocked(spawn).mock.calls.at(-1) as unknown as [string, string[], SpawnOptions];
    expect(command).toBe(process.execPath);
    expect(options).toMatchObject({ detached: true, cwd: dir });
    const argsText = JSON.stringify(args);
    for (const secret of [LIVEKIT_KEY, LIVEKIT_SECRET, OPENAI_KEY]) expect(argsText).not.toContain(secret);
    expect(JSON.parse(readFileSync(phonePaths().pidFile, 'utf8')).pid).toBe(started.pid);
    expect(voiceRunning()).toBe(true);
  });

  it('writes runtime.json without keys, mode 0600', async () => {
    installFixture();
    writeSecrets({ LIVEKIT_API_KEY: LIVEKIT_KEY, LIVEKIT_API_SECRET: LIVEKIT_SECRET });
    nextSpawnRuns(SLEEPER);

    await startVoice();

    const file = phonePaths().runtimeFile;
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).not.toContain(LIVEKIT_SECRET);
  });

  it('starts nothing more while the voice process runs', async () => {
    installFixture();
    nextSpawnRuns(SLEEPER);
    const first = await startVoice();

    const second = await startVoice();

    expect(second).toEqual({ pid: first.pid, alreadyRunning: true });
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  });

  it('reports a supervisor that exits inside the start window as a failed start, and records nothing', async () => {
    installFixture();
    nextSpawnRuns('process.exit(3)');

    await expect(startVoice()).rejects.toThrow('The voice process did not start.');
    expect(existsSync(phonePaths().pidFile)).toBe(false);
  });

  it('refuses when external models are disabled, and spawns nothing', async () => {
    installFixture();
    vi.mocked(isExternalLLMDisabled).mockReturnValueOnce(true);

    await expect(startVoice()).rejects.toThrow('External models are disabled');
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  });

  it('refuses when the phone is not installed', async () => {
    await expect(startVoice()).rejects.toThrow('not installed');
    expect(vi.mocked(spawn)).not.toHaveBeenCalled();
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
});

describe('callActive', () => {
  it('is true while the bridge call file names a live process', () => {
    const child = sleeper();
    mkdirSync(phonePaths().bridgeDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(phonePaths().bridgeDir, 'call'), String(child.pid));

    expect(callActive()).toBe(true);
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

  it('counts a failed session check as absent, so the bridge is not marked', async () => {
    let inCall = true;
    const markBlocked = vi.fn();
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
      }),
      stop.signal,
    );

    await sleep(40);
    inCall = false;
    stop.abort();
    await run;

    expect(markBlocked).not.toHaveBeenCalled();
  });
});
