import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  let savedConfigDir: string | undefined;
  const env = () => ({ runner: host.runner, platform: 'linux' as const, execPath: '/usr/bin/node', cliPath: '/opt/omc/cli.js' });

  /** Writes the notification config file of the config dir that CLAUDE_CONFIG_DIR points to for this test. */
  function writeNotifications(section: unknown): void {
    const configDir = join(cwd, 'claude-config');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ notifications: section }));
  }

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-team-report-schedule-'));
    host = fakeCrontab();
    savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(cwd, 'claude-config');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    rmSync(cwd, { recursive: true, force: true });
  });

  it('writes the week script and registers it with the crontab marker', () => {
    const result = scheduleTeamReport({ cwd, period: 'week', orgs: ['acme'], repos: [] }, env());

    expect(result.exitCode).toBe(0);
    const install = host.calls.find((c) => c.cmd === 'crontab' && c.args[0] === '-');
    expect(install?.input).toContain('0 8 * * 1 ');
    expect(install?.input).toContain('# omc-cron:team-report-week');

    const script = readFileSync(join(cwd, '.omc', 'cron-scripts', 'team-report-week.sh'), 'utf8');
    expect(script).toContain("'/usr/bin/node' '/opt/omc/cli.js' team-report generate --period week --org acme");
    expect(script).toContain('export OMC_TEAM_REPORT=1');
    expect(readdirSync(join(cwd, '.omc', 'cron-scripts'))).toEqual(['team-report-week.sh']);
  });

  it.skipIf(process.platform === 'win32')('refuses a job script that is a symlink, and writes neither through it nor the crontab', () => {
    const outside = join(cwd, 'outside.txt');
    writeFileSync(outside, 'keep\n');
    mkdirSync(join(cwd, '.omc', 'cron-scripts'), { recursive: true });
    symlinkSync(outside, join(cwd, '.omc', 'cron-scripts', 'team-report-week.sh'));

    const result = scheduleTeamReport({ cwd, period: 'week', orgs: ['acme'], repos: [] }, env());

    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('is a symbolic link');
    expect(readFileSync(outside, 'utf8')).toBe('keep\n');
    expect(host.state.table).toBe('');
  });

  it.skipIf(process.platform === 'win32')('refuses a .omc directory that is a symlink out of the project, and creates nothing outside it', () => {
    const outsideDir = join(cwd, 'elsewhere');
    mkdirSync(outsideDir);
    symlinkSync(outsideDir, join(cwd, '.omc'));

    const result = scheduleTeamReport({ cwd, period: 'week', orgs: ['acme'], repos: [] }, env());

    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('.omc is a symbolic link');
    expect(readdirSync(outsideDir)).toEqual([]);
    expect(host.state.table).toBe('');
  });

  it('exports the config dir when only OMC_CLAUDE_CONFIG_DIR names it, so the job finds the token the schedule accepted', () => {
    const configDir = join(cwd, 'omc-config');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, '.omc-config.json'),
      JSON.stringify({ notifications: { enabled: true, 'discord-bot': { enabled: true, botToken: 'file-token', channelId: '1' } } }),
    );
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    vi.stubEnv('OMC_CLAUDE_CONFIG_DIR', configDir);

    const result = scheduleTeamReport({ cwd, period: 'day', orgs: ['acme'], repos: [], discordChannel: '123456789012345678' }, env());

    expect(result.exitCode).toBe(0);
    const script = readFileSync(join(cwd, '.omc', 'cron-scripts', 'team-report-day.sh'), 'utf8');
    expect(script).toContain(`export CLAUDE_CONFIG_DIR='${configDir}'`);
  });

  it('runs the node and CLI that registered the job, and carries the scheduling PATH for gh', () => {
    vi.stubEnv('PATH', '/opt/gh/bin:/usr/bin:/bin');
    scheduleTeamReport({ cwd, period: 'week', orgs: ['acme'], repos: [] }, env());

    const script = readFileSync(join(cwd, '.omc', 'cron-scripts', 'team-report-week.sh'), 'utf8');
    expect(script).toContain("export PATH='/opt/gh/bin:/usr/bin:/bin'");
    expect(script).toContain("'/usr/bin/node' '/opt/omc/cli.js' team-report generate");
    vi.unstubAllEnvs();
  });

  it('writes no export PATH on win32, where the scheduled task keeps the user PATH, and still runs the node and CLI', () => {
    vi.stubEnv('PATH', 'C:\\Windows\\system32;C:\\Program Files\\GitHub CLI');
    const calls: string[] = [];
    const runner: IntakeRunner = (cmd) => {
      calls.push(cmd);
      if (cmd !== 'schtasks') throw new Error(`unexpected host command in test: ${cmd}`);
      return { status: 0, stdout: '', stderr: '' } satisfies IntakeExecResult;
    };
    const result = scheduleTeamReport({ cwd, period: 'day', orgs: ['acme'], repos: [] }, { ...env(), platform: 'win32', runner });

    expect(result.exitCode).toBe(0);
    expect(calls).toEqual(['schtasks']);
    const script = readFileSync(join(cwd, '.omc', 'cron-scripts', 'team-report-day.sh'), 'utf8');
    expect(script).not.toContain('export PATH');
    expect(script).toContain("'/usr/bin/node' '/opt/omc/cli.js' team-report generate --period day --org acme");
    vi.unstubAllEnvs();
  });

  it('refuses a node path with a single quote and writes neither script nor crontab entry', () => {
    const result = scheduleTeamReport({ cwd, period: 'week', orgs: ['acme'], repos: [] }, { ...env(), execPath: "/opt/a'b/node" });

    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('cannot be written');
    expect(host.calls).toHaveLength(0);
    expect(existsSync(join(cwd, '.omc', 'cron-scripts', 'team-report-week.sh'))).toBe(false);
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
        addedAt: expect.any(String),
      },
    ]);
  });

  it('puts repositories and the Discord channel into the script', () => {
    writeNotifications({ enabled: true, 'discord-bot': { enabled: true, botToken: 'file-token', channelId: '1' } });
    scheduleTeamReport({ cwd, period: 'day', orgs: [], repos: ['acme/api'], discordChannel: '123456789012345678' }, env());
    const script = readFileSync(join(cwd, '.omc', 'cron-scripts', 'team-report-day.sh'), 'utf8');
    expect(script).toContain('--period day --repo acme/api --discord-channel 123456789012345678');
  });

  it('accepts a Discord channel when the token is in the notifications section the job reads, and the script exports that config dir', () => {
    writeNotifications({ enabled: true, 'discord-bot': { enabled: true, botToken: 'file-token', channelId: '1' } });
    const result = scheduleTeamReport({ cwd, period: 'day', orgs: ['acme'], repos: [], discordChannel: '123456789012345678' }, env());
    expect(result.exitCode).toBe(0);
    const script = readFileSync(join(cwd, '.omc', 'cron-scripts', 'team-report-day.sh'), 'utf8');
    expect(script).toContain(`export CLAUDE_CONFIG_DIR='${join(cwd, 'claude-config')}'`);
  });

  it('refuses a Discord channel when the notifications section has no boolean enabled, because the job reads no token from it', () => {
    writeNotifications({ 'discord-bot': { botToken: 'file-token', channelId: '1' } });
    const result = scheduleTeamReport({ cwd, period: 'day', orgs: ['acme'], repos: [], discordChannel: '123456789012345678' }, env());
    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('no Discord bot token reaches a scheduled job');
    expect(host.calls).toHaveLength(0);
  });

  it('refuses an invalid scope before touching the crontab', () => {
    const result = scheduleTeamReport({ cwd, period: 'week', orgs: [], repos: [] }, env());
    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('give at least one --org or --repo');
    expect(host.calls).toHaveLength(0);
  });

  it('refuses a Discord channel when the bot token is only in the environment, and writes nothing', () => {
    vi.stubEnv('OMC_DISCORD_NOTIFIER_BOT_TOKEN', 'env-token');
    const result = scheduleTeamReport({ cwd, period: 'day', orgs: ['acme'], repos: [], discordChannel: '123456789012345678' }, env());
    vi.unstubAllEnvs();
    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('no Discord bot token reaches a scheduled job');
    expect(host.calls).toHaveLength(0);
    expect(existsSync(join(cwd, '.omc', 'cron-scripts', 'team-report-day.sh'))).toBe(false);
  });

  it('refuses week and month on win32 before writing the script, and still schedules day', () => {
    const windows = { ...env(), platform: 'win32' as const, runner: () => { throw new Error('no host command expected'); } };
    for (const period of ['week', 'month'] as const) {
      const result = scheduleTeamReport({ cwd, period, orgs: ['acme'], repos: [] }, windows);
      expect(result.exitCode).toBe(1);
      expect(result.message).toContain('cannot be scheduled on Windows');
      expect(existsSync(join(cwd, '.omc', 'cron-scripts', `team-report-${period}.sh`))).toBe(false);
    }
    const day = scheduleTeamReport({ cwd, period: 'day', orgs: ['acme'], repos: [] }, { ...env(), platform: 'win32', runner: () => ({ status: 0, stdout: '', stderr: '' }) });
    expect(day.exitCode).toBe(0);
  });

  it('refuses a second schedule for the same period', () => {
    scheduleTeamReport({ cwd, period: 'week', orgs: ['acme'], repos: [] }, env());
    const again = scheduleTeamReport({ cwd, period: 'week', orgs: ['acme'], repos: [] }, env());
    expect(again.exitCode).toBe(1);
    expect(again.message).toContain('team-report-week is already scheduled');
  });
});
