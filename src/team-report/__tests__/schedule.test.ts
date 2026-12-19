import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IntakeExecResult, IntakeRunner } from '../../cli/commands/intake.js';
import { listCronJobs } from '../../cli/commands/cron.js';
import { scheduleTeamReport } from '../schedule.js';

/** Fake crontab: an in-memory table. Any other host command fails the test. */
function fakeCrontab() {
  const calls: Array<{ cmd: string; args: string[]; input?: string }> = [];
  const state = { table: '' };
  const runner: IntakeRunner = (cmd, args, options) => {
    calls.push({ cmd, args, input: options.input });
    if (cmd === 'crontab' && args[0] === '-l') {
      return state.table === ''
        ? { status: 1, stdout: '', stderr: 'no crontab for user' }
        : { status: 0, stdout: state.table, stderr: '' };
    }
    if (cmd === 'crontab' && args[0] === '-') {
      state.table = (options.input ?? '').replace(/\n$/, '');
      return { status: 0, stdout: '', stderr: '' } satisfies IntakeExecResult;
    }
    throw new Error(`unexpected host command in test: ${cmd} ${args.join(' ')}`);
  };
  return { runner, state, calls };
}

describe('scheduleTeamReport', () => {
  let cwd: string;
  let host: ReturnType<typeof fakeCrontab>;
  const env = () => ({ runner: host.runner, platform: 'linux' as const, execPath: '/usr/bin/node', cliPath: '/opt/omc/cli.js' });

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-team-report-schedule-'));
    host = fakeCrontab();
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('writes the week script and registers it with the crontab marker', () => {
    const result = scheduleTeamReport({ cwd, period: 'week', orgs: ['acme'], repos: [] }, env());

    expect(result.exitCode).toBe(0);
    const install = host.calls.find((c) => c.cmd === 'crontab' && c.args[0] === '-');
    expect(install?.input).toContain('0 8 * * 1 ');
    expect(install?.input).toContain('# omc-cron:team-report-week');

    const script = readFileSync(join(cwd, '.omc', 'cron-scripts', 'team-report-week.sh'), 'utf8');
    expect(script).toContain('omc team-report generate --period week --org acme');
    expect(script).toContain('export OMC_TEAM_REPORT=1');
  });

  it('registers the job as a cron job that saves its output locally', () => {
    scheduleTeamReport({ cwd, period: 'week', orgs: ['acme'], repos: [] }, env());
    expect(listCronJobs(cwd)).toEqual([
      {
        name: 'team-report-week',
        cron: '0 8 * * 1',
        script: '.omc/cron-scripts/team-report-week.sh',
        deliver: 'local',
        platforms: [],
        timeoutSec: 600,
      },
    ]);
  });

  it('puts repositories and the Discord channel into the script', () => {
    scheduleTeamReport({ cwd, period: 'day', orgs: [], repos: ['acme/api'], discordChannel: '123456789012345678' }, env());
    const script = readFileSync(join(cwd, '.omc', 'cron-scripts', 'team-report-day.sh'), 'utf8');
    expect(script).toContain('--period day --repo acme/api --discord-channel 123456789012345678');
  });

  it('refuses an invalid scope before touching the crontab', () => {
    const result = scheduleTeamReport({ cwd, period: 'week', orgs: [], repos: [] }, env());
    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('give at least one --org or --repo');
    expect(host.calls).toHaveLength(0);
  });

  it('refuses a second schedule for the same period', () => {
    scheduleTeamReport({ cwd, period: 'week', orgs: ['acme'], repos: [] }, env());
    const again = scheduleTeamReport({ cwd, period: 'week', orgs: ['acme'], repos: [] }, env());
    expect(again.exitCode).toBe(1);
    expect(again.message).toContain('team-report-week is already scheduled');
  });
});
