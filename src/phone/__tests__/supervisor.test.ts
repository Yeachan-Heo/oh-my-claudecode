import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { writePhoneConfig, type PhoneConfig } from '../config.js';
import { phonePaths } from '../paths.js';
import { venvPythonOf } from '../process.js';
import { writeSecrets } from '../secrets.js';
import type { SessionDriver } from '../session-driver.js';
import { runVoiceSupervisor } from '../supervisor.js';
import { callsConfigPath } from '../../voice/calls/config.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const real = await vi.importActual<typeof import('node:child_process')>('node:child_process');
const ENV_KEYS = [
  'OMC_HOME',
  'XDG_RUNTIME_DIR',
  'CLAUDE_CONFIG_DIR',
  'HOME',
  'USERPROFILE',
  'ANTHROPIC_API_KEY',
  'LIVEKIT_API_KEY',
] as const;
const saved: Record<string, string | undefined> = {};
const started: ChildProcess[] = [];
let root: string;

/** Makes the next spawn of the voice process run `script` in node; the environment it gets is the one supervisor built. */
function nextSpawnRuns(script: string): void {
  vi.mocked(spawn).mockImplementationOnce(((_command: string, _args: readonly string[], options: SpawnOptions) => {
    const child = real.spawn(process.execPath, ['-e', script], options);
    started.push(child);
    return child;
  }) as unknown as typeof spawn);
}

/** This package's version, installed: a venv Python and the install mark, which runVoiceSupervisor requires. */
function installFixture(): void {
  const dir = phonePaths(getRuntimePackageVersion()).versionDir as string;
  mkdirSync(join(dir, 'venv', 'bin'), { recursive: true });
  writeFileSync(venvPythonOf(dir), '');
  writeFileSync(join(dir, '.installed'), 'digest\n');
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await sleep(10);
  }
}

/**
 * Runs the supervisor with the phone set to `model` and the keys stored in secrets.env. The voice process writes whether
 * it has each key in its environment, then waits for SIGTERM. Returns those presence flags; no key value leaves the test.
 */
async function voiceKeysOf(model: PhoneConfig['model']): Promise<Record<string, boolean>> {
  mkdirSync(dirname(callsConfigPath()), { recursive: true });
  writeFileSync(callsConfigPath(), JSON.stringify({ defaultMode: 'classic', port: 8080 }));
  writePhoneConfig({ model, livekitUrl: 'wss://phone.example.test' });
  writeSecrets({ ANTHROPIC_API_KEY: 'sk-test-anthropic-0001', LIVEKIT_API_KEY: 'lk-test-key-0001' });
  installFixture();

  const report = join(root, 'voice-keys.json');
  const ready = join(root, 'voice-ready');
  nextSpawnRuns(
    [
      "const fs = require('node:fs');",
      `const names = ['ANTHROPIC_API_KEY', 'LIVEKIT_API_KEY'];`,
      `fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify(Object.fromEntries(names.map((name) => [name, name in process.env]))));`,
      `fs.writeFileSync(${JSON.stringify(ready)}, '');`,
      "process.on('SIGTERM', () => process.exit(0));",
      'setInterval(() => {}, 1000);',
    ].join(' '),
  );
  const driver: SessionDriver = {
    prepare: vi.fn(async () => {}),
    ensureWaiting: vi.fn(async () => ({ ok: true as const })),
    status: vi.fn(async () => 'waiting' as const),
    stop: vi.fn(async () => {}),
  };

  const run = runVoiceSupervisor({ driver });
  await waitFor(() => existsSync(ready));
  process.kill(process.pid, 'SIGTERM');
  await run;
  return JSON.parse(readFileSync(report, 'utf8')) as Record<string, boolean>;
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  root = mkdtempSync(join(realpathSync.native(tmpdir()), 'omc-phone-supervisor-'));
  process.env.OMC_HOME = join(root, 'omc');
  process.env.XDG_RUNTIME_DIR = join(root, 'runtime');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  // The phone files live under the home directory, so the test never sees the real ones.
  process.env.HOME = join(root, 'home');
  process.env.USERPROFILE = join(root, 'home');
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.LIVEKIT_API_KEY;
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

describe('runVoiceSupervisor keys', () => {
  it('does not give the Anthropic key to the voice process of model agent, and still gives the other keys', async () => {
    const keys = await voiceKeysOf('agent');

    expect(keys).toEqual({ ANTHROPIC_API_KEY: false, LIVEKIT_API_KEY: true });
  });

  it('gives the Anthropic key to the voice process of model claude-api', async () => {
    const keys = await voiceKeysOf('claude-api');

    expect(keys).toEqual({ ANTHROPIC_API_KEY: true, LIVEKIT_API_KEY: true });
  });
});
