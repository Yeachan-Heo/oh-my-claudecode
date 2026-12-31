/**
 * `omc cron add --prompt-file --until`: an --until that is already past is refused, so no job is registered that would run nothing.
 * The host is a fake crontab, the model is a fake claude binary, and HOME is a temporary directory.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { IntakeRunner } from '../commands/intake.js';

type CronModule = typeof import('../commands/cron.js');

let cron: CronModule;
let sandbox: string;
let cwd: string;
let savedEnv: NodeJS.ProcessEnv;

const unixEnv = (runner: IntakeRunner) => ({ runner, platform: 'linux' as const, execPath: '/usr/bin/node', cliPath: '/opt/omc/bin/omc.js' });

/** Fake `crontab`: an empty table that accepts every write. Any other host command fails the test. */
function fakeHost() {
  const calls: string[] = [];
  const runner: IntakeRunner = (cmd, args) => {
    calls.push(`${cmd} ${args.join(' ')}`);
    if (cmd === 'crontab' && args[0] === '-l') return { status: 1, stdout: '', stderr: 'no crontab for user' };
    if (cmd === 'crontab' && args[0] === '-') return { status: 0, stdout: '', stderr: '' };
    throw new Error(`unexpected host command in test: ${cmd} ${args.join(' ')}`);
  };
  return { runner, calls };
}

beforeAll(async () => {
  sandbox = mkdtempSync(join(tmpdir(), 'omc-cron-until-past-'));
  savedEnv = { ...process.env };
  // Temp HOME and Claude config dir: the notification reader resolves its file at module load.
  process.env.HOME = join(sandbox, 'home');
  process.env.CLAUDE_CONFIG_DIR = join(sandbox, 'home', '.claude');
  mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  cron = await import('../commands/cron.js');
});

afterAll(() => {
  process.env = savedEnv;
  rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
  cwd = mkdtempSync(join(sandbox, 'project-'));
  mkdirSync(join(cwd, '.omc', 'cron-scripts'), { recursive: true });
  writeFileSync(join(cwd, '.omc', 'cron-scripts', 'w.sh'), 'true\n');
  writeFileSync(join(cwd, '.omc', 'cron-scripts', 'w.md'), 'Summarise the output for the owner.\n');
  const claude = join(sandbox, 'claude');
  writeFileSync(claude, '#!/bin/sh\nexit 0\n');
  chmodSync(claude, 0o755);
  process.env.OMC_PROVIDER_CLAUDE_BIN = claude;
});

afterEach(() => {
  delete process.env.OMC_PROVIDER_CLAUDE_BIN;
  rmSync(cwd, { recursive: true, force: true });
});

describe('cron wake: --until must lie in the future', () => {
  it('refuses an --until already past and registers nothing, while a future --until is accepted', () => {
    const host = fakeHost();
    const base = {
      cwd,
      name: 'w',
      cron: '*/5 * * * *',
      script: '.omc/cron-scripts/w.sh',
      platforms: ['telegram'],
      promptFile: '.omc/cron-scripts/w.md',
      maxUsd: 0.5,
      maxTotalUsd: 1,
    };

    const past = cron.addCronJob({ ...base, until: '2000-01-01T00:00:00Z' }, unixEnv(host.runner));
    expect(past.exitCode).toBe(1);
    expect(past.message).toContain('--until is already past');
    expect(host.calls).toEqual([]);
    expect(existsSync(join(cwd, '.omc', 'cron', 'jobs.json'))).toBe(false);

    const future = cron.addCronJob({ ...base, until: '2099-01-01T00:00:00Z' }, unixEnv(host.runner));
    expect(future.exitCode).toBe(0);
  });
});
