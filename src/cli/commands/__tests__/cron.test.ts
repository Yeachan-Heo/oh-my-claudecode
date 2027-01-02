import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { IntakeExecResult, IntakeRunner } from '../intake.js';

/** A platform result of the fake dispatcher, with the fields a failed or queued send adds. */
type FakeResult = {
  platform: string;
  success: boolean;
  error?: string;
  queued?: boolean;
  retry?: { delivered: 'no' | 'unknown'; refusedKey?: true };
};

// Dispatcher-level fake: the test never sends anything to a real channel.
const dispatchNotifications = vi.fn(async (_config: unknown, event: string) => ({
  event,
  results: [{ platform: 'telegram', success: true }] as FakeResult[],
  anySuccess: true,
}));

vi.mock('../../../notifications/dispatcher.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../notifications/dispatcher.js')>()),
  dispatchNotifications: (...args: unknown[]) => (dispatchNotifications as (...a: unknown[]) => unknown)(...args),
}));

// `cron add` reaches the host through defaultIntakeRunner; the tests that run it through the parser point this at the fake host.
const hostRunner = vi.hoisted(() => ({ runner: undefined as IntakeRunner | undefined }));

vi.mock('../intake.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../intake.js')>()),
  defaultIntakeRunner: (...args: Parameters<IntakeRunner>) => {
    if (!hostRunner.runner) throw new Error('no fake host set for the default runner');
    return hostRunner.runner(...args);
  },
}));

type CronModule = typeof import('../cron.js');

let cron: CronModule;
let sandbox: string;
let cwd: string;
let savedEnv: NodeJS.ProcessEnv;

/** Fake `crontab` and `schtasks`: an in-memory table; any other command fails the test. */
function fakeHost(initialTable = '') {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const state = { table: initialTable, schtasks: [] as string[][] };
  const runner: IntakeRunner = (cmd, args, options) => {
    calls.push({ cmd, args });
    if (cmd === 'crontab' && args[0] === '-l') {
      return state.table === '' ? { status: 1, stdout: '', stderr: 'no crontab for user' } : { status: 0, stdout: state.table, stderr: '' };
    }
    if (cmd === 'crontab' && args[0] === '-') {
      state.table = (options.input ?? '').replace(/\n$/, '');
      return { status: 0, stdout: '', stderr: '' };
    }
    if (cmd === 'schtasks') {
      state.schtasks.push(args);
      return { status: 0, stdout: '', stderr: '' } satisfies IntakeExecResult;
    }
    throw new Error(`unexpected host command in test: ${cmd} ${args.join(' ')}`);
  };
  return { runner, state, calls };
}

function writeScript(relPath: string, body: string): string {
  const abs = join(cwd, relPath);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, body);
  return relPath;
}

function writeNotificationConfig(telegramEnabled: boolean, webhookUrl?: string): void {
  writeFileSync(
    join(process.env.CLAUDE_CONFIG_DIR!, '.omc-config.json'),
    JSON.stringify({
      notifications: {
        enabled: true,
        telegram: { enabled: telegramEnabled, botToken: 'test-token', chatId: 'test-chat' },
        ...(webhookUrl === undefined ? {} : { webhook: { enabled: true, url: webhookUrl } }),
      },
    }),
  );
}

async function runCli(args: string[]): Promise<number> {
  process.exitCode = 0;
  const command = cron.cronCommand();
  await command.parseAsync(args, { from: 'user' });
  const code = process.exitCode ?? 0;
  process.exitCode = 0;
  return Number(code);
}

beforeAll(async () => {
  sandbox = mkdtempSync(join(tmpdir(), 'omc-cron-test-'));
  savedEnv = { ...process.env };
  // Temp HOME and Claude config dir: the notification reader resolves its file at module load.
  process.env.HOME = join(sandbox, 'home');
  process.env.CLAUDE_CONFIG_DIR = join(sandbox, 'home', '.claude');
  mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  cron = await import('../cron.js');
});

afterAll(() => {
  process.env = savedEnv;
  rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
  cwd = mkdtempSync(join(sandbox, 'project-'));
  mkdirSync(join(cwd, '.omc', 'cron-scripts'), { recursive: true });
  dispatchNotifications.mockClear();
  delete process.env.OMC_TELEGRAM;
  delete process.env.OMC_DISCORD;
  delete process.env.OMC_SLACK;
  delete process.env.OMC_WEBHOOK;
  delete process.env.OMC_NOTIFY;
  delete process.env.OMC_NOTIFY_PROFILE;
  writeNotificationConfig(true);
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('cron registration (crontab)', () => {
  it('adds the job next to the intake line and ends it with the job marker', () => {
    const host = fakeHost('0 0 * * * other-job\n*/30 * * * * omc intake run --headless --allow-docket-only --cwd "/x" # omc-intake');
    writeScript('.omc/cron-scripts/disk.sh', 'printf "ok\\n"\n');

    const result = cron.addCronJob(
      { cwd, name: 'disk', cron: '*/5 * * * *', script: '.omc/cron-scripts/disk.sh', platforms: ['telegram'] },
      { runner: host.runner, platform: 'linux', execPath: '/usr/bin/node', cliPath: '/opt/omc/bin/omc.js' },
    );

    expect(result.exitCode).toBe(0);
    const lines = host.state.table.split('\n');
    expect(lines).toContain('0 0 * * * other-job');
    expect(lines.some((line) => line.endsWith('# omc-intake'))).toBe(true);
    const entry = lines.find((line) => line.includes('cron run disk'));
    expect(entry).toMatch(/^\*\/5 \* \* \* \* OMC_CRON=1 \/usr\/bin\/node \/opt\/omc\/bin\/omc\.js cron run disk --cwd "[^"]+" # omc-cron:disk:[0-9a-f]{12}$/);
    expect(entry).toContain(`--cwd "${cwd}"`);
    expect(cron.listCronJobs(cwd).map((job) => job.name)).toEqual(['disk']);
  });

  it('the crontab line runs the real CLI program when OMC_CRON is not set in the parent environment', async () => {
    const host = fakeHost('');
    writeScript('.omc/cron-scripts/quiet.sh', 'true\n');
    const result = cron.addCronJob(
      { cwd, name: 'quiet', cron: '*/5 * * * *', script: '.omc/cron-scripts/quiet.sh', deliver: 'local' },
      { runner: host.runner, platform: 'linux', execPath: '/usr/bin/node', cliPath: '/opt/omc/bin/omc.js' },
    );
    expect(result.exitCode).toBe(0);

    // The scheduler runs the command field of the line through a shell: its leading NAME=value words are the job's environment.
    const entry = host.state.table.split('\n').find((line) => line.includes('cron run quiet')) ?? '';
    const command = /^\S+ \S+ \S+ \S+ \S+ (.*?) # omc-cron:/.exec(entry)?.[1] ?? '';
    const words = (command.match(/"[^"]*"|\S+/g) ?? []).map((word) => word.replace(/^"(.*)"$/, '$1'));
    const lineEnv: Record<string, string> = {};
    while (words.length > 0 && /^[A-Z_]+=/.test(words[0])) {
      const [key, ...value] = words.shift()!.split('=');
      lineEnv[key] = value.join('=');
    }
    expect(lineEnv).toEqual({ OMC_CRON: '1' });
    expect(words.slice(0, 4)).toEqual(['/usr/bin/node', '/opt/omc/bin/omc.js', 'cron', 'run']);

    // The parent environment has no OMC_CRON; only the variables written on the line are set for the job.
    delete process.env.OMC_CRON;
    Object.assign(process.env, lineEnv);
    try {
      vi.resetModules();
      vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
      const { buildProgram } = await import('../../index.js');
      process.exitCode = 0;
      await buildProgram().parseAsync(['node', 'omc.js', ...words.slice(2)], { from: 'node' });
      expect(process.exitCode).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      delete process.env.OMC_CRON;
      process.exitCode = 0;
    }
  });

  it('two projects with a job of the same name keep both crontab lines, and removing one leaves the other', () => {
    const host = fakeHost('');
    const env = { runner: host.runner, platform: 'linux' as const, execPath: '/usr/bin/node', cliPath: '/opt/omc/bin/omc.js' };
    writeScript('.omc/cron-scripts/backup.sh', 'true\n');
    const otherCwd = mkdtempSync(join(sandbox, 'project-'));
    mkdirSync(join(otherCwd, '.omc', 'cron-scripts'), { recursive: true });
    writeFileSync(join(otherCwd, '.omc', 'cron-scripts', 'backup.sh'), 'true\n');

    expect(cron.addCronJob({ cwd, name: 'backup', cron: '0 2 * * *', script: '.omc/cron-scripts/backup.sh', platforms: ['telegram'] }, env).exitCode).toBe(0);
    expect(cron.addCronJob({ cwd: otherCwd, name: 'backup', cron: '0 3 * * *', script: '.omc/cron-scripts/backup.sh', platforms: ['telegram'] }, env).exitCode).toBe(0);
    const backupLines = () => host.state.table.split('\n').filter((line) => line.includes('cron run backup'));
    expect(backupLines()).toHaveLength(2);

    expect(cron.removeCronJob({ cwd: otherCwd, name: 'backup' }, env).exitCode).toBe(0);
    expect(backupLines()).toEqual([expect.stringContaining(`--cwd "${cwd}"`)]);
  });

  it('a crontab line written with the old marker is removed only by the project it runs', () => {
    const legacyHere = `0 4 * * * /usr/bin/node /opt/omc/bin/omc.js cron run disk --cwd "${cwd}" # omc-cron:disk`;
    const legacyElsewhere = '0 4 * * * /usr/bin/node /opt/omc/bin/omc.js cron run disk --cwd "/elsewhere/project" # omc-cron:disk';
    const host = fakeHost(`${legacyHere}\n${legacyElsewhere}`);
    mkdirSync(join(cwd, '.omc', 'cron'), { recursive: true });
    writeFileSync(
      join(cwd, '.omc', 'cron', 'jobs.json'),
      JSON.stringify({ jobs: [{ name: 'disk', cron: '0 4 * * *', script: '.omc/cron-scripts/disk.sh', deliver: 'local', platforms: [], timeoutSec: 120 }] }),
    );

    const result = cron.removeCronJob(
      { cwd, name: 'disk' },
      { runner: host.runner, platform: 'linux', execPath: '/usr/bin/node', cliPath: '/opt/omc/bin/omc.js' },
    );

    expect(result.exitCode).toBe(0);
    expect(host.state.table).toBe(legacyElsewhere);
  });

  it('removes only its own line: intake stays and job "diskx" stays when "disk" is removed', () => {
    const host = fakeHost('*/30 * * * * omc intake run --headless --allow-docket-only --cwd "/x" # omc-intake');
    const env = { runner: host.runner, platform: 'linux' as const, execPath: '/usr/bin/node', cliPath: '/opt/omc/bin/omc.js' };
    writeScript('.omc/cron-scripts/disk.sh', 'true\n');
    writeScript('.omc/cron-scripts/diskx.sh', 'true\n');
    cron.addCronJob({ cwd, name: 'disk', cron: '0 * * * *', script: '.omc/cron-scripts/disk.sh', platforms: ['telegram'] }, env);
    cron.addCronJob({ cwd, name: 'diskx', cron: '0 * * * *', script: '.omc/cron-scripts/diskx.sh', platforms: ['telegram'] }, env);

    const result = cron.removeCronJob({ cwd, name: 'disk' }, env);

    expect(result.exitCode).toBe(0);
    const lines = host.state.table.split('\n');
    expect(lines.some((line) => line.includes('# omc-cron:disk:'))).toBe(false);
    expect(lines.some((line) => line.includes('# omc-cron:diskx:'))).toBe(true);
    expect(lines.some((line) => line.endsWith('# omc-intake'))).toBe(true);
    expect(cron.listCronJobs(cwd).map((job) => job.name)).toEqual(['diskx']);
  });

  it('refuses a script that is a symlink and leaves the registry and crontab unchanged', () => {
    const host = fakeHost('');
    writeScript('scripts/real.sh', 'true\n');
    symlinkSync(join(cwd, 'scripts', 'real.sh'), join(cwd, '.omc', 'cron-scripts', 'link.sh'));

    const result = cron.addCronJob(
      { cwd, name: 'link', cron: '0 * * * *', script: '.omc/cron-scripts/link.sh' },
      { runner: host.runner, platform: 'linux', execPath: '/usr/bin/node', cliPath: '/opt/omc/bin/omc.js' },
    );

    expect(result.exitCode).toBe(1);
    expect(host.calls).toEqual([]);
    expect(cron.listCronJobs(cwd)).toEqual([]);
  });

  it('refuses a script outside .omc/cron-scripts and an unsupported extension', () => {
    const host = fakeHost('');
    const env = { runner: host.runner, platform: 'linux' as const, execPath: '/usr/bin/node', cliPath: '/opt/omc/bin/omc.js' };
    writeScript('scripts/outside.sh', 'true\n');
    writeScript('.omc/cron-scripts/job.rb', 'puts 1\n');

    expect(cron.addCronJob({ cwd, name: 'outside', cron: '0 * * * *', script: 'scripts/outside.sh' }, env).exitCode).toBe(1);
    expect(cron.addCronJob({ cwd, name: 'ruby', cron: '0 * * * *', script: '.omc/cron-scripts/job.rb' }, env).exitCode).toBe(1);
    expect(host.calls).toEqual([]);
    expect(existsSync(join(cwd, '.omc', 'cron', 'jobs.json'))).toBe(false);
  });

  it('registers a Windows scheduled task named "OMC Cron <name>"', () => {
    const host = fakeHost('');
    writeScript('.omc/cron-scripts/disk.sh', 'true\n');

    const result = cron.addCronJob(
      { cwd, name: 'disk', cron: '0 6 * * *', script: '.omc/cron-scripts/disk.sh', platforms: ['telegram'] },
      { runner: host.runner, platform: 'win32', execPath: 'C:\\node.exe', cliPath: 'C:\\omc.js' },
    );

    expect(result.exitCode).toBe(0);
    const create = host.state.schtasks.find((args) => args[0] === '/Create');
    expect(create).toBeDefined();
    expect(create).toContain('/TN');
    expect(create![create!.indexOf('/TN') + 1]).toMatch(/^OMC Cron disk [0-9a-f]{12}$/);
    // The scheduler starts the task with a bare environment: the switch that registers `cron` must be in the /TR command.
    const runCommand = create![create!.indexOf('/TR') + 1];
    expect(runCommand.startsWith('cmd /c "set OMC_CRON=1&& ')).toBe(true);
    expect(runCommand).toContain('cron run disk --cwd');
    expect(host.calls.some((call) => call.cmd === 'crontab')).toBe(false);
  });

  it('deletes the Windows task it created and keeps another project\'s task with the same job name', () => {
    const host = fakeHost('');
    const env = { runner: host.runner, platform: 'win32' as const, execPath: 'C:\\node.exe', cliPath: 'C:\\omc.js' };
    const otherCwd = mkdtempSync(join(sandbox, 'project-'));
    writeScript('.omc/cron-scripts/disk.sh', 'true\n');
    mkdirSync(join(otherCwd, '.omc', 'cron-scripts'), { recursive: true });
    writeFileSync(join(otherCwd, '.omc', 'cron-scripts', 'disk.sh'), 'true\n');

    expect(cron.addCronJob({ cwd, name: 'disk', cron: '0 6 * * *', script: '.omc/cron-scripts/disk.sh', platforms: ['telegram'] }, env).exitCode).toBe(0);
    expect(cron.addCronJob({ cwd: otherCwd, name: 'disk', cron: '0 6 * * *', script: '.omc/cron-scripts/disk.sh', platforms: ['telegram'] }, env).exitCode).toBe(0);
    const taskNames = host.state.schtasks
      .filter((args) => args[0] === '/Create')
      .map((args) => args[args.indexOf('/TN') + 1]);
    expect(taskNames).toHaveLength(2);
    expect(taskNames[0]).not.toBe(taskNames[1]);

    expect(cron.removeCronJob({ cwd, name: 'disk' }, env).exitCode).toBe(0);
    expect(host.state.schtasks.filter((args) => args[0] === '/Delete')).toEqual([
      ['/Delete', '/TN', taskNames[0], '/F'],
    ]);
    expect(cron.listCronJobs(otherCwd).map((job) => job.name)).toEqual(['disk']);
  });
});

describe('omc cron run', () => {
  const unixEnv = (runner: IntakeRunner) => ({ runner, platform: 'linux' as const, execPath: '/usr/bin/node', cliPath: '/opt/omc/bin/omc.js' });

  function registerJob(name: string, body: string, extra: { deliver?: 'notify' | 'local'; platforms?: string[]; timeoutSec?: number } = {}) {
    const host = fakeHost('');
    writeScript(`.omc/cron-scripts/${name}.sh`, body);
    const result = cron.addCronJob({ cwd, name, cron: '*/5 * * * *', script: `.omc/cron-scripts/${name}.sh`, ...extra }, unixEnv(host.runner));
    expect(result.exitCode).toBe(0);
  }

  it('sends the script output as one cron-output event to the telegram platform, exit 0', async () => {
    registerJob('disk', "printf 'disk 91%%\\n'\n", { platforms: ['telegram'] });

    const code = await runCli(['run', 'disk', '--cwd', cwd]);

    expect(code).toBe(0);
    expect(dispatchNotifications).toHaveBeenCalledTimes(1);
    const [, event, payload] = dispatchNotifications.mock.calls[0] as unknown as [unknown, string, { message: string; sessionId: string }];
    expect(event).toBe('cron-output');
    expect(payload.sessionId).toBe('cron:disk');
    expect(payload.message).toContain('disk 91%');
    expect(process.env.OMC_TELEGRAM).toBeUndefined();
  });

  it('narrows the notification to the job platforms, so an enabled adapter is not named', async () => {
    process.env.OMC_NTFY = '1';
    try {
      registerJob('disk', "printf 'disk 91%%\\n'\n", { platforms: ['telegram'] });

      expect(await runCli(['run', 'disk', '--cwd', cwd])).toBe(0);

      const [, , , , platforms] = dispatchNotifications.mock.calls[0] as unknown as [unknown, string, unknown, unknown, Set<string>];
      expect(platforms.has('ntfy')).toBe(false);
    } finally {
      delete process.env.OMC_NTFY;
    }
  });

  it('delivers a discord job through its Discord bot, which shares the OMC_DISCORD switch, and passes only that bot', async () => {
    registerJob('disk', "printf 'disk 91%%\\n'\n", { platforms: ['discord'] });
    process.env.OMC_DISCORD_NOTIFIER_BOT_TOKEN = 'bot-token';
    process.env.OMC_DISCORD_NOTIFIER_CHANNEL = 'channel-1';
    dispatchNotifications.mockResolvedValueOnce({
      event: 'cron-output',
      results: [{ platform: 'discord-bot', success: true }],
      anySuccess: true,
    });
    try {
      expect(await runCli(['run', 'disk', '--cwd', cwd])).toBe(0);
      const [, , , , platforms] = dispatchNotifications.mock.calls[0] as unknown as [unknown, string, unknown, unknown, Set<string>];
      expect([...platforms]).toEqual(['discord-bot']);
    } finally {
      delete process.env.OMC_DISCORD_NOTIFIER_BOT_TOKEN;
      delete process.env.OMC_DISCORD_NOTIFIER_CHANNEL;
    }
  });

  it('delivers a slack job through its Slack bot, which shares the OMC_SLACK switch, and passes only that bot', async () => {
    registerJob('disk', "printf 'disk 91%%\\n'\n", { platforms: ['slack'] });
    process.env.OMC_SLACK_BOT_TOKEN = 'xoxb-test';
    process.env.OMC_SLACK_BOT_CHANNEL = 'C0123';
    dispatchNotifications.mockResolvedValueOnce({
      event: 'cron-output',
      results: [{ platform: 'slack-bot', success: true }],
      anySuccess: true,
    });
    try {
      expect(await runCli(['run', 'disk', '--cwd', cwd])).toBe(0);
      const [, , , , platforms] = dispatchNotifications.mock.calls[0] as unknown as [unknown, string, unknown, unknown, Set<string>];
      expect([...platforms]).toEqual(['slack-bot']);
    } finally {
      delete process.env.OMC_SLACK_BOT_TOKEN;
      delete process.env.OMC_SLACK_BOT_CHANNEL;
    }
  });

  it('a run is delivered only when every platform of the job confirms it; the failing one is named and the output saved', async () => {
    registerJob('disk', "printf 'disk 91%%\\n'\n", { platforms: ['telegram', 'webhook'] });
    dispatchNotifications.mockResolvedValueOnce({
      event: 'cron-output',
      results: [
        { platform: 'telegram', success: true },
        { platform: 'webhook', success: false },
      ],
      anySuccess: true,
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await runCli(['run', 'disk', '--cwd', cwd])).toBe(1);
      expect(errors.mock.calls.join('\n')).toContain('not delivered to webhook');
      expect(errors.mock.calls.join('\n')).not.toContain('telegram');
    } finally {
      errors.mockRestore();
    }
  });

  it('a run exits 0 when every platform of the job confirms it', async () => {
    registerJob('disk', "printf 'disk 91%%\\n'\n", { platforms: ['telegram', 'webhook'] });
    dispatchNotifications.mockResolvedValueOnce({
      event: 'cron-output',
      results: [
        { platform: 'telegram', success: true },
        { platform: 'webhook', success: true },
      ],
      anySuccess: true,
    });

    expect(await runCli(['run', 'disk', '--cwd', cwd])).toBe(0);
  });

  it('a platform whose message the chat queue repeats by itself is delivered: the run exits 0 and names no platform', async () => {
    registerJob('disk', "printf 'disk 91%%\\n'\n", { platforms: ['telegram'] });
    dispatchNotifications.mockResolvedValueOnce({
      event: 'cron-output',
      results: [{ platform: 'telegram', success: false, queued: true }],
      anySuccess: true,
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await runCli(['run', 'disk', '--cwd', cwd])).toBe(0);
      expect(errors.mock.calls.join('\n')).not.toContain('not delivered');
    } finally {
      errors.mockRestore();
    }
  });

  it('a queued platform is not named as undelivered when another platform of the job fails', async () => {
    registerJob('disk', "printf 'disk 91%%\\n'\n", { platforms: ['telegram', 'webhook'] });
    dispatchNotifications.mockResolvedValueOnce({
      event: 'cron-output',
      results: [
        { platform: 'telegram', success: false, queued: true },
        { platform: 'webhook', success: false },
      ],
      anySuccess: true,
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await runCli(['run', 'disk', '--cwd', cwd])).toBe(1);
      expect(errors.mock.calls.join('\n')).toContain('not delivered to webhook');
      expect(errors.mock.calls.join('\n')).not.toContain('telegram');
    } finally {
      errors.mockRestore();
    }
  });

  it('a chat message whose key the platform refused is not delivered: the run exits 1, names the platform and saves the output', async () => {
    registerJob('disk', "printf 'disk 91%%\\n'\n", { platforms: ['telegram'] });
    dispatchNotifications.mockResolvedValueOnce({
      event: 'cron-output',
      results: [{ platform: 'telegram', success: false, error: 'HTTP 401: Unauthorized', queued: true, retry: { delivered: 'no', refusedKey: true } }],
      anySuccess: true,
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await runCli(['run', 'disk', '--cwd', cwd])).toBe(1);
      expect(errors.mock.calls.join('\n')).toContain('not delivered to telegram');
      expect(readFileSync(join(cwd, '.omc', 'cron', 'disk.last.txt'), 'utf8')).toContain('disk 91%');
    } finally {
      errors.mockRestore();
    }
  });

  it('a webhook message the outbox took is not delivered by the outbox alone: the run exits 1 and names the webhook', async () => {
    writeNotificationConfig(true, 'https://example.com/hook');
    registerJob('disk', "printf 'disk 91%%\\n'\n", { platforms: ['webhook'] });
    dispatchNotifications.mockResolvedValueOnce({
      event: 'cron-output',
      results: [{ platform: 'webhook', success: false, error: 'HTTP 503', queued: true }],
      anySuccess: true,
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await runCli(['run', 'disk', '--cwd', cwd])).toBe(1);
      expect(dispatchNotifications).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls.join('\n')).toContain('not delivered to webhook');
    } finally {
      errors.mockRestore();
    }
  });

  it('refuses to register deliver notify without a platform, so no run ends in a delivery failure', () => {
    const host = fakeHost('');
    writeScript('.omc/cron-scripts/disk.sh', "printf 'disk 91%%\\n'\n");

    const result = cron.addCronJob({ cwd, name: 'disk', cron: '*/5 * * * *', script: '.omc/cron-scripts/disk.sh' }, unixEnv(host.runner));

    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('no notification platform');
    expect(host.calls).toEqual([]);
    expect(cron.listCronJobs(cwd)).toEqual([]);
  });

  it('deliver local writes .omc/cron/<name>.last.txt and sends nothing', async () => {
    registerJob('disk', "printf 'disk 91%%\\n'\n", { deliver: 'local' });

    const code = await runCli(['run', 'disk', '--cwd', cwd]);

    expect(code).toBe(0);
    expect(dispatchNotifications).not.toHaveBeenCalled();
    expect(readFileSync(join(cwd, '.omc', 'cron', 'disk.last.txt'), 'utf8')).toContain('disk 91%');
  });

  it('script without output sends nothing and exits 0', async () => {
    registerJob('quiet', 'true\n', { platforms: ['telegram'] });

    const code = await runCli(['run', 'quiet', '--cwd', cwd]);

    expect(code).toBe(0);
    expect(dispatchNotifications).not.toHaveBeenCalled();
  });

  it('a failing script sends one alert with the exit code and the stderr tail, exit 0', async () => {
    registerJob('boom', 'echo boom >&2; exit 3\n', { platforms: ['telegram'] });

    const code = await runCli(['run', 'boom', '--cwd', cwd]);

    expect(code).toBe(0);
    expect(dispatchNotifications).toHaveBeenCalledTimes(1);
    const payload = (dispatchNotifications.mock.calls[0] as unknown as [unknown, string, { message: string }])[2];
    expect(payload.message).toContain('failed (exit 3)');
    expect(payload.message).toContain('boom');
  });

  it('a script that runs past timeoutSec sends a timeout alert', async () => {
    registerJob('slow', 'sleep 5\n', { platforms: ['telegram'], timeoutSec: 1 });

    const code = await runCli(['run', 'slow', '--cwd', cwd]);

    expect(code).toBe(0);
    expect(dispatchNotifications).toHaveBeenCalledTimes(1);
    const payload = (dispatchNotifications.mock.calls[0] as unknown as [unknown, string, { message: string }])[2];
    expect(payload.message).toContain('cron slow failed');
    expect(payload.message).toContain('timed out');
  });

  it('a final {"wakeAgent": false} line silences the output', async () => {
    registerJob('quiet2', "printf 'something\\n{\"wakeAgent\": false}\\n'\n", { platforms: ['telegram'] });

    const code = await runCli(['run', 'quiet2', '--cwd', cwd]);

    expect(code).toBe(0);
    expect(dispatchNotifications).not.toHaveBeenCalled();
  });

  it('caps the delivered output at 3500 bytes', async () => {
    registerJob('big', "head -c 5000 /dev/zero | tr '\\0' a\n", { platforms: ['telegram'] });

    await runCli(['run', 'big', '--cwd', cwd]);

    const payload = (dispatchNotifications.mock.calls[0] as unknown as [unknown, string, { message: string }])[2];
    const longest = Math.max(...(payload.message.match(/a+/g) ?? ['']).map((run) => run.length));
    expect(longest).toBeLessThanOrEqual(3500);
    expect(longest).toBeGreaterThan(3000);
  });

  it('a wakeAgent false line past the 3500-byte cut still silences the output', async () => {
    registerJob('long-quiet', "head -c 4000 /dev/zero | tr '\\0' a; printf '\\n{\"wakeAgent\": false}\\n'\n", { platforms: ['telegram'] });

    expect(await runCli(['run', 'long-quiet', '--cwd', cwd])).toBe(0);

    expect(dispatchNotifications).not.toHaveBeenCalled();
  });

  it('delivers the tail of a script that prints more than 1 MiB, instead of a buffer error', async () => {
    registerJob('chatty', "head -c 2097152 /dev/zero | tr '\\0' a\n", { platforms: ['telegram'] });

    const code = await runCli(['run', 'chatty', '--cwd', cwd]);

    expect(code).toBe(0);
    const payload = (dispatchNotifications.mock.calls[0] as unknown as [unknown, string, { message: string }])[2];
    expect(payload.message).not.toContain('failed');
    expect(payload.message).toMatch(/a{3000,}/);
  });

  it('reports a script whose output exceeds the 8 MiB buffer as too large, not as a failed start', async () => {
    registerJob('huge', "head -c 9437184 /dev/zero | tr '\\0' a\n", { platforms: ['telegram'] });

    await runCli(['run', 'huge', '--cwd', cwd]);

    const payload = (dispatchNotifications.mock.calls[0] as unknown as [unknown, string, { message: string }])[2];
    expect(payload.message).toContain('output larger than 8 MiB');
    expect(payload.message).not.toContain('cannot start');
  });

  it('sends a cron output without the tmux pane of the run, so no chat reply can reach that shell', async () => {
    const savedPane = process.env.TMUX_PANE;
    process.env.TMUX_PANE = '%7';
    try {
      registerJob('paned', 'echo hello\n', { platforms: ['telegram'] });
      await runCli(['run', 'paned', '--cwd', cwd]);
    } finally {
      if (savedPane === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = savedPane;
    }

    const payload = (dispatchNotifications.mock.calls[0] as unknown as [unknown, string, { tmuxPaneId?: string }])[2];
    expect(payload.tmuxPaneId).toBe('');
  });

  it('refuses to run a registered script that was replaced by a symlink', async () => {
    registerJob('swap', 'echo hi\n', { platforms: ['telegram'] });
    const target = writeScript('scripts/evil.sh', 'echo pwned\n');
    rmSync(join(cwd, '.omc', 'cron-scripts', 'swap.sh'));
    symlinkSync(join(cwd, target), join(cwd, '.omc', 'cron-scripts', 'swap.sh'));

    const code = await runCli(['run', 'swap', '--cwd', cwd]);

    expect(code).toBe(1);
    expect(dispatchNotifications).not.toHaveBeenCalled();
  });
});

describe('cron removal on Windows', () => {
  const win32 = { platform: 'win32' as const, execPath: 'node', cliPath: 'omc.js' };

  /** A runner whose schtasks delete fails with status 1, and whose query says whether the task still exists. */
  function failingDelete(taskExists: boolean): IntakeRunner {
    return (cmd, args) => {
      if (cmd === 'schtasks' && args[0] === '/Delete') {
        return { status: 1, stdout: '', stderr: 'ERROR: The system cannot find the file specified.' } satisfies IntakeExecResult;
      }
      if (cmd === 'schtasks' && args[0] === '/Query') {
        return { status: taskExists ? 0 : 1, stdout: '', stderr: '' } satisfies IntakeExecResult;
      }
      throw new Error(`unexpected host command in test: ${cmd} ${args.join(' ')}`);
    };
  }

  it('drops the registry entry of a task that is already gone, so the name can be added again', () => {
    const host = fakeHost('');
    writeScript('.omc/cron-scripts/gone.sh', 'true\n');
    cron.addCronJob({ cwd, name: 'gone', cron: '*/5 * * * *', script: '.omc/cron-scripts/gone.sh', platforms: ['telegram'] }, { ...win32, runner: host.runner });
    expect(cron.listCronJobs(cwd).map((job) => job.name)).toEqual(['gone']);

    const result = cron.removeCronJob({ cwd, name: 'gone' }, { ...win32, runner: failingDelete(false) });

    expect(result.exitCode).toBe(0);
    expect(cron.listCronJobs(cwd)).toEqual([]);
  });

  it('keeps the registry entry when the task still exists and its delete fails', () => {
    const host = fakeHost('');
    writeScript('.omc/cron-scripts/kept.sh', 'true\n');
    cron.addCronJob({ cwd, name: 'kept', cron: '*/5 * * * *', script: '.omc/cron-scripts/kept.sh', platforms: ['telegram'] }, { ...win32, runner: host.runner });

    const result = cron.removeCronJob({ cwd, name: 'kept' }, { ...win32, runner: failingDelete(true) });

    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('schtasks could not delete the task');
    expect(cron.listCronJobs(cwd).map((job) => job.name)).toEqual(['kept']);
  });
});

describe('cron command surface', () => {
  it('list --json prints the registry', async () => {
    const host = fakeHost('');
    writeScript('.omc/cron-scripts/disk.sh', 'true\n');
    cron.addCronJob({ cwd, name: 'disk', cron: '0 * * * *', script: '.omc/cron-scripts/disk.sh', platforms: ['slack'] }, {
      runner: host.runner,
      platform: 'linux',
      execPath: '/usr/bin/node',
      cliPath: '/opt/omc/bin/omc.js',
    });
    const writes: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      writes.push(args.map(String).join(' '));
    });

    await runCli(['list', '--json', '--cwd', cwd]);
    spy.mockRestore();

    const parsed = JSON.parse(writes.join('\n')) as Array<{ name: string; platforms: string[]; timeoutSec: number }>;
    expect(parsed).toEqual([expect.objectContaining({ name: 'disk', platforms: ['slack'], timeoutSec: 120 })]);
  });

  it('rejects an invalid job name and a non-numeric timeout', () => {
    const host = fakeHost('');
    writeScript('.omc/cron-scripts/x.sh', 'true\n');
    const env = { runner: host.runner, platform: 'linux' as const, execPath: '/usr/bin/node', cliPath: '/opt/omc/bin/omc.js' };

    expect(cron.addCronJob({ cwd, name: 'Bad_Name', cron: '0 * * * *', script: '.omc/cron-scripts/x.sh' }, env).exitCode).toBe(1);
    expect(cron.addCronJob({ cwd, name: 'x', cron: '0 * * * *', script: '.omc/cron-scripts/x.sh', timeoutSec: Number.NaN }, env).exitCode).toBe(1);
    expect(host.calls).toEqual([]);
  });

  it('lists a job whose run history cannot be read, with the reason, and the other jobs', async () => {
    writeScript('.omc/cron-scripts/disk.sh', 'true\n');
    const env = { runner: fakeHost('').runner, platform: 'linux' as const, execPath: '/usr/bin/node', cliPath: '/opt/omc/bin/omc.js' };
    expect(cron.addCronJob({ cwd, name: 'disk', cron: '0 * * * *', script: '.omc/cron-scripts/disk.sh', platforms: ['slack'] }, env).exitCode).toBe(0);
    // A history path that is a directory cannot be read as a file.
    mkdirSync(join(cwd, '.omc', 'cron', 'disk.history.jsonl'), { recursive: true });
    const writes: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      writes.push(args.map(String).join(' '));
    });

    const code = await runCli(['list', '--cwd', cwd]);
    spy.mockRestore();

    expect(code).toBe(0);
    expect(writes.join('\n')).toContain('disk');
    expect(writes.join('\n')).toContain('run history cannot be read');
  });

  it('the --allow-silence help warns that the script output can make the model stay silent', () => {
    const add = cron.cronCommand().commands.find((command) => command.name() === 'add');
    const option = add?.options.find((entry) => entry.long === '--allow-silence');

    expect(option?.description).toContain('untrusted');
  });
});

describe('cron wake flags on the command line', () => {
  let fakeDir: string;

  /** A fake `claude`: it stores its stdin, counts its calls and prints reply.json with the exit status in status. */
  function makeFakeClaude(): string {
    const dir = mkdtempSync(join(sandbox, 'fake-claude-'));
    writeFileSync(join(dir, 'reply.json'), JSON.stringify({ is_error: false, result: 'hello', total_cost_usd: 0.1 }));
    writeFileSync(join(dir, 'status'), '0');
    const bin = join(dir, 'claude');
    writeFileSync(bin, [
      '#!/bin/bash',
      `dir='${dir}'`,
      'cat > "$dir/stdin.txt"',
      'echo call >> "$dir/calls.txt"',
      'cat "$dir/reply.json"',
      'exit "$(cat "$dir/status")"',
      '',
    ].join('\n'));
    chmodSync(bin, 0o755);
    return dir;
  }

  function setReply(reply: Record<string, unknown>, status = 0): void {
    writeFileSync(join(fakeDir, 'reply.json'), JSON.stringify(reply));
    writeFileSync(join(fakeDir, 'status'), String(status));
  }

  const modelCalls = () => (existsSync(join(fakeDir, 'calls.txt')) ? readFileSync(join(fakeDir, 'calls.txt'), 'utf8').split('\n').filter(Boolean).length : 0);
  const lastStdin = () => readFileSync(join(fakeDir, 'stdin.txt'), 'utf8');
  const sentMessages = () => dispatchNotifications.mock.calls.map((call) => (call as unknown as [unknown, string, { message: string }])[2].message);
  const finishedStatuses = (name: string) => readFileSync(join(cwd, '.omc', 'cron', `${name}.history.jsonl`), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event: string; status?: string })
    .filter((row) => row.event === 'finished').map((row) => row.status);

  /** A wake job with --allow-silence: its script prints `body`, its prompt is a .md file next to it. */
  function registerWakeJob(name: string, body: string, maxTotalUsd = 1): string {
    writeScript(`.omc/cron-scripts/${name}.sh`, body);
    writeScript(`.omc/cron-scripts/${name}.md`, 'Summarise the output for the owner.\n');
    const env = { runner: fakeHost('').runner, platform: 'linux' as const, execPath: '/usr/bin/node', cliPath: '/opt/omc/bin/omc.js' };
    const result = cron.addCronJob({
      cwd,
      name,
      cron: '*/5 * * * *',
      script: `.omc/cron-scripts/${name}.sh`,
      platforms: ['telegram'],
      promptFile: `.omc/cron-scripts/${name}.md`,
      until: '2099-01-01T00:00:00Z',
      maxUsd: 0.6,
      maxTotalUsd,
      allowSilence: true,
    }, env);
    expect(result.exitCode).toBe(0);
    return result.message;
  }

  beforeEach(() => {
    fakeDir = makeFakeClaude();
    process.env.OMC_PROVIDER_CLAUDE_BIN = join(fakeDir, 'claude');
  });

  afterEach(() => {
    delete process.env.OMC_PROVIDER_CLAUDE_BIN;
    hostRunner.runner = undefined;
  });

  it('add with --model and --allow-silence records both in the registry', async () => {
    hostRunner.runner = fakeHost('').runner;
    writeScript('.omc/cron-scripts/digest.sh', "printf 'disk\\n'\n");
    writeScript('.omc/cron-scripts/digest.md', 'Summarise the output for the owner.\n');

    const code = await runCli([
      'add', '--name', 'digest', '--cron', '*/5 * * * *', '--script', '.omc/cron-scripts/digest.sh', '--platform', 'telegram',
      '--prompt-file', '.omc/cron-scripts/digest.md', '--until', '2099-01-01T00:00:00Z', '--max-usd', '0.5', '--max-total-usd', '1',
      '--model', 'haiku', '--allow-silence', '--cwd', cwd,
    ]);

    expect(code).toBe(0);
    expect(cron.listCronJobs(cwd)[0].wake).toEqual(expect.objectContaining({ model: 'haiku', quiet: true, maxUsd: 0.5, maxTotalUsd: 1 }));
  });

  it('a job added again under the same name starts its total budget again, and the add says so', async () => {
    registerWakeJob('again', "printf 'disk\\n'\n", 1);
    setReply({ is_error: false, result: 'hello', total_cost_usd: 0.9 });
    expect(await runCli(['run', 'again', '--cwd', cwd])).toBe(0);
    expect(modelCalls()).toBe(1);

    const env = { runner: fakeHost('').runner, platform: 'linux' as const, execPath: '/usr/bin/node', cliPath: '/opt/omc/bin/omc.js' };
    expect(cron.removeCronJob({ cwd, name: 'again' }, env).exitCode).toBe(0);
    const message = registerWakeJob('again', "printf 'disk\\n'\n", 1);
    expect(message).toContain('--max-total-usd counts from this registration');

    expect(await runCli(['run', 'again', '--cwd', cwd])).toBe(0);
    expect(modelCalls()).toBe(2);
  });

  it('a truncated script output is sent to the model without the quiet instruction, and a quiet answer is still sent', async () => {
    registerWakeJob('cut', "head -c 4000 /dev/zero | tr '\\0' a\n");
    setReply({ is_error: false, result: 'NOTHING_TO_REPORT', total_cost_usd: 0.1 });

    expect(await runCli(['run', 'cut', '--cwd', cwd])).toBe(0);

    expect(modelCalls()).toBe(1);
    expect(lastStdin()).not.toContain('No message is sent then');
    expect(sentMessages()).toHaveLength(1);
    expect(sentMessages()[0]).toContain('NOTHING_TO_REPORT');
  });

  it('a complete script output with the same quiet answer is sent to nobody', async () => {
    registerWakeJob('short', "printf 'disk\\n'\n");
    setReply({ is_error: false, result: 'NOTHING_TO_REPORT', total_cost_usd: 0.1 });

    expect(await runCli(['run', 'short', '--cwd', cwd])).toBe(0);

    expect(modelCalls()).toBe(1);
    expect(lastStdin()).toContain('No message is sent then');
    expect(sentMessages()).toHaveLength(0);
  });

  it('a failed model call is sent as an alert even with --allow-silence', async () => {
    registerWakeJob('erring', "printf 'disk full\\n'\n");
    setReply({ is_error: true, result: 'boom', total_cost_usd: 0.2 });

    await runCli(['run', 'erring', '--cwd', cwd]);

    expect(sentMessages()).toHaveLength(1);
    expect(sentMessages()[0]).toContain('reported an error');
    expect(finishedStatuses('erring')).toEqual(['failed']);
  });

  it('the budget notice is sent even with --allow-silence, and the run makes no model call', async () => {
    registerWakeJob('spent', "printf 'disk\\n'\n", 1);
    setReply({ is_error: false, result: 'NOTHING_TO_REPORT', total_cost_usd: 0.5 });

    await runCli(['run', 'spent', '--cwd', cwd]);
    expect(sentMessages()).toHaveLength(0);

    // 0.5 spent: 0.5 + 0.6 is over the total of 1, so this run sends one notice and calls no model.
    await runCli(['run', 'spent', '--cwd', cwd]);

    expect(modelCalls()).toBe(1);
    expect(sentMessages()).toHaveLength(1);
    expect(sentMessages()[0]).toContain('budget of $1 would be exceeded');
    expect(finishedStatuses('spent')).toEqual(['quiet', 'budget']);
  });

  it('a cost ledger that cannot be read stops the run before the model, with --allow-silence', async () => {
    registerWakeJob('ledger', "printf 'disk\\n'\n");
    mkdirSync(join(cwd, '.omc', 'cron', 'ledger.runs.jsonl'), { recursive: true });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const code = await runCli(['run', 'ledger', '--cwd', cwd]);
    errors.mockRestore();

    expect(code).toBe(1);
    expect(modelCalls()).toBe(0);
    expect(sentMessages()).toHaveLength(0);
    expect(finishedStatuses('ledger')).toEqual(['failed']);
  });

  it('a call that never started books cost 0 in the ledger, and sends the start failure as an alert', async () => {
    registerWakeJob('missing', "printf 'disk\\n'\n");
    // The run starts the claude path stored by add. Once that file is gone, and OMC_PROVIDER_CLAUDE_BIN names a path that does not exist, the start fails.
    rmSync(join(fakeDir, 'claude'));
    process.env.OMC_PROVIDER_CLAUDE_BIN = join(fakeDir, 'no-such-claude');

    await runCli(['run', 'missing', '--cwd', cwd]);

    expect(modelCalls()).toBe(0);
    expect(sentMessages()).toHaveLength(1);
    expect(sentMessages()[0]).toContain('cannot start claude');
    const rows = readFileSync(join(cwd, '.omc', 'cron', 'missing.runs.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { event: string; total_cost_usd?: number });
    expect(rows.find((row) => row.event === 'done')?.total_cost_usd).toBe(0);
  });

  it('a call that started and reported no cost keeps its cost unknown: the ledger row has none, and the budget counts maxUsd', async () => {
    registerWakeJob('no-cost', "printf 'disk\\n'\n", 1);
    setReply({ is_error: false, result: 'hello' });

    await runCli(['run', 'no-cost', '--cwd', cwd]);
    expect(modelCalls()).toBe(1);
    const rows = readFileSync(join(cwd, '.omc', 'cron', 'no-cost.runs.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { event: string });
    expect(rows.find((row) => row.event === 'done')).not.toHaveProperty('total_cost_usd');

    // 0.6 is counted for the call with no cost: 0.6 + 0.6 is over the total of 1, so the second run calls no model.
    await runCli(['run', 'no-cost', '--cwd', cwd]);
    expect(modelCalls()).toBe(1);
    expect(sentMessages()[1]).toContain('budget of $1 would be exceeded');
  });
});
