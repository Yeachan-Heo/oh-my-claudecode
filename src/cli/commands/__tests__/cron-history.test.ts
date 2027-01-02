import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { IntakeRunner } from '../intake.js';
import { appendHistoryRow, appendMissedRow, type CronHistoryRow, missedRuns, readHistoryRows, unrecordedRuns } from '../cron-history.js';

// Dispatcher-level fake: the test never sends anything to a real channel.
const dispatchNotifications = vi.fn(async (_config: unknown, event: string) => ({
  event,
  results: [{ platform: 'telegram', success: true }],
  anySuccess: true,
}));

vi.mock('../../../notifications/dispatcher.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../notifications/dispatcher.js')>()),
  dispatchNotifications: (...args: unknown[]) => (dispatchNotifications as (...a: unknown[]) => unknown)(...args),
}));

type CronModule = typeof import('../cron.js');

const DAY_MS = 24 * 60 * 60 * 1000;
let cron: CronModule;
let sandbox: string;
let cwd: string;
let savedEnv: NodeJS.ProcessEnv;

/** Fake `crontab`: an in-memory table; any other host command fails the test. */
function fakeHost(): IntakeRunner {
  let table = '';
  return (cmd, args, options) => {
    if (cmd === 'crontab' && args[0] === '-l') {
      return table === '' ? { status: 1, stdout: '', stderr: 'no crontab for user' } : { status: 0, stdout: table, stderr: '' };
    }
    if (cmd === 'crontab' && args[0] === '-') {
      table = (options.input ?? '').replace(/\n$/, '');
      return { status: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected host command in test: ${cmd} ${args.join(' ')}`);
  };
}

const linuxEnv = () => ({ runner: fakeHost(), platform: 'linux' as const, execPath: '/usr/bin/node', cliPath: '/opt/omc/bin/omc.js' });

function addJob(name: string, body: string, schedule = '*/5 * * * *'): void {
  writeFileSync(join(cwd, '.omc', 'cron-scripts', `${name}.sh`), body);
  const result = cron.addCronJob(
    { cwd, name, cron: schedule, script: `.omc/cron-scripts/${name}.sh`, platforms: ['telegram'] },
    linuxEnv(),
  );
  expect(result.exitCode).toBe(0);
}

const historyPath = (name: string) => join(cwd, '.omc', 'cron', `${name}.history.jsonl`);
const jobsPath = () => join(cwd, '.omc', 'cron', 'jobs.json');

async function listText(): Promise<string> {
  const writes: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    writes.push(args.map(String).join(' '));
  });
  await cron.cronCommand().parseAsync(['list', '--cwd', cwd], { from: 'user' });
  spy.mockRestore();
  return writes.join('\n');
}

beforeAll(async () => {
  sandbox = mkdtempSync(join(tmpdir(), 'omc-cron-history-test-'));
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
  delete process.env.OMC_NOTIFY;
  writeFileSync(
    join(process.env.CLAUDE_CONFIG_DIR!, '.omc-config.json'),
    JSON.stringify({ notifications: { enabled: true, telegram: { enabled: true, botToken: 'test-token', chatId: 'test-chat' } } }),
  );
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('missed runs', () => {
  it('counts the scheduled runs since addedAt that had no run, and reports the last one', () => {
    const gap = missedRuns([], { cron: '0 3 * * *', addedAt: new Date(2026, 11, 27, 12).toISOString(), platform: 'linux' }, new Date(2026, 11, 30, 9));

    expect(gap?.count).toBe(3);
    expect(gap?.last).toBe(new Date(2026, 11, 30, 3).toISOString());
  });

  it('reports nothing once a run started after the last scheduled time', () => {
    const rows: CronHistoryRow[] = [{ event: 'started', run: 'r1', at: new Date(2026, 11, 30, 3, 0, 1).toISOString() }];

    expect(missedRuns(rows, { cron: '0 3 * * *', addedAt: new Date(2026, 11, 27, 12).toISOString(), platform: 'linux' }, new Date(2026, 11, 30, 9))).toBeNull();
  });

  it('counts at most 7 days back from now, so a 30-day gap of 5-minute runs counts 2016 runs', () => {
    const gap = missedRuns([], { cron: '*/5 * * * *', addedAt: new Date(2026, 10, 1).toISOString(), platform: 'linux' }, new Date(2026, 11, 31, 0, 2));

    expect(gap?.count).toBe(2016);
    expect(gap?.last).toBe(new Date(2026, 11, 31, 0, 0).toISOString());
  });

  it('is null for an expression that does not parse', () => {
    expect(missedRuns([], { cron: '61 * * * *', addedAt: new Date(2026, 11, 1).toISOString(), platform: 'linux' }, new Date(2026, 11, 31))).toBeNull();
  });
});

describe('missed runs before a new run starts', () => {
  it('keeps a scheduled time that is less than 2 minutes before the run that starts now', () => {
    // The 12:01 time had no run; the run at 12:02:30 is the late one for 12:02, so the 12:01 time is still missed.
    const timing = { cron: '* * * * *', addedAt: new Date(2026, 11, 30, 11).toISOString(), platform: 'linux' as const };
    const rows: CronHistoryRow[] = [{ event: 'started', run: 'a', at: new Date(2026, 11, 30, 12, 0, 10).toISOString() }];

    const gap = unrecordedRuns(rows, timing, new Date(2026, 11, 30, 12, 2, 30));

    expect(gap?.count).toBe(1);
    expect(gap?.last).toEqual(new Date(2026, 11, 30, 12, 1));
  });
});

describe('missed runs on Windows and with until', () => {
  const added = new Date(2026, 11, 1).toISOString();
  const at = (day: number, hour: number, minute: number, second = 0) => new Date(2026, 11, day, hour, minute, second);
  const started = (run: string, when: Date): CronHistoryRow => ({ event: 'started', run, at: when.toISOString() });
  const win32 = { cron: '*/5 * * * *', addedAt: added, platform: 'win32' as const };

  it('reports no miss for a 5-minute Task Scheduler job whose runs start at 12:02, 12:07 and 12:12', () => {
    const rows = [started('a', at(30, 12, 2)), started('b', at(30, 12, 7)), started('c', at(30, 12, 12))];

    expect(missedRuns(rows, win32, at(30, 12, 18))).toBeNull();
  });

  it('reports no miss when the Task Scheduler runs are a few seconds late', () => {
    const rows = [started('a', at(30, 12, 2, 4)), started('b', at(30, 12, 7, 9)), started('c', at(30, 12, 12, 3))];

    expect(missedRuns(rows, win32, at(30, 12, 18))).toBeNull();
  });

  it('counts the 5-minute times from the last run across an hour without runs', () => {
    const rows = [started('a', at(30, 12, 2)), started('b', at(30, 12, 7))];

    const gap = missedRuns(rows, win32, at(30, 13, 2));

    expect(gap?.count).toBe(10);
    expect(gap?.first).toBe(at(30, 12, 12).toISOString());
    expect(gap?.last).toBe(at(30, 12, 57).toISOString());
  });

  it('keeps the daily schedule of Windows at its clock times', () => {
    const gap = missedRuns([], { cron: '0 3 * * *', addedAt: added, platform: 'win32' }, at(30, 9, 0));

    expect(gap?.count).toBe(7);
    expect(gap?.last).toBe(at(30, 3, 0).toISOString());
  });

  it('keeps the Linux 5-minute schedule on the clock: a run at 12:02 leaves 12:05 and 12:10 missed at 12:12', () => {
    const timing = { cron: '*/5 * * * *', addedAt: added, platform: 'linux' as const };

    const gap = missedRuns([started('a', at(30, 12, 2))], timing, at(30, 12, 12));

    expect(gap?.count).toBe(2);
    expect(gap?.first).toBe(at(30, 12, 5).toISOString());
  });

  it('reports nothing for a 5-minute job with until at midnight after a run at 23:55', () => {
    const timing = { cron: '*/5 * * * *', addedAt: added, wakeUntil: at(31, 0, 0).toISOString(), platform: 'linux' as const };

    expect(missedRuns([started('a', at(30, 23, 55))], timing, new Date(2027, 0, 1, 1))).toBeNull();
  });

  it('shows a real miss before until 3 days after it, and not 8 days after it', () => {
    const miss = new Date(2026, 11, 18, 3);
    const timing = {
      cron: '0 3 * * *',
      addedAt: new Date(2026, 11, 16).toISOString(),
      wakeUntil: new Date(2026, 11, 18, 12).toISOString(),
      platform: 'linux' as const,
    };
    const rows = [started('a', new Date(2026, 11, 17, 3, 0, 5))];

    expect(missedRuns(rows, timing, new Date(miss.getTime() + 3 * DAY_MS))?.last).toBe(miss.toISOString());
    expect(missedRuns(rows, timing, new Date(miss.getTime() + 8 * DAY_MS))).toBeNull();
  });

  it('leaves out a recorded missed row whose last time is older than 7 days, though it was written recently', () => {
    const old = new Date(2026, 11, 20, 3).toISOString();
    const rows: CronHistoryRow[] = [
      { event: 'missed', at: new Date(2026, 11, 30, 3, 0, 5).toISOString(), count: 1, first: old, last: old },
      started('a', at(31, 3, 0, 1)),
    ];

    expect(missedRuns(rows, { cron: '0 3 * * *', addedAt: added, platform: 'linux' }, at(31, 12, 0))).toBeNull();
  });
});

describe('run history of omc cron run', () => {
  it('a run that succeeds records started and finished with status sent', async () => {
    addJob('disk', "printf 'ok\\n'\n");

    expect(await cron.runCronJob({ cwd, name: 'disk' })).toEqual({ exitCode: 0, message: '' });

    const rows = readHistoryRows(historyPath('disk'));
    expect(rows.map((row) => row.event)).toEqual(['started', 'finished']);
    expect(rows[1]).toEqual(expect.objectContaining({ event: 'finished', status: 'sent' }));
  });

  it('a silent script records status quiet', async () => {
    addJob('calm', 'true\n');

    await cron.runCronJob({ cwd, name: 'calm' });

    expect(readHistoryRows(historyPath('calm'))[1]).toEqual(expect.objectContaining({ event: 'finished', status: 'quiet' }));
  });

  it('a failing script records status failed with the exit code in detail', async () => {
    addJob('boom', 'echo boom >&2; exit 3\n');

    expect((await cron.runCronJob({ cwd, name: 'boom' })).exitCode).toBe(0);

    const finished = readHistoryRows(historyPath('boom'))[1];
    expect(finished).toEqual(expect.objectContaining({ event: 'finished', status: 'failed' }));
    expect(finished.event === 'finished' && finished.detail).toContain('exit 3');
  });

  it('a wake object that fails its check exits 1 and records a failed run', async () => {
    addJob('bad', "printf 'x\\n'\n");
    const registry = JSON.parse(readFileSync(jobsPath(), 'utf8')) as { jobs: Array<Record<string, unknown>> };
    registry.jobs[0].wake = { id: 'not-hex' };
    writeFileSync(jobsPath(), JSON.stringify(registry));

    const result = await cron.runCronJob({ cwd, name: 'bad' });

    expect(result.exitCode).toBe(1);
    expect(readHistoryRows(historyPath('bad'))[1]).toEqual(expect.objectContaining({ event: 'finished', status: 'failed' }));
  });

  it('a history path that is a directory leaves the run result unchanged', async () => {
    addJob('disk', "printf 'ok\\n'\n");
    mkdirSync(historyPath('disk'), { recursive: true });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await cron.runCronJob({ cwd, name: 'disk' });

    expect(result.exitCode).toBe(0);
    expect(dispatchNotifications).toHaveBeenCalled();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('run history not written'));
    errors.mockRestore();
  });

  it('a wake field that is null is refused as a wake object, and the run does not throw', async () => {
    addJob('nullwake', "printf 'x\\n'\n");
    const registry = JSON.parse(readFileSync(jobsPath(), 'utf8')) as { jobs: Array<Record<string, unknown>> };
    registry.jobs[0].wake = null;
    writeFileSync(jobsPath(), JSON.stringify(registry));

    const result = await cron.runCronJob({ cwd, name: 'nullwake' });

    expect(result.exitCode).toBe(1);
    expect(result.message).toContain('wake is not an object');
    expect(readHistoryRows(historyPath('nullwake'))[1]).toEqual(expect.objectContaining({ event: 'finished', status: 'failed' }));
  });

  it('a job added again does not show the last run of the earlier job with its name', async () => {
    addJob('again', 'true\n');
    const before = new Date(Date.now() - DAY_MS).toISOString();
    writeFileSync(historyPath('again'), [
      { event: 'started', run: 'old', at: before },
      { event: 'finished', run: 'old', at: before, status: 'sent' },
    ].map((row) => `${JSON.stringify(row)}\n`).join(''));

    expect(cron.cronJobReports(cwd)[0].lastRun).toBeNull();

    await cron.runCronJob({ cwd, name: 'again' });
    expect(cron.cronJobReports(cwd)[0].lastRun).toEqual({ at: expect.any(String), status: 'quiet' });
    expect(cron.cronJobReports(cwd)[0].lastRun?.at).not.toBe(before);
  });

  it('a start with no finish row is interrupted once its time limit has passed', () => {
    addJob('stuck', 'true\n');
    // The job was registered before the run it started, so its addedAt precedes the run's start row.
    const registry = JSON.parse(readFileSync(jobsPath(), 'utf8')) as { jobs: Array<Record<string, unknown>> };
    registry.jobs[0].addedAt = new Date(Date.now() - 2 * DAY_MS).toISOString();
    writeFileSync(jobsPath(), JSON.stringify(registry));
    const at = new Date(Date.now() - DAY_MS).toISOString();
    writeFileSync(historyPath('stuck'), `${JSON.stringify({ event: 'started', run: 'dead', at })}\n`);

    expect(cron.cronJobReports(cwd)[0].lastRun).toEqual({ at, status: 'interrupted' });
  });

  it('an interrupted start of an earlier job with this name is not reported for the job added again', () => {
    addJob('reborn', 'true\n');
    const before = new Date(Date.now() - 2 * DAY_MS).toISOString();
    writeFileSync(historyPath('reborn'), `${JSON.stringify({ event: 'started', run: 'old', at: before })}\n`);

    expect(cron.cronJobReports(cwd)[0].lastRun).toBeNull();
  });

  it('keeps the last 400 run rows and every missed row younger than 7 days', () => {
    const file = historyPath('bounded');
    mkdirSync(join(cwd, '.omc', 'cron'), { recursive: true });
    const at = (offsetMs: number) => new Date(Date.now() - 3 * DAY_MS + offsetMs).toISOString();
    const missed = { event: 'missed', at: at(0), count: 1, first: at(0), last: at(0) };
    const runs = Array.from({ length: 900 }, (_, index) => ({ event: 'started', run: `r${index}`, at: at(index * 1000) }));
    writeFileSync(file, [missed, ...runs].map((row) => `${JSON.stringify(row)}\n`).join(''));

    appendHistoryRow(file, { event: 'started', run: 'new', at: new Date().toISOString() });

    const kept = readHistoryRows(file);
    expect(kept.filter((row) => row.event === 'started')).toHaveLength(400);
    expect(kept.filter((row) => row.event === 'missed')).toHaveLength(1);
    expect(kept[kept.length - 1]).toEqual(expect.objectContaining({ event: 'started', run: 'new' }));
  });

  it('two writes of the same missed gap leave one missed row; a later gap is still written', () => {
    const file = historyPath('twice');
    const gap = { count: 2, first: new Date(Date.now() - 3 * 3600_000).toISOString(), last: new Date(Date.now() - 2 * 3600_000).toISOString() };

    appendMissedRow(file, { event: 'missed', at: new Date().toISOString(), ...gap });
    appendMissedRow(file, { event: 'missed', at: new Date(Date.now() + 5).toISOString(), ...gap });
    appendMissedRow(file, { event: 'missed', at: new Date(Date.now() + 10).toISOString(), ...gap, last: new Date(Date.now() - 3600_000).toISOString() });

    expect(readHistoryRows(file).filter((row) => row.event === 'missed')).toHaveLength(2);
  });

  it('a job without addedAt and without history is listed with the old-registry note and no WARNING', async () => {
    addJob('plain', 'true\n');
    const registry = JSON.parse(readFileSync(jobsPath(), 'utf8')) as { jobs: Array<Record<string, unknown>> };
    delete registry.jobs[0].addedAt;
    writeFileSync(jobsPath(), JSON.stringify(registry));

    const text = await listText();

    expect(text).toContain('job added before run history');
    expect(text).not.toContain('WARNING');
  });
});
