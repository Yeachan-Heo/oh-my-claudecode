import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireFileLockSync, releaseFileLockSync } from '../../lib/file-lock.js';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { readPhoneConfig, writePhoneConfig } from '../config.js';
import { phonePaths } from '../paths.js';
import { callActive, venvPythonOf, voiceEnvironment } from '../process.js';
import { phoneSessionKey } from '../permissions.js';
import { readSecrets, secretsForModel, writeSecrets } from '../secrets.js';
import { buildSessionSettings } from '../session-settings.js';
import type { Readiness, DriverContext, SessionDriver } from '../session-driver.js';
import { runTrial, trySessionDir, tryAccess, tryBridgeDir, tryLauncher } from '../try.js';

const run = vi.hoisted(() => ({
  calls: [] as { file: string; args: string[]; env: NodeJS.ProcessEnv }[],
  error: null as Error | null,
  stdout: '',
  stderr: '',
  /** With hold, the process ends only when the test calls finish: the trial stays running meanwhile. */
  hold: false,
  finish: null as (() => void) | null,
}));

/** The coordinator's open permission requests of the phone session, and the decisions the trial gives them. */
const coordinator = vi.hoisted(() => ({
  open: [] as Array<{ request_id: string; tool_name: string; tool_input: unknown; created_at: string }>,
  decided: [] as Array<{ request_id: string; decision: string; message?: string }>,
  /** The session key each listing asked for. */
  listed: [] as string[],
}));

/**
 * Set per test. The stand-in for session-settings.ts: with banned, the settings deny the write tools; without, they do not.
 * The real buildSessionSettings must honour BridgeAccess.deny for the trial to start.
 */
const settings = vi.hoisted(() => ({ banned: false }));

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
        run.calls.push({ file, args, env: options.env ?? {} });
        const finish = () => callback(run.error, run.stdout, run.stderr);
        if (run.hold) run.finish = finish;
        else queueMicrotask(finish);
        return {} as ChildProcess;
      },
    ),
  };
});
vi.mock('../../lib/security-config.js', () => ({ isExternalLLMDisabled: vi.fn(() => false) }));
vi.mock('../../coordinator/gates.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../coordinator/gates.js')>();
  return {
    ...actual,
    listPermissionRequests: (session: string) => {
      coordinator.listed.push(session);
      return { requests: [...coordinator.open], gates: true };
    },
    decidePermission: (args: Record<string, unknown>) => {
      coordinator.open = coordinator.open.filter((item) => item.request_id !== args.request_id);
      coordinator.decided.push({
        request_id: String(args.request_id),
        decision: String(args.decision),
        message: typeof args.message === 'string' ? args.message : undefined,
      });
      return { decided: true };
    },
  };
});
vi.mock('../process.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../process.js')>();
  return { ...actual, callActive: vi.fn(() => false) };
});
vi.mock('../session-settings.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../session-settings.js')>();
  return {
    ...real,
    buildSessionSettings: (ctx: DriverContext, access: Parameters<typeof real.buildSessionSettings>[1]) => {
      const built = real.buildSessionSettings(ctx, access);
      const writeTools = ['Edit', 'Write', 'NotebookEdit'];
      const rest = built.permissions.deny.filter((rule) => !writeTools.includes(rule));
      built.permissions.deny = settings.banned ? [...rest, ...writeTools] : rest;
      return built;
    },
  };
});

const LIVEKIT_URL = 'wss://livekit.test.invalid';
const LIVEKIT_KEY = 'lk-test-key-0001';
const LIVEKIT_SECRET = 'lk-test-secret-0001';
const OPENAI_KEY = 'sk-test-openai-0001';
const FISH_KEY = 'fish-test-key-0001';
const ANTHROPIC_KEY = 'sk-ant-test-0001';
const SIP_PASSWORD = 'sip-test-password-0001';
const ENV_KEYS = ['OMC_HOME', 'XDG_RUNTIME_DIR', 'CLAUDE_CONFIG_DIR'] as const;
const saved: Record<string, string | undefined> = {};
let root: string;

const SUMMARY = {
  turns: 7,
  silence_median_ms: 1200,
  silence_p90_ms: 2400,
  silence_max_ms: 3100,
  unanswered: 0,
};

function fakeDriver(readiness: Readiness = { ok: true }) {
  const ensureWaiting = vi.fn(async (_ctx: DriverContext, _waits: { liveMs: number; startMs: number }) => readiness);
  const driver: SessionDriver = {
    prepare: vi.fn(async () => {}),
    ensureWaiting,
    status: vi.fn(async () => 'waiting' as const),
    stop: vi.fn(async () => {}),
  };
  return { driver, ensureWaiting };
}

/** The installed version with a venv Python and its install mark; try_call.py is never run, the tests capture the call. */
function installFixture(dir: string = phonePaths(getRuntimePackageVersion()).versionDir as string): string {
  mkdirSync(join(dir, 'venv', 'bin'), { recursive: true });
  writeFileSync(venvPythonOf(dir), '');
  writeFileSync(join(dir, '.installed'), 'digest\n');
  return dir;
}

function summaryLine(): string {
  return `turns 7, median 1200 ms, p90 2400 ms, max 3100 ms, unanswered 0\nWYNIK ${JSON.stringify(SUMMARY)}\n`;
}

beforeEach(() => {
  vi.clearAllMocks();
  settings.banned = false;
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  root = mkdtempSync(join(tmpdir(), 'omc-phone-try-'));
  process.env.OMC_HOME = join(root, 'omc');
  process.env.XDG_RUNTIME_DIR = join(root, 'runtime');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  run.calls.length = 0;
  run.error = null;
  run.stdout = summaryLine();
  run.stderr = '';
  run.hold = false;
  run.finish = null;
  coordinator.open = [];
  coordinator.decided = [];
  coordinator.listed = [];
  vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
  vi.mocked(callActive).mockReturnValue(false);
  installFixture();
  writePhoneConfig({ livekitUrl: LIVEKIT_URL, language: 'pl-PL' });
  writeSecrets({
    LIVEKIT_API_KEY: LIVEKIT_KEY,
    LIVEKIT_API_SECRET: LIVEKIT_SECRET,
    OPENAI_API_KEY: OPENAI_KEY,
    FISH_API_KEY: FISH_KEY,
    OMC_PHONE_SIP_PASSWORD: SIP_PASSWORD,
  });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('runTrial', () => {
  it('refuses while a phone call is in progress, and starts nothing', async () => {
    settings.banned = true;
    vi.mocked(callActive).mockReturnValueOnce(true);
    const { driver, ensureWaiting } = fakeDriver();

    expect(await runTrial(driver)).toMatchObject({ ok: false, reason: 'active' });
    expect(ensureWaiting).not.toHaveBeenCalled();
    expect(run.calls).toHaveLength(0);
  });

  it('refuses when the session settings do not deny Edit, Write and NotebookEdit, and starts nothing', async () => {
    const { driver, ensureWaiting } = fakeDriver();

    const result = await runTrial(driver);

    expect(result).toMatchObject({ ok: false, reason: 'no_write_ban' });
    if (result.ok) throw new Error('expected a refusal');
    expect(result.hint).toContain('Edit, Write, NotebookEdit');
    expect(ensureWaiting).not.toHaveBeenCalled();
    expect(run.calls).toHaveLength(0);
  });

  it('names a missing key without its value, and starts nothing', async () => {
    settings.banned = true;
    writeSecrets({ LIVEKIT_API_KEY: LIVEKIT_KEY, LIVEKIT_API_SECRET: LIVEKIT_SECRET, OPENAI_API_KEY: OPENAI_KEY });
    const { driver, ensureWaiting } = fakeDriver();

    const result = await runTrial(driver);

    expect(result).toMatchObject({ ok: false, reason: 'keys_missing' });
    if (result.ok) throw new Error('expected a refusal');
    expect(result.hint).toContain('FISH_API_KEY');
    expect(result.hint).not.toContain(LIVEKIT_SECRET);
    expect(ensureWaiting).not.toHaveBeenCalled();
  });

  it('gives the reason and the hint of a session that is not ready, and runs nothing', async () => {
    settings.banned = true;
    const hint = 'Run cd /home/user/.omc/phone/session-try && claude, accept the trust question, then exit.';
    const { driver } = fakeDriver({ ok: false, reason: 'untrusted', hint });

    expect(await runTrial(driver)).toEqual({ ok: false, reason: 'untrusted', hint });
    expect(run.calls).toHaveLength(0);
  });

  it('checks the session under its own name and purpose, with its own folder and bridge inbox', async () => {
    settings.banned = true;
    const { driver, ensureWaiting } = fakeDriver();

    expect(await runTrial(driver)).toMatchObject({ ok: true });

    const [ctx, waits] = ensureWaiting.mock.calls[0];
    expect(waits).toEqual({ liveMs: 120_000, startMs: 60_000 });
    expect(ctx).toMatchObject({
      sessionName: 'omc-phone-try',
      purpose: 'try',
      sessionDir: trySessionDir(),
      bridgeDir: tryBridgeDir(),
      bridgeCommand: tryLauncher(),
    });
    expect(trySessionDir()).not.toBe(phonePaths().sessionDir);
    expect(tryBridgeDir()).not.toBe(phonePaths().bridgeDir);
  });

  it('runs try_call.py, not dial.py, on the trial inbox, and never on the phone inbox', async () => {
    settings.banned = true;
    const { driver } = fakeDriver();

    const result = await runTrial(driver);

    expect(result).toEqual({ ok: true, summary: SUMMARY });
    expect(run.calls).toHaveLength(1);
    const [call] = run.calls;
    expect(call.file).toBe(venvPythonOf(phonePaths(getRuntimePackageVersion()).versionDir as string));
    expect(call.args).toHaveLength(1);
    expect(call.args[0].endsWith('try_call.py')).toBe(true);
    expect(call.args[0].endsWith('dial.py')).toBe(false);
    expect(call.env.OMC_PHONE_BRIDGE_DIR).toBe(tryBridgeDir());
    expect(call.env.OMC_PHONE_BRIDGE_DIR).not.toBe(phonePaths().bridgeDir);
  });

  it('gives the trial the environment of the voice process, with the keys of its model', async () => {
    settings.banned = true;
    const { driver } = fakeDriver();

    await runTrial(driver);

    const config = readPhoneConfig();
    expect(run.calls[0].env).toMatchObject({
      ...voiceEnvironment(config, secretsForModel(config.model, readSecrets()), phonePaths(), process.env),
      OMC_PHONE_BRIDGE_DIR: tryBridgeDir(),
    });
    expect(run.calls[0].env).toMatchObject({ LIVEKIT_API_KEY: LIVEKIT_KEY, FISH_API_KEY: FISH_KEY });
    expect(JSON.stringify(run.calls[0].args)).not.toContain(LIVEKIT_KEY);
  });

  it('never passes the incoming PIN of the phone to the trial', async () => {
    settings.banned = true;
    // With incoming calls on, the PIN reaches the voice environment, so only the trial's own removal keeps it out.
    writePhoneConfig({ incomingCall: true });
    const file = phonePaths().secretsFile;
    writeFileSync(file, `${readFileSync(file, 'utf8')}OMC_PHONE_INCOMING_PIN=pin-test-0001\n`);
    const { driver } = fakeDriver();

    await runTrial(driver);

    expect(run.calls[0].env).not.toHaveProperty('OMC_PHONE_INCOMING_PIN');
    expect(JSON.stringify(run.calls[0].env)).not.toContain('pin-test-0001');
  });

  it('gives a claude-api trial its Anthropic key, and another model none', async () => {
    settings.banned = true;
    writeSecrets({
      LIVEKIT_API_KEY: LIVEKIT_KEY,
      LIVEKIT_API_SECRET: LIVEKIT_SECRET,
      OPENAI_API_KEY: OPENAI_KEY,
      FISH_API_KEY: FISH_KEY,
      OMC_PHONE_SIP_PASSWORD: SIP_PASSWORD,
      ANTHROPIC_API_KEY: ANTHROPIC_KEY,
    });
    const { driver } = fakeDriver();

    writePhoneConfig({ model: 'claude-api' });
    expect(await runTrial(driver)).toMatchObject({ ok: true });
    expect(run.calls[0].env.ANTHROPIC_API_KEY).toBe(ANTHROPIC_KEY);

    writePhoneConfig({ model: 'openai' });
    expect(await runTrial(driver)).toMatchObject({ ok: true });
    expect(run.calls[1].env).not.toHaveProperty('ANTHROPIC_API_KEY');
  });

  it('names the Anthropic key that a claude-api trial lacks, and starts nothing', async () => {
    settings.banned = true;
    writePhoneConfig({ model: 'claude-api' });
    const { driver, ensureWaiting } = fakeDriver();

    const result = await runTrial(driver);

    expect(result).toMatchObject({ ok: false, reason: 'keys_missing' });
    if (result.ok) throw new Error('expected a refusal');
    expect(result.hint).toContain('ANTHROPIC_API_KEY');
    expect(ensureWaiting).not.toHaveBeenCalled();
    expect(run.calls).toHaveLength(0);
  });

  it('writes a launcher for the trial inbox, and leaves the phone launcher alone', async () => {
    settings.banned = true;
    const { driver } = fakeDriver();

    await runTrial(driver);

    const launcher = readFileSync(tryLauncher(), 'utf8');
    expect(launcher).toContain(`export OMC_PHONE_BRIDGE_DIR='${tryBridgeDir()}'`);
    expect(launcher).toContain(`exec '${venvPythonOf(phonePaths(getRuntimePackageVersion()).versionDir as string)}'`);
    expect(existsSync(phonePaths().bridgeLauncher)).toBe(false);
  });

  it('passes a questions file to try_call.py', async () => {
    settings.banned = true;
    const { driver } = fakeDriver();

    await runTrial(driver, { questions: '/tmp/pytania.txt' });

    expect(run.calls[0].args.slice(1)).toEqual(['--questions', '/tmp/pytania.txt']);
  });

  it('accepts a summary with no silence measured', async () => {
    settings.banned = true;
    run.stdout = `WYNIK {"turns":3,"silence_median_ms":null,"silence_p90_ms":null,"silence_max_ms":null,"unanswered":3}\n`;
    const { driver } = fakeDriver();

    expect(await runTrial(driver)).toEqual({
      ok: true,
      summary: { turns: 3, silence_median_ms: null, silence_p90_ms: null, silence_max_ms: null, unanswered: 3 },
    });
  });

  it('reports a run without a result line as a failure', async () => {
    settings.banned = true;
    run.stdout = 'trial failed: KeyError\n';
    const { driver } = fakeDriver();

    expect(await runTrial(driver)).toMatchObject({ ok: false, reason: 'run_failed' });
  });

  it('shows the last line of a failed run with the keys removed', async () => {
    settings.banned = true;
    run.error = new Error('exit 1');
    run.stderr = `starting\nFish refused ${FISH_KEY} for the voice\n`;
    const { driver } = fakeDriver();

    const result = await runTrial(driver);

    expect(result).toMatchObject({ ok: false, reason: 'run_failed' });
    if (result.ok) throw new Error('expected a refusal');
    expect(result.hint).toContain('Fish refused');
    expect(result.hint).not.toContain(FISH_KEY);
  });

  it('refuses a second trial while one holds the lock, and starts nothing', async () => {
    settings.banned = true;
    mkdirSync(phonePaths().runDir, { recursive: true, mode: 0o700 });
    const held = acquireFileLockSync(join(phonePaths().runDir, 'try.lock'));
    expect(held).not.toBeNull();
    const { driver, ensureWaiting } = fakeDriver();

    expect(await runTrial(driver)).toMatchObject({ ok: false, reason: 'locked' });
    expect(ensureWaiting).not.toHaveBeenCalled();
    releaseFileLockSync(held!);
  });

  it('refuses a permission request of the trial at once, while it runs, instead of leaving it to the gate', async () => {
    settings.banned = true;
    run.hold = true;
    coordinator.open.push({
      request_id: 'req-send-1',
      tool_name: 'Bash',
      tool_input: { command: 'sendmail -t < mail.txt' },
      created_at: 'now',
    });
    const { driver } = fakeDriver();

    const trial = runTrial(driver);
    await vi.waitFor(() => expect(coordinator.decided).toHaveLength(1), { timeout: 5_000 });

    expect(coordinator.decided[0]).toMatchObject({ request_id: 'req-send-1', decision: 'deny' });
    expect(coordinator.decided[0].message).toContain('refuses every action that needs permission');
    expect(coordinator.decided[0].message).not.toContain('changes nothing');
    expect(run.finish).not.toBeNull();
    run.hold = false;
    run.finish?.();
    expect(await trial).toMatchObject({ ok: true });
  });

  it("asks the coordinator for the trial's own session key, and the trial session's hook names that key", async () => {
    settings.banned = true;
    run.hold = true;
    coordinator.open.push({
      request_id: 'req-own-key',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf scratch' },
      created_at: 'now',
    });
    const { driver, ensureWaiting } = fakeDriver();

    const trial = runTrial(driver);
    await vi.waitFor(() => expect(coordinator.decided).toHaveLength(1), { timeout: 5_000 });

    expect(coordinator.listed).toContain(phoneSessionKey('try'));
    expect(coordinator.listed).not.toContain(phoneSessionKey());
    const [ctx] = ensureWaiting.mock.calls[0];
    expect(buildSessionSettings(ctx, tryAccess(ctx)).extraEnv.OMC_COORDINATOR_SESSION_KEY).toBe(phoneSessionKey('try'));
    run.hold = false;
    run.finish?.();
    expect(await trial).toMatchObject({ ok: true });
  });

  it('refuses when external models are disabled, and starts nothing', async () => {
    settings.banned = true;
    vi.mocked(isExternalLLMDisabled).mockReturnValueOnce(true);
    const { driver, ensureWaiting } = fakeDriver();

    expect(await runTrial(driver)).toMatchObject({ ok: false, reason: 'external_disabled' });
    expect(ensureWaiting).not.toHaveBeenCalled();
  });
});
