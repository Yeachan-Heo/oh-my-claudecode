import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMobileDoctor } from '../commands/mobile.js';
import type { IntakeRunner } from '../commands/intake.js';

function runnerWith(exitCodes: Record<string, number>): { runner: IntakeRunner; calls: string[] } {
  const calls: string[] = [];
  const runner: IntakeRunner = (cmd, args) => {
    const key = [cmd, ...args].join(' ');
    calls.push(key);
    const status = exitCodes[key] ?? 0;
    return { status, stdout: status === 0 ? 'ok\n' : '', stderr: status === 0 ? '' : 'not found' };
  };
  return { runner, calls };
}

function fakeAdbUnder(sdkRoot: string): string {
  const adb = join(sdkRoot, 'platform-tools', 'adb');
  mkdirSync(join(sdkRoot, 'platform-tools'), { recursive: true });
  writeFileSync(adb, '#!/bin/sh\nexit 0\n');
  return adb;
}

describe('omc mobile doctor finds adb as enable does', () => {
  let root: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  function printed(): string {
    return [...logSpy.mock.calls, ...errorSpy.mock.calls].map((call) => call.join(' ')).join('\n');
  }

  beforeEach(() => {
    root = mkdtempSync(join(realpathSync(tmpdir()), 'omc-mobile-doctor-'));
    // PATH holds a folder without adb, so only the SDK folders can supply one.
    mkdirSync(join(root, 'bin'));
    vi.stubEnv('PATH', join(root, 'bin'));
    vi.stubEnv('ANDROID_HOME', '');
    vi.stubEnv('ANDROID_SDK_ROOT', '');
    vi.stubEnv('HOME', join(root, 'home'));
    vi.stubEnv('LOCALAPPDATA', join(root, 'localappdata'));
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('finds adb under ANDROID_HOME/platform-tools when PATH has none, and runs it from there', () => {
    const sdk = join(root, 'sdk');
    const adb = fakeAdbUnder(sdk);
    vi.stubEnv('ANDROID_HOME', sdk);
    const { runner, calls } = runnerWith({ 'adb version': 127 });

    const code = runMobileDoctor({ platform: 'android' }, runner, 'linux');

    expect(code).toBe(0);
    expect(calls).toContain(`${adb} version`);
    expect(printed()).toContain('adb: ok');
  });

  it('reports adb missing when ANDROID_HOME has no adb, even with adb on PATH, as the server does', () => {
    writeFileSync(join(root, 'bin', 'adb'), '#!/bin/sh\nexit 0\n');
    vi.stubEnv('ANDROID_HOME', join(root, 'empty-sdk'));
    const { runner, calls } = runnerWith({});

    const code = runMobileDoctor({ platform: 'android' }, runner, 'linux');

    expect(code).toBe(1);
    expect(printed()).toContain('adb: missing');
    expect(calls).not.toContain('adb version');
  });

  it('on macOS finds adb in the default SDK folder when PATH has none, and runs it from there', () => {
    const adb = fakeAdbUnder(join(root, 'home', 'Library', 'Android', 'sdk'));
    const { runner, calls } = runnerWith({ 'adb version': 127 });

    const code = runMobileDoctor({ platform: 'android' }, runner, 'darwin');

    expect(code).toBe(0);
    expect(calls).toContain(`${adb} version`);
    expect(printed()).toContain('adb: ok');
  });
});
