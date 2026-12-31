import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IntakeExecResult, IntakeRunner } from '../../cli/commands/intake.js';
import { scheduleTeamReport } from '../schedule.js';

describe('scheduleTeamReport, when the period is already scheduled', () => {
  let cwd: string;
  let savedConfigDir: string | undefined;

  // Any host command succeeds with no output: the second call stops before the host is touched.
  const runner: IntakeRunner = (): IntakeExecResult => ({ status: 0, stdout: '', stderr: '' });
  const env = () => ({ runner, platform: 'linux' as const, execPath: '/usr/bin/node', cliPath: '/opt/omc/cli.js' });

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-team-report-remove-hint-'));
    savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(cwd, 'claude-config');
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('tells the user to remove the job with OMC_CRON=1, because the cron command is registered only with it', () => {
    const first = scheduleTeamReport({ cwd, period: 'week', orgs: ['acme'], repos: [] }, env());
    expect(first.exitCode).toBe(0);

    const again = scheduleTeamReport({ cwd, period: 'week', orgs: ['acme'], repos: [] }, env());

    expect(again.exitCode).toBe(1);
    expect(again.message).toContain('team-report-week is already scheduled');
    expect(again.message).toContain('OMC_CRON=1 omc cron remove team-report-week');
  });
});
