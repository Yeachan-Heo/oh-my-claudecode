import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { classifyProcess } from '../classify.js';
import { collectProcessEvidence, type SessionRunner } from '../collect.js';
import { sessionStuckCommand } from '../../../cli/commands/session-stuck.js';

const CLK_TCK = 100;
const SAMPLE_MS = 1500;

interface FakeProcess {
  pid: number;
  state: string;
  ppid?: number;
  /** CPU the process burns while the fake clock advances, in percent of one core. */
  cpuPercent?: number;
  rssKb?: number;
  /** starttime in clock ticks since boot (stat field 22). */
  startTicks?: number;
  cmdline?: string[];
}

interface FakeProcRoot {
  root: string;
  sleep: (ms: number) => Promise<void>;
  cleanup: () => void;
}

const roots: string[] = [];

/** A fake /proc tree. Each sleep advances the CPU counters the way real time would. */
function makeProcRoot(processes: FakeProcess[], uptimeSeconds = 100_000): FakeProcRoot {
  const root = mkdtempSync(join(tmpdir(), 'omc-session-stuck-'));
  roots.push(root);
  const table = processes.map((p) => ({ ...p, ticks: 0 }));

  const write = () => {
    writeFileSync(join(root, 'uptime'), `${uptimeSeconds} 1000.00\n`);
    for (const p of table) {
      const dir = join(root, String(p.pid));
      mkdirSync(dir, { recursive: true });
      const fields = new Array<string>(50).fill('0');
      fields[0] = p.state;
      fields[1] = String(p.ppid ?? 1);
      fields[11] = String(p.ticks); // utime, stat field 14
      fields[19] = String(p.startTicks ?? 1000); // starttime, stat field 22
      writeFileSync(join(dir, 'stat'), `${p.pid} (claude) ${fields.join(' ')}\n`);
      writeFileSync(join(dir, 'status'), `Name:\tclaude\nVmRSS:\t${p.rssKb ?? 100} kB\n`);
      writeFileSync(join(dir, 'cmdline'), `${(p.cmdline ?? ['claude']).join('\0')}\0`);
    }
  };
  write();

  const sleep = async (ms: number) => {
    for (const p of table) {
      p.ticks += Math.round(((p.cpuPercent ?? 0) / 100) * CLK_TCK * (ms / 1000));
    }
    write();
  };

  return { root, sleep, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

interface RunnerCall {
  cmd: string;
  args: string[];
}

/** A runner atrapa: records every call and answers from a table by command name. */
function fakeRunner(replies: Record<string, { status: number | null; stdout: string }> = {}) {
  const calls: RunnerCall[] = [];
  const runner: SessionRunner = (cmd, args) => {
    calls.push({ cmd, args: [...args] });
    return replies[cmd] ?? { status: 1, stdout: '' };
  };
  return { runner, calls };
}

const LISTING_EMPTY = { claude: { status: 0, stdout: '[]' }, ss: { status: 0, stdout: '' } };

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('session stuck: classification', () => {
  it('classifies a D-state process in both samples as uninterruptible and never signals it', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'D', cpuPercent: 0 }]);
    const { runner, calls } = fakeRunner(LISTING_EMPTY);

    const evidence = await collectProcessEvidence(4242, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });

    expect(evidence).not.toBeNull();
    expect(classifyProcess(evidence!).classes).toContain('uninterruptible');
    for (const call of calls) expect(['kill', 'pkill']).not.toContain(call.cmd);
    fx.cleanup();
  });

  it('classifies a T-state and a Z-state process as stopped and zombie', async () => {
    const fx = makeProcRoot([
      { pid: 100, state: 'T' },
      { pid: 101, state: 'Z' },
    ]);
    const { runner } = fakeRunner(LISTING_EMPTY);

    const stopped = await collectProcessEvidence(100, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });
    const zombie = await collectProcessEvidence(101, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });

    expect(classifyProcess(stopped!).classes).toContain('stopped');
    expect(classifyProcess(zombie!).classes).toContain('zombie');
    fx.cleanup();
  });

  it('flags RSS of 5000000 KB as high-rss and does not flag 4000 KB', async () => {
    const fx = makeProcRoot([
      { pid: 200, state: 'S', rssKb: 5_000_000 },
      { pid: 201, state: 'S', rssKb: 4000 },
    ]);
    const { runner } = fakeRunner(LISTING_EMPTY);

    const big = await collectProcessEvidence(200, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });
    const small = await collectProcessEvidence(201, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });

    expect(classifyProcess(big!).classes).toContain('high-rss');
    expect(classifyProcess(small!).classes).not.toContain('high-rss');
    fx.cleanup();
  });

  it('flags S at 0% CPU as network-wait-suspect and R at 99% CPU as cpu-loop', async () => {
    const fx = makeProcRoot([
      { pid: 300, state: 'S', cpuPercent: 0 },
      { pid: 301, state: 'R', cpuPercent: 99 },
    ]);
    const { runner } = fakeRunner(LISTING_EMPTY);

    const idle = await collectProcessEvidence(300, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });
    const busy = await collectProcessEvidence(301, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });

    expect(classifyProcess(idle!).classes).toContain('network-wait-suspect');
    expect(classifyProcess(busy!).classes).toContain('cpu-loop');
    fx.cleanup();
  });

  it('flags a child that ran for at least ten minutes as long-child', async () => {
    // Uptime 100000 s: a child started at tick 0 is 100000 s old, one started at 99990 s is 10 s old.
    const fx = makeProcRoot(
      [
        { pid: 400, state: 'S', ppid: 1 },
        { pid: 401, state: 'S', ppid: 400, startTicks: 0 },
        { pid: 402, state: 'S', ppid: 400, startTicks: 9_999_000 },
      ],
      100_000,
    );
    const { runner } = fakeRunner(LISTING_EMPTY);

    const evidence = await collectProcessEvidence(400, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });

    expect(evidence!.children.map((child) => child.pid).sort()).toEqual([401, 402]);
    expect(classifyProcess(evidence!).classes).toContain('long-child');
    const youngOnly = evidence!.children.filter((child) => child.pid === 402);
    expect(youngOnly[0].ageSeconds).toBeLessThan(600);
    fx.cleanup();
  });
});

describe('session stuck: command', () => {
  async function runCommand(target: string | undefined, fx: FakeProcRoot, replies = LISTING_EMPTY) {
    const lines: string[] = [];
    const { runner, calls } = fakeRunner(replies);
    const code = await sessionStuckCommand(target, {
      procRoot: fx.root,
      platform: 'linux',
      runner,
      sleep: fx.sleep,
      homeDir: fx.root,
      write: (line) => lines.push(line),
    });
    return { code, out: lines.join('\n'), calls };
  }

  it('exits 1 for a PID that does not exist', async () => {
    const fx = makeProcRoot([{ pid: 1, state: 'S' }]);
    const { code } = await runCommand('4242', fx);
    expect(code).toBe(1);
    fx.cleanup();
  });

  it('masks a secret in the printed command line and never prints the token', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0, cmdline: ['claude', '--api-key', 'sk-ant-abcdef1234567890XYZ'] }]);
    const { code, out } = await runCommand('4242', fx);
    expect(code).toBe(0);
    expect(out).toContain('***');
    expect(out).not.toContain('abcdef1234567890');
    fx.cleanup();
  });

  it('reads a non-numeric argument as a symptom and never passes it to a command', async () => {
    const fx = makeProcRoot([]);
    const { code, calls } = await runCommand('foo; rm -rf /', fx);
    expect(code).toBe(0);
    expect(JSON.stringify(calls)).not.toContain('rm -rf');
    expect(JSON.stringify(calls)).not.toContain('foo');
    fx.cleanup();
  });

  it('refuses platforms without Linux /proc with exit 2', async () => {
    for (const platform of ['win32', 'darwin'] as const) {
      const lines: string[] = [];
      const code = await sessionStuckCommand('4242', { platform, write: (line) => lines.push(line) });
      expect(code).toBe(2);
      expect(lines.join('\n')).toContain('unsupported platform');
    }
  });
});
