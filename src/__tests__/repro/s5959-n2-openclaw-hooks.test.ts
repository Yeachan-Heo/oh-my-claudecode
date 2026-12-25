/**
 * Reproduction of the finding D128-N1 (review range s5959-n2): with OpenClaw on, the session-start and
 * keyword-detector hook scripts never call wakeOpenClaw, so their events never reach the gateway. The gateway here is
 * a fake command in PATH that appends a line to a log file. The correct behavior is that the hook wakes the gateway.
 */
import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ENV_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'PATH', 'OMC_OPENCLAW', 'OMC_OPENCLAW_CONFIG', 'OMC_S5959N2_LOG'] as const;

describe('[D128-N1] OpenClaw wake from the session-start and keyword-detector hooks (s5959-n2)', () => {
  let tempRoot = '';
  let logPath = '';
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tempRoot = mkdtempSync(join(tmpdir(), 's5959n2-openclaw-'));
    const home = join(tempRoot, 'home');
    const bin = join(tempRoot, 'bin');
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    logPath = join(tempRoot, 'gateway.log');
    // Atrapy: the fake gateway command records the wake; a real claude, codex or tmux must not be reached.
    writeFileSync(join(bin, 'omc-brama-s5959n2'), '#!/bin/sh\necho wake >> "$OMC_S5959N2_LOG"\nexit 0\n');
    chmodSync(join(bin, 'omc-brama-s5959n2'), 0o755);
    for (const name of ['claude', 'codex', 'tmux', 'docker']) {
      writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n');
      chmodSync(join(bin, name), 0o755);
    }
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
    delete process.env.CLAUDECODE;
    process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ''}`;
    process.env.OMC_S5959N2_LOG = logPath;
    process.env.OMC_OPENCLAW = '1';
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function enableHook(event: 'session-start' | 'keyword-detector'): void {
    const configPath = join(tempRoot, 'omc_config.openclaw.json');
    writeFileSync(configPath, JSON.stringify({
      enabled: true,
      gateways: { brama: { type: 'command', command: 'omc-brama-s5959n2', timeout: 5000 } },
      hooks: { [event]: { gateway: 'brama', instruction: 'wake', enabled: true } },
    }));
    process.env.OMC_OPENCLAW_CONFIG = configPath;
  }

  function runHook(script: string, payload: Record<string, unknown>): void {
    const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts', script)], {
      input: JSON.stringify({ cwd: tempRoot, ...payload }),
      cwd: tempRoot,
      env: process.env,
      encoding: 'utf-8',
      timeout: 60_000,
    });
    expect(result.error).toBeUndefined();
  }

  it('[D128-N1] the session-start hook wakes the OpenClaw gateway', async () => {
    enableHook('session-start');

    runHook('session-start.mjs', { session_id: 's5959n2-start', source: 'startup' });

    // The wake is a detached process: wait for its log line instead of reading it right after the hook exits.
    await vi.waitFor(() => expect(existsSync(logPath) ? readFileSync(logPath, 'utf-8') : '').toContain('wake'), { timeout: 10_000 });
  });

  it('[D128-N1] the keyword-detector hook wakes the OpenClaw gateway on a keyword prompt', async () => {
    enableHook('keyword-detector');

    runHook('keyword-detector.mjs', { session_id: 's5959n2-keyword', prompt: 'ralph fix the build' });

    // The wake is a detached process: wait for its log line instead of reading it right after the hook exits.
    await vi.waitFor(() => expect(existsSync(logPath) ? readFileSync(logPath, 'utf-8') : '').toContain('wake'), { timeout: 10_000 });
  });
});
