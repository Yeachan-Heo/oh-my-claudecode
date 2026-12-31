import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { classifyProcess } from '../classify.js';
import { collectProcessEvidence, defaultSessionRunner, listSessions, type SessionRunner } from '../collect.js';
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

/** `claude agents --json` lists one session; `ss` reports no sockets. */
function listingWith(pid: number, sessionId: string) {
  return { claude: { status: 0, stdout: JSON.stringify([{ pid, sessionId }]) }, ss: { status: 0, stdout: '' } };
}

/** Writes the debug log of a session under the fake home directory, as Claude Code does. */
function writeDebugLog(home: string, sessionId: string, text: string) {
  mkdirSync(join(home, '.claude', 'debug'), { recursive: true });
  writeFileSync(join(home, '.claude', 'debug', `${sessionId}.txt`), text);
}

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

  it('classifies a process stopped by a debugger (state t in every sample) as stopped', async () => {
    const fx = makeProcRoot([{ pid: 103, state: 't' }]);
    const { runner } = fakeRunner(LISTING_EMPTY);

    const evidence = await collectProcessEvidence(103, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });

    expect(classifyProcess(evidence!).classes).toContain('stopped');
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

  it('flags S at 0% CPU with open sockets as network-wait-suspect, and R at 99% CPU as cpu-loop', async () => {
    const fx = makeProcRoot([
      { pid: 300, state: 'S', cpuPercent: 0 },
      { pid: 301, state: 'R', cpuPercent: 99 },
    ]);
    const { runner } = fakeRunner({
      ...LISTING_EMPTY,
      ss: { status: 0, stdout: 'ESTAB 0 0 10.0.0.1:1 10.0.0.2:443 users:(("claude",pid=300,fd=7))\n' },
    });

    const idle = await collectProcessEvidence(300, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });
    const busy = await collectProcessEvidence(301, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });

    expect(classifyProcess(idle!).classes).toContain('network-wait-suspect');
    expect(classifyProcess(busy!).classes).toContain('cpu-loop');
    fx.cleanup();
  });

  it('does not flag an idle S process with no open sockets as network-wait-suspect', async () => {
    const fx = makeProcRoot([{ pid: 310, state: 'S', cpuPercent: 0 }]);
    const { runner } = fakeRunner(LISTING_EMPTY);

    const evidence = await collectProcessEvidence(310, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });

    expect(evidence!.connections).toBe(0);
    expect(classifyProcess(evidence!).classes).not.toContain('network-wait-suspect');
    fx.cleanup();
  });

  it('reads sockets only for a process that is idle in both samples', async () => {
    const fx = makeProcRoot([{ pid: 500, state: 'R', cpuPercent: 50 }]);
    const { runner, calls } = fakeRunner({
      ...LISTING_EMPTY,
      ss: { status: 0, stdout: 'ESTAB 0 0 10.0.0.1:1 10.0.0.2:443 users:(("claude",pid=500,fd=3))\n' },
    });

    const evidence = await collectProcessEvidence(500, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });

    expect(evidence!.connections).toBeNull();
    expect(calls.map((call) => call.cmd)).not.toContain('ss');
    fx.cleanup();
  });

  it('counts only the socket lines that carry the exact pid of the process', async () => {
    const fx = makeProcRoot([
      { pid: 12, state: 'S', cpuPercent: 0 },
      { pid: 1234, state: 'S', cpuPercent: 0 },
    ]);
    const { runner } = fakeRunner({
      ...LISTING_EMPTY,
      ss: {
        status: 0,
        stdout: [
          'ESTAB 0 0 10.0.0.1:1 10.0.0.2:443 users:(("claude",pid=1234,fd=7))',
          'ESTAB 0 0 10.0.0.1:2 10.0.0.2:443 users:(("claude",pid=1234,fd=8))',
          'ESTAB 0 0 10.0.0.1:3 10.0.0.2:443 users:(("node",pid=12,fd=5))',
        ].join('\n'),
      },
    });

    const small = await collectProcessEvidence(12, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });
    const big = await collectProcessEvidence(1234, { procRoot: fx.root, runner, sleep: fx.sleep, sampleMs: SAMPLE_MS });

    expect(small!.connections).toBe(1);
    expect(big!.connections).toBe(2);
    fx.cleanup();
  });

  it('sets no class for a child that ran for ten minutes or more, and lists it with its age', async () => {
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
    expect(evidence!.children.find((child) => child.pid === 401)!.ageSeconds).toBe(100_000);
    expect(evidence!.children.find((child) => child.pid === 402)!.ageSeconds).toBe(10);
    // A session that has run for a while always has long-lived helper children: their age alone is no finding.
    expect(classifyProcess(evidence!).classes).not.toContain('long-child');
    fx.cleanup();
  });
});

describe('session stuck: command', () => {
  async function runCommand(target: string | undefined, fx: FakeProcRoot, replies = LISTING_EMPTY, useDefaultConfigDir = false) {
    const lines: string[] = [];
    const { runner, calls } = fakeRunner(replies);
    const code = await sessionStuckCommand(target, {
      procRoot: fx.root,
      platform: 'linux',
      runner,
      sleep: fx.sleep,
      ...(useDefaultConfigDir ? {} : { configDir: join(fx.root, '.claude') }),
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

  it('masks a secret in a child command line and never prints the token', async () => {
    const fx = makeProcRoot(
      [
        { pid: 4242, state: 'S', cpuPercent: 0, ppid: 1 },
        { pid: 4243, state: 'S', ppid: 4242, startTicks: 0, cmdline: ['node', 'server.js', '--api-key', 'sk-ant-childsecret123456'] },
      ],
      100_000,
    );
    const { code, out } = await runCommand('4242', fx);
    expect(code).toBe(0);
    expect(out).toContain('pid 4243, age 100000 s');
    expect(out).toContain('***');
    expect(out).not.toContain('childsecret123456');
    fx.cleanup();
  });

  it('masks a token in the debug log tail and prints the log lines', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    writeDebugLog(fx.root, 'sess1', 'INFO start\nAuthorization: Bearer abcdef0123456789XYZ\nINFO end\n');
    const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'));
    expect(code).toBe(0);
    expect(out).toContain('debug log, last 3 lines');
    expect(out).toContain('INFO end');
    expect(out).not.toContain('abcdef0123456789');
    expect(out).toContain('***');
    fx.cleanup();
  });

  it('masks a secret whose value is on the next line of the debug log, and a PEM block', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    writeDebugLog(
      fx.root,
      'sess1',
      'API_TOKEN:\nzq8Lw2Pn7Rt4\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEF\n-----END PRIVATE KEY-----\n',
    );
    const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'));
    expect(code).toBe(0);
    expect(out).not.toContain('zq8Lw2Pn7Rt4');
    expect(out).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEF');
    fx.cleanup();
  });

  it('never reads a debug log for a session id that is not a plain id', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    // The id `../x` would name <home>/.claude/x.txt, outside the debug directory.
    mkdirSync(join(fx.root, '.claude'), { recursive: true });
    writeFileSync(join(fx.root, '.claude', 'x.txt'), 'Authorization: Bearer abcdef0123456789XYZ\n');
    const { code, out } = await runCommand('4242', fx, listingWith(4242, '../x'));
    expect(code).toBe(0);
    expect(out).not.toContain('debug log');
    expect(out).not.toContain('abcdef0123456789');
    fx.cleanup();
  });

  it('drops the partial first line when the debug log is larger than 256 KB', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    writeDebugLog(fx.root, 'sess1', `${'a'.repeat(300 * 1024)}\nLAST LINE\n`);
    const evidence = await collectProcessEvidence(4242, {
      procRoot: fx.root,
      runner: fakeRunner(LISTING_EMPTY).runner,
      sleep: fx.sleep,
      sampleMs: SAMPLE_MS,
      configDir: join(fx.root, '.claude'),
      sessionId: 'sess1',
    });
    expect(evidence!.logTail).toEqual(['LAST LINE']);
    fx.cleanup();
  });

  it('returns no log tail for a session id that is not a plain id, even when the file exists', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    mkdirSync(join(fx.root, '.claude'), { recursive: true });
    writeFileSync(join(fx.root, '.claude', 'x.txt'), 'secret line\n');
    const evidence = await collectProcessEvidence(4242, {
      procRoot: fx.root,
      runner: fakeRunner(LISTING_EMPTY).runner,
      sleep: fx.sleep,
      sampleMs: SAMPLE_MS,
      configDir: join(fx.root, '.claude'),
      sessionId: '../x',
    });
    expect(evidence!.logTail).toBeNull();
    fx.cleanup();
  });

  it('keeps a password with spaces in one argument masked as one value', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0, cmdline: ['tool', '--password', 'correct horse battery'] }]);
    const { code, out } = await runCommand('4242', fx);
    expect(code).toBe(0);
    expect(out).toContain('--password ***');
    expect(out).not.toContain('correct');
    expect(out).not.toContain('horse');
    fx.cleanup();
  });

  it('prints control characters of the command line and the debug log as spaces', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0, cmdline: ['claude', 'a\u001b]52;c;QUJD\u0007b'] }]);
    writeDebugLog(fx.root, 'sess1', 'INFO start\nRESULT\u001b[2J done\n');
    const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'));
    expect(code).toBe(0);
    expect(out).toContain('command: claude a');
    expect(out).toContain('RESULT [2J done');
    expect(out).not.toContain('\u001b');
    expect(out).not.toContain('\u0007');
    fx.cleanup();
  });

  it('masks a key block whose BEGIN line is outside the debug log window, up to its END line', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const keyLine = 'MIIEvQIBADANBg/kqhkiG9w0BAQ/EFAASCBKcw';
    // The body alone is larger than the read window, so the window opens inside it.
    const body = Array.from({ length: 10000 }, () => keyLine).join('\n');
    writeDebugLog(fx.root, 'sess1', `${body}\n-----END PRIVATE KEY-----\nINFO after\n`);
    const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'));
    expect(code).toBe(0);
    expect(out).toContain('INFO after');
    expect(out).not.toContain(keyLine);
    fx.cleanup();
  });

  it('keeps the lines before a key block whose BEGIN and END share one line', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const work = Array.from({ length: 150 }, (_, index) => `WORK ${index}`);
    const escapedNewline = String.fromCharCode(92) + 'n';
    const json = `{"private_key":"-----BEGIN PRIVATE KEY-----${escapedNewline}QUJDRUZHSElKS0xNTk9QUQ${escapedNewline}-----END PRIVATE KEY-----${escapedNewline}"}`;
    writeDebugLog(fx.root, 'sess1', [...work, json].join('\n') + '\n');
    const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'));
    expect(code).toBe(0);
    expect(out).toContain('WORK 0');
    expect(out).toContain('WORK 149');
    expect(out).not.toContain('QUJDRUZHSElKS0xNTk9QUQ');
    fx.cleanup();
  });

  it('hides the body and the log tail after a key block with no END line, and says so', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const body = Array.from({ length: 3 }, () => 'MIIEvQIBADANBg/kqhkiG9w0BAQ/EFAASCBKcw');
    const lines = ['INFO start', '-----BEGIN OPENSSH PRIVATE KEY-----', ...body, 'INFO after 1', 'INFO after 2'];
    writeDebugLog(fx.root, 'sess1', lines.join('\n') + '\n');
    const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'));
    expect(code).toBe(0);
    expect(out).toContain('INFO start');
    expect(out).not.toContain('INFO after 1');
    expect(out).not.toContain('INFO after 2');
    expect(out).not.toContain('MIIEvQIBADANBg/');
    expect(out).toContain('log tail hidden: a key block has no END line');
    fx.cleanup();
  });

  it('masks a key block whose lines carry a time prefix, up to its END line', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const lines = [
      '2026-01-01T00:00:00Z [DEBUG] -----BEGIN PRIVATE KEY-----',
      '2026-01-01T00:00:01Z [DEBUG] QUJDRUZHSElKS0xNTk9QUQ==',
      '2026-01-01T00:00:02Z [DEBUG] -----END PRIVATE KEY-----',
      'INFO after',
    ];
    writeDebugLog(fx.root, 'sess1', lines.join('\n') + '\n');
    const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'));
    expect(code).toBe(0);
    expect(out).toContain('INFO after');
    expect(out).not.toContain('QUJDRUZHSElKS0xNTk9QUQ');
    fx.cleanup();
  });

  it('hides a key block with a time prefix and no END line, with the log tail after it', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const lines = [
      '2026-01-01T00:00:00Z [DEBUG] INFO start',
      '2026-01-01T00:00:01Z [DEBUG] -----BEGIN PRIVATE KEY-----',
      '2026-01-01T00:00:02Z [DEBUG] QUJDRUZHSElKS0xNTk9QUQ==',
      '2026-01-01T00:00:03Z [DEBUG] INFO after',
    ];
    writeDebugLog(fx.root, 'sess1', lines.join('\n') + '\n');
    const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'));
    expect(code).toBe(0);
    expect(out).toContain('INFO start');
    expect(out).not.toContain('QUJDRUZHSElKS0xNTk9QUQ');
    expect(out).not.toContain('INFO after');
    expect(out).toContain('log tail hidden: a key block has no END line');
    fx.cleanup();
  });

  it('masks a key block whose last body line is short', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const lines = ['INFO start', '-----BEGIN PRIVATE KEY-----', 'QUJDRUZHSElKS0xNTk9QUQ==', 'Q1Qx', '-----END PRIVATE KEY-----', 'INFO after'];
    writeDebugLog(fx.root, 'sess1', lines.join('\n') + '\n');
    const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'));
    expect(code).toBe(0);
    expect(out).toContain('INFO after');
    expect(out).not.toContain('QUJDRUZHSElKS0xNTk9QUQ');
    expect(out).not.toContain('Q1Qx');
    fx.cleanup();
  });

  it('masks a key block that has a Subject line before its body', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const lines = [
      '-----BEGIN SSH2 ENCRYPTED PRIVATE KEY-----',
      'Subject: ops',
      'QUJDRUZHSElKS0xNTk9QUQ==',
      '-----END SSH2 ENCRYPTED PRIVATE KEY-----',
      'INFO after',
    ];
    writeDebugLog(fx.root, 'sess1', lines.join('\n') + '\n');
    const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'));
    expect(code).toBe(0);
    expect(out).toContain('INFO after');
    expect(out).not.toContain('Subject: ops');
    expect(out).not.toContain('QUJDRUZHSElKS0xNTk9QUQ');
    fx.cleanup();
  });

  it('masks a key block written as JSON lines', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const lines = [
      'INFO start',
      '{"private_key_lines":["-----BEGIN PRIVATE KEY-----",',
      '"QUJDRUZHSElKS0xNTk9QUQ==",',
      '"-----END PRIVATE KEY-----"]}',
      'INFO after',
    ];
    writeDebugLog(fx.root, 'sess1', lines.join('\n') + '\n');
    const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'));
    expect(code).toBe(0);
    expect(out).toContain('INFO after');
    expect(out).not.toContain('QUJDRUZHSElKS0xNTk9QUQ');
    fx.cleanup();
  });

  it('masks only the key in a line whose BEGIN and END share it, and keeps the text after END', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const lines = [
      'INFO start',
      '-----BEGIN PRIVATE KEY----- QUJDRUZHSElKS0xNTk9QUQ== -----END PRIVATE KEY----- INFO same line',
      'INFO after',
    ];
    writeDebugLog(fx.root, 'sess1', lines.join('\n') + '\n');
    const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'));
    expect(code).toBe(0);
    expect(out).toContain('INFO start');
    expect(out).toContain('INFO same line');
    expect(out).toContain('INFO after');
    expect(out).not.toContain('QUJDRUZHSElKS0xNTk9QUQ');
    fx.cleanup();
  });

  it.each<[string[], string]>([
    [['bash', '-c', 'curl -u admin:hunter2 https://x'], 'hunter2'],
    [['bash', '-c', 'mysql -u root -phunter2 -e "select 1"'], 'hunter2'],
    [['bash', '-c', 'sshpass -p hunter2 ssh host'], 'hunter2'],
    [['bash', '-c', 'tool --password hunter2 run'], 'hunter2'],
  ])('masks a secret inside one argument of a shell command: %j', async (cmdline, secret) => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0, cmdline }]);
    const { code, out } = await runCommand('4242', fx);
    expect(code).toBe(0);
    expect(out).toContain('bash -c');
    expect(out).not.toContain(secret);
    fx.cleanup();
  });

  it('masks a value whose name is one line before the last 200 lines, so the cut does not split them', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const filler = Array.from({ length: 199 }, (_, index) => `filler ${index}`);
    // 201 lines: the name is the first, the value the second. The last 200 lines start at the value.
    writeDebugLog(fx.root, 'sess1', ['API_TOKEN:', 'zq8Lw2Pn7Rt4', ...filler].join('\n') + '\n');
    const evidence = await collectProcessEvidence(4242, {
      procRoot: fx.root,
      runner: fakeRunner(LISTING_EMPTY).runner,
      sleep: fx.sleep,
      sampleMs: SAMPLE_MS,
      configDir: join(fx.root, '.claude'),
      sessionId: 'sess1',
    });
    expect(evidence!.logTail).toHaveLength(200);
    expect(evidence!.logTail!.join('\n')).not.toContain('zq8Lw2Pn7Rt4');
    fx.cleanup();
  });

  it('returns no log tail when the read window has no line break', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    writeDebugLog(fx.root, 'sess1', 'q'.repeat(300 * 1024));
    const evidence = await collectProcessEvidence(4242, {
      procRoot: fx.root,
      runner: fakeRunner(LISTING_EMPTY).runner,
      sleep: fx.sleep,
      sampleMs: SAMPLE_MS,
      configDir: join(fx.root, '.claude'),
      sessionId: 'sess1',
    });
    expect(evidence!.logTail).toEqual([]);
    fx.cleanup();
  });

  it('masks the key of a line with two BEGIN lines, and keeps the log after its END', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const lines = [
      'INFO start',
      '-----BEGIN PRIVATE KEY----- QUJDRUZHSElKS0xNTk9QUQ== -----BEGIN PRIVATE KEY----- Zm9vYmFy -----END PRIVATE KEY----- INFO same line',
      'INFO after',
    ];
    writeDebugLog(fx.root, 'sess1', lines.join('\n') + '\n');
    const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'));
    expect(code).toBe(0);
    expect(out).toContain('INFO same line');
    expect(out).toContain('INFO after');
    expect(out).not.toContain('QUJDRUZHSElKS0xNTk9QUQ');
    expect(out).not.toContain('Zm9vYmFy');
    fx.cleanup();
  });

  it('hides the key body after a line that has END before BEGIN, and says so', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const lines = [
      'INFO start',
      '-----END PRIVATE KEY----- -----BEGIN PRIVATE KEY-----',
      'QUJDRUZHSElKS0xNTk9QUQ==',
      'INFO after',
    ];
    writeDebugLog(fx.root, 'sess1', lines.join('\n') + '\n');
    const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'));
    expect(code).toBe(0);
    expect(out).not.toContain('QUJDRUZHSElKS0xNTk9QUQ');
    expect(out).not.toContain('INFO after');
    expect(out).toContain('log tail hidden: a key block has no END line');
    fx.cleanup();
  });

  it('drops the key body that a window cut leaves before END on its first line', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const logTailBytes = 256 * 1024;
    const escapedNewline = String.fromCharCode(92) + 'n';
    // The window starts at the key body: its first line holds the END line and no BEGIN line.
    const head = `INFO start\n{"private_key":"-----BEGIN PRIVATE KEY-----${escapedNewline}`;
    const fragment = `QUJDRUZHSElKS0xNTk9QUQ${escapedNewline}-----END PRIVATE KEY-----${escapedNewline}"}\n`;
    const rest = 'INFO after\n';
    const pad = 'x'.repeat(logTailBytes - fragment.length - rest.length - 1) + '\n';
    writeDebugLog(fx.root, 'sess1', head + fragment + rest + pad);
    const evidence = await collectProcessEvidence(4242, {
      procRoot: fx.root,
      runner: fakeRunner(LISTING_EMPTY).runner,
      sleep: fx.sleep,
      sampleMs: SAMPLE_MS,
      configDir: join(fx.root, '.claude'),
      sessionId: 'sess1',
    });
    const tail = evidence!.logTail!.join('\n');
    expect(tail).not.toContain('QUJDRUZHSElKS0xNTk9QUQ');
    expect(tail).toContain('INFO after');
    fx.cleanup();
  });

  it('reads the debug log from CLAUDE_CONFIG_DIR when it is set', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const configDir = join(fx.root, 'cfg');
    mkdirSync(join(configDir, 'debug'), { recursive: true });
    writeFileSync(join(configDir, 'debug', 'sess1.txt'), 'CONFIG DIR LOG LINE\n');
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    try {
      const { code, out } = await runCommand('4242', fx, listingWith(4242, 'sess1'), true);
      expect(code).toBe(0);
      expect(out).toContain('CONFIG DIR LOG LINE');
    } finally {
      vi.unstubAllEnvs();
      fx.cleanup();
    }
  });

  it('reads a non-numeric argument as a symptom and never passes it to a command', async () => {
    const fx = makeProcRoot([]);
    const { code, calls } = await runCommand('foo; rm -rf /', fx);
    expect(code).toBe(0);
    expect(JSON.stringify(calls)).not.toContain('rm -rf');
    expect(JSON.stringify(calls)).not.toContain('foo');
    fx.cleanup();
  });

  it('sends no signal to the process it diagnoses', async () => {
    const fx = makeProcRoot([{ pid: 4242, state: 'S', cpuPercent: 0 }]);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const { code } = await runCommand('4242', fx);
      expect(code).toBe(0);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
      fx.cleanup();
    }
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

describe('session stuck: default runner', () => {
  it('keeps up to 16 MiB of output, so a long socket listing is not lost at the 1 MiB default', () => {
    const size = 2 * 1024 * 1024;
    const result = defaultSessionRunner(process.execPath, ['-e', `process.stdout.write('x'.repeat(${size}))`]);
    expect(result.status).toBe(0);
    expect(result.stdout.length).toBe(size);
  });
});

describe('session stuck: session listing', () => {
  const listing = (stdout: string, status = 0) => listSessions(fakeRunner({ claude: { status, stdout } }).runner);

  it('reads the three output shapes: a bare array, an agents array and a sessions array', () => {
    expect(listing('[{"pid":1,"sessionId":"a1"}]')).toEqual({ sessions: [{ pid: 1, sessionId: 'a1' }] });
    expect(listing('{"agents":[{"pid":2}]}')).toEqual({ sessions: [{ pid: 2 }] });
    expect(listing('{"sessions":[{"pid":3,"sessionId":"c3"}]}')).toEqual({ sessions: [{ pid: 3, sessionId: 'c3' }] });
  });

  it('drops a session id that is not a plain id and keeps the pid', () => {
    expect(listing('[{"pid":4,"sessionId":"../../x"}]')).toEqual({ sessions: [{ pid: 4 }] });
  });

  it('skips an entry without a usable pid', () => {
    expect(listing('[{"pid":0},{"pid":-1},{"pid":1.5},{"pid":"7"},{"sessionId":"a"},{"pid":9}]')).toEqual({ sessions: [{ pid: 9 }] });
  });

  it('copies cwd, name and status only when the listing gives text for them', () => {
    expect(listing('[{"pid":5,"cwd":"/work","name":"fix","status":"busy"}]')).toEqual({
      sessions: [{ pid: 5, cwd: '/work', name: 'fix', status: 'busy' }],
    });
    expect(listing('[{"pid":6,"cwd":3,"name":null,"status":{}}]')).toEqual({ sessions: [{ pid: 6 }] });
  });

  it('reports a failed, unreadable or unknown listing as an error', () => {
    expect(listing('', 1)).toEqual({ error: 'exit 1' });
    expect(listing('not json')).toEqual({ error: 'not JSON' });
    expect(listing('{"other":1}')).toEqual({ error: 'unknown output format' });
  });
});
