import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireFileLockSync, releaseFileLockSync } from '../../lib/file-lock.js';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { placeCall } from '../call.js';
import { writePhoneConfig } from '../config.js';
import { livekitDir } from '../livekit.js';
import { phonePaths } from '../paths.js';
import { callActive, venvPythonOf, voiceRunning, voiceVersionDir } from '../process.js';
import { writeSecrets } from '../secrets.js';
import type { Readiness, SessionDriver } from '../session-driver.js';

const dial = vi.hoisted(() => ({
  calls: [] as { file: string; args: string[]; env: NodeJS.ProcessEnv }[],
  error: null as Error | null,
  stderr: '',
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: vi.fn(
      (
        file: string,
        args: string[],
        options: { env?: NodeJS.ProcessEnv },
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        dial.calls.push({ file, args, env: options.env ?? {} });
        queueMicrotask(() => callback(dial.error, '', dial.stderr));
        return {} as ChildProcess;
      },
    ),
  };
});
vi.mock('../../lib/security-config.js', () => ({ isExternalLLMDisabled: vi.fn(() => false) }));
vi.mock('../process.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../process.js')>();
  return {
    ...actual,
    callActive: vi.fn(() => false),
    voiceRunning: vi.fn(() => true),
    voiceVersionDir: vi.fn(actual.voiceVersionDir),
  };
});

const LIVEKIT_URL = 'wss://livekit.test.invalid';
const OWNER = '+48500100200';
const OTHER_OWNER = '+48600300400';
const LIVEKIT_KEY = 'lk-test-key-0001';
const LIVEKIT_SECRET = 'lk-test-secret-0001';
const OPENAI_KEY = 'sk-test-openai-0001';
const OWN_KEY = 'own-api-key-0001';
const OWN_SECRET = 'own-api-secret-0001';
const HOUR_LIMIT = 10;
const ENV_KEYS = ['OMC_HOME', 'XDG_RUNTIME_DIR', 'CLAUDE_CONFIG_DIR'] as const;
const saved: Record<string, string | undefined> = {};
let root: string;

function fakeDriver(readiness: Readiness = { ok: true }) {
  const ensureWaiting = vi.fn(async () => readiness);
  const driver: SessionDriver = {
    prepare: vi.fn(async () => {}),
    ensureWaiting,
    status: vi.fn(async () => 'waiting' as const),
    stop: vi.fn(async () => {}),
  };
  return { driver, ensureWaiting };
}

/** The installed version with a venv Python and its install mark; dial.py itself is never run, the tests capture the call. */
function installFixture(dir: string = phonePaths(getRuntimePackageVersion()).versionDir as string): string {
  mkdirSync(join(dir, 'venv', 'bin'), { recursive: true });
  writeFileSync(venvPythonOf(dir), '');
  writeFileSync(join(dir, '.installed'), 'digest\n');
  return dir;
}

function writeHourly(times: number[]): void {
  mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
  writeFileSync(phonePaths().hourlyCountFile, JSON.stringify(times));
}

function runtimeOf(): Record<string, unknown> {
  return JSON.parse(readFileSync(phonePaths().runtimeFile, 'utf8')) as Record<string, unknown>;
}

function hourlyCount(): number {
  const file = phonePaths().hourlyCountFile;
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as number[]).length : 0;
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  root = mkdtempSync(join(tmpdir(), 'omc-phone-call-'));
  process.env.OMC_HOME = join(root, 'omc');
  process.env.XDG_RUNTIME_DIR = join(root, 'runtime');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  dial.calls.length = 0;
  dial.error = null;
  dial.stderr = '';
  vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
  vi.mocked(callActive).mockReturnValue(false);
  vi.mocked(voiceRunning).mockReturnValue(true);
  installFixture();
  writePhoneConfig({ livekitUrl: LIVEKIT_URL, language: 'pl-PL' });
  writeSecrets({ LIVEKIT_API_KEY: LIVEKIT_KEY, LIVEKIT_API_SECRET: LIVEKIT_SECRET, OPENAI_API_KEY: OPENAI_KEY });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('placeCall', () => {
  it('refuses while another call holds the lock, and asks nothing; the lock is free after it is released', async () => {
    mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
    const held = acquireFileLockSync(phonePaths().callLockFile);
    expect(held).not.toBeNull();
    const { driver, ensureWaiting } = fakeDriver();

    const refused = await placeCall(driver, { source: 'cli' });

    expect(refused).toMatchObject({ ok: false, reason: 'locked' });
    expect(ensureWaiting).not.toHaveBeenCalled();
    expect(dial.calls).toHaveLength(0);
    releaseFileLockSync(held!);

    expect(await placeCall(driver, { source: 'cli' })).toEqual({ ok: true });
  });

  it('refuses when external models are disabled, and asks nothing', async () => {
    vi.mocked(isExternalLLMDisabled).mockReturnValueOnce(true);
    const { driver, ensureWaiting } = fakeDriver();

    expect(await placeCall(driver, { source: 'agent' })).toMatchObject({ ok: false, reason: 'external_disabled' });
    expect(ensureWaiting).not.toHaveBeenCalled();
    expect(dial.calls).toHaveLength(0);
  });

  it('refuses while a call is in progress', async () => {
    vi.mocked(callActive).mockReturnValueOnce(true);
    const { driver, ensureWaiting } = fakeDriver();

    expect(await placeCall(driver, { source: 'cli' })).toMatchObject({ ok: false, reason: 'active' });
    expect(ensureWaiting).not.toHaveBeenCalled();
  });

  it('refuses when the voice process is down', async () => {
    vi.mocked(voiceRunning).mockReturnValueOnce(false);
    const { driver, ensureWaiting } = fakeDriver();

    expect(await placeCall(driver, { source: 'cli' })).toMatchObject({ ok: false, reason: 'voice_down' });
    expect(ensureWaiting).not.toHaveBeenCalled();
    expect(dial.calls).toHaveLength(0);
  });

  it('dials an agent call once the session is ready, and counts it', async () => {
    const { driver, ensureWaiting } = fakeDriver();

    expect(await placeCall(driver, { source: 'agent' })).toEqual({ ok: true });

    expect(ensureWaiting).toHaveBeenCalledWith(expect.objectContaining({ sessionName: 'omc-phone', purpose: 'call' }), {
      liveMs: 120_000,
      startMs: 60_000,
    });
    expect(dial.calls).toHaveLength(1);
    const [call] = dial.calls;
    expect(call.file).toBe(venvPythonOf(phonePaths(getRuntimePackageVersion()).versionDir as string));
    expect(call.args).toHaveLength(1);
    expect(call.args[0].endsWith('dial.py')).toBe(true);
    expect(call.env).toMatchObject({ LIVEKIT_URL, LIVEKIT_API_KEY: LIVEKIT_KEY, LIVEKIT_API_SECRET: LIVEKIT_SECRET });
    expect(call.env).not.toHaveProperty('OPENAI_API_KEY');
    expect(JSON.stringify(call.args)).not.toContain(LIVEKIT_KEY);
    expect(hourlyCount()).toBe(1);
  });

  it('dials the own server with its own pair and never the Cloud pair', async () => {
    writePhoneConfig({ livekitUrl: 'ws://127.0.0.1:7880' });
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(livekitDir(), 'keys.json'), JSON.stringify({ apiKey: OWN_KEY, apiSecret: OWN_SECRET }), { mode: 0o600 });
    const before = dial.calls.length;
    const { driver } = fakeDriver();

    expect(await placeCall(driver, { source: 'cli' })).toEqual({ ok: true });

    const env = dial.calls[before].env;
    expect(env).toMatchObject({ LIVEKIT_URL: 'ws://127.0.0.1:7880', LIVEKIT_API_KEY: OWN_KEY, LIVEKIT_API_SECRET: OWN_SECRET });
    expect(JSON.stringify(env)).not.toContain(LIVEKIT_KEY);
  });

  it('refuses an own server without its pair and dials nothing with the Cloud pair', async () => {
    writePhoneConfig({ livekitUrl: 'ws://127.0.0.1:7880' });
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    const before = dial.calls.length;
    const { driver } = fakeDriver();

    expect(await placeCall(driver, { source: 'cli' })).toMatchObject({ ok: false, reason: 'dial_failed' });
    expect(dial.calls.length).toBe(before);
  });

  it('dials a loopback server that omc did not install with the pair in secrets.env', async () => {
    writePhoneConfig({ livekitUrl: 'ws://127.0.0.1:7880' });
    const before = dial.calls.length;
    const { driver } = fakeDriver();

    expect(await placeCall(driver, { source: 'cli' })).toEqual({ ok: true });

    const env = dial.calls[before].env;
    expect(env).toMatchObject({ LIVEKIT_URL: 'ws://127.0.0.1:7880', LIVEKIT_API_KEY: LIVEKIT_KEY, LIVEKIT_API_SECRET: LIVEKIT_SECRET });
  });

  it('writes the settings file from calls.json before each dial, so the next call uses a changed owner number', async () => {
    const { driver } = fakeDriver();
    writePhoneConfig({ ownerNumber: OWNER, storeText: true });
    expect(await placeCall(driver, { source: 'cli' })).toEqual({ ok: true });
    expect(runtimeOf()).toMatchObject({ ownerNumber: OWNER, storeText: true, livekitUrl: LIVEKIT_URL });

    writePhoneConfig({ ownerNumber: OTHER_OWNER, storeText: false });
    expect(await placeCall(driver, { source: 'cli' })).toEqual({ ok: true });
    expect(runtimeOf()).toMatchObject({ ownerNumber: OTHER_OWNER, storeText: false });
    expect(dial.calls).toHaveLength(2);
  });

  it('dials with the venv of the version the voice process uses, not of this package', async () => {
    const running = installFixture(phonePaths('0.0.1-test').versionDir as string);
    vi.mocked(voiceVersionDir).mockReturnValueOnce(running);
    const { driver } = fakeDriver();

    expect(await placeCall(driver, { source: 'cli' })).toEqual({ ok: true });

    expect(dial.calls).toHaveLength(1);
    expect(dial.calls[0].file).toBe(venvPythonOf(running));
    expect(dial.calls[0].args[0]).toBe(join(running, 'dial.py'));
  });

  it('does not count a call from the command line', async () => {
    const { driver } = fakeDriver();

    expect(await placeCall(driver, { source: 'cli' })).toEqual({ ok: true });

    expect(dial.calls).toHaveLength(1);
    expect(hourlyCount()).toBe(0);
  });

  it('refuses the eleventh agent call within an hour, and a refused call is not counted', async () => {
    writeHourly(Array.from({ length: HOUR_LIMIT }, () => Date.now()));
    const { driver, ensureWaiting } = fakeDriver();

    expect(await placeCall(driver, { source: 'agent' })).toMatchObject({ ok: false, reason: 'hour_limit' });
    expect(ensureWaiting).not.toHaveBeenCalled();
    expect(dial.calls).toHaveLength(0);
    expect(hourlyCount()).toBe(HOUR_LIMIT);
  });

  it('does not count calls older than an hour against the limit', async () => {
    writeHourly(Array.from({ length: HOUR_LIMIT }, () => Date.now() - 3_600_001));
    const { driver } = fakeDriver();

    expect(await placeCall(driver, { source: 'agent' })).toEqual({ ok: true });
    expect(hourlyCount()).toBe(1);
  });

  it('refuses an agent call the session cannot answer, dials nothing, and does not count it', async () => {
    const hint = 'The Claude subscription limit is used up.';
    const { driver } = fakeDriver({ ok: false, reason: 'limit', hint });

    expect(await placeCall(driver, { source: 'agent' })).toEqual({ ok: false, reason: 'limit', hint });
    expect(dial.calls).toHaveLength(0);
    expect(hourlyCount()).toBe(0);
  });

  it('dials a missed call with the reason as notice when the session cannot answer', async () => {
    const { driver } = fakeDriver({ ok: false, reason: 'busy', hint: 'The session is busy.' });

    expect(await placeCall(driver, { source: 'missed-call' })).toEqual({ ok: false, reason: 'busy', hint: 'The session is busy.' });

    expect(dial.calls).toHaveLength(1);
    expect(dial.calls[0].args.slice(1)).toEqual(['--notice', 'busy']);
    expect(JSON.stringify(dial.calls[0].args)).not.toContain(LIVEKIT_KEY);
  });

  it('shows the last line of a failed dial with the keys removed, and counts the attempt', async () => {
    dial.error = new Error('exit 1');
    dial.stderr = `connecting\nTwilio refused ${LIVEKIT_KEY}: check Geo permissions\n`;
    const { driver } = fakeDriver();

    const result = await placeCall(driver, { source: 'agent' });

    expect(result).toMatchObject({ ok: false, reason: 'dial_failed' });
    if (result.ok) throw new Error('expected a refusal');
    expect(result.hint).toContain('Geo permissions');
    expect(result.hint).not.toContain(LIVEKIT_KEY);
    expect(hourlyCount()).toBe(1);
  });

  it('refuses when LiveKit keys are missing, and dials nothing', async () => {
    writeSecrets({});
    const { driver, ensureWaiting } = fakeDriver();

    expect(await placeCall(driver, { source: 'agent' })).toMatchObject({ ok: false, reason: 'dial_failed' });
    expect(ensureWaiting).not.toHaveBeenCalled();
    expect(dial.calls).toHaveLength(0);
  });
});
