import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

// provider-quota-guard.cjs off Linux: the cwd of a stopped process (lsof on macOS, unknown on Windows) and the process tree on Windows.
// The guard is loaded with a faked process.platform (LINUX, MACOS and WIN32 are read at load time). Process table, SIGTERM and SIGKILL
// are injected or recorded, and `lsof` is a stub on PATH; no real process is signalled, and no test depends on the host's tools.

const require = createRequire(import.meta.url);
const GUARD = fileURLToPath(new URL('../../scripts/provider/provider-quota-guard.cjs', import.meta.url));
const { encodeProjectPath } = require('../../scripts/lib/encode-project-path.cjs') as { encodeProjectPath: (p: string) => string };

type Row = { ppid: number; start: string | null; cmd: string };
type Guard = {
  stopMatching: (pattern: string, dir: string, env: Record<string, string>, inject?: object) => number;
  descendantTree: (pid: number, protectedSet?: Set<number>, readStart?: unknown, table?: Map<number, Row> | null) => { pid: number; start: string | null }[];
};

const MARKER = 'quota-platform-marker';
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
const originalPath = process.env.PATH;

// Loads the guard as on the given platform. The platform is restored right after the require; the module keeps its decision.
function loadGuardAs(platform: string): Guard {
  delete require.cache[require.resolve(GUARD)];
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return require(GUARD) as Guard;
  } finally {
    Object.defineProperty(process, 'platform', platformDescriptor as PropertyDescriptor);
  }
}

// Records SIGKILL instead of sending it; other signals go through.
function recordSigkill() {
  const killed: number[] = [];
  const realKill = process.kill;
  process.kill = ((pid: number, signal?: string | number) => {
    if (signal === 'SIGKILL') {
      killed.push(pid);
      return true;
    }
    return realKill.call(process, pid, signal as NodeJS.Signals);
  }) as typeof process.kill;
  return { killed, restore: () => { process.kill = realKill; } };
}

// One stop of the marked process with an injected table; SIGTERM is injected too, so nothing is signalled.
function stopOnce(guard: Guard, table: Map<number, Row>, claudeDir: string, dir: string) {
  const sigkill = recordSigkill();
  try {
    const n = guard.stopMatching(MARKER, dir, { OMC_PROVIDER_STOP_KILL_MS: '0', CLAUDE_CONFIG_DIR: claudeDir }, {
      processTable: () => table,
      sendSigterm: (targets: unknown[]) => targets.length,
    });
    return { n, killed: sigkill.killed };
  } finally {
    sigkill.restore();
  }
}

// Process table with init and the marked process 2001 (parent 1), started after init.
function targetTable(cmd: string): Map<number, Row> {
  return new Map<number, Row>([
    [1, { ppid: 0, start: 'Mon Dec 21 10:00:00 2026', cmd: '/sbin/init' }],
    [2001, { ppid: 1, start: 'Mon Dec 21 10:00:01 2026', cmd }],
  ]);
}

// The one row of aborted.tsv as the guard writes it. No trim(): unknown cwd and session are empty last columns, and trim() would drop their tabs.
function abortedRow(dir: string): string {
  const [row] = readFileSync(join(dir, 'aborted.tsv'), 'utf8').split('\n');
  return row;
}

let root: string;
let claudeDir: string;
let stubDir: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quota-platforms-')));
  claudeDir = join(root, 'claude');
  stubDir = join(root, 'bin');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(stubDir, { recursive: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  process.env.PATH = originalPath;
});

describe('quota guard on Windows: cwd and session of a stopped process are unknown', () => {
  it('aborted.tsv gets a row without cwd or session, and quota-guard.log says they are unknown', () => {
    const guard = loadGuardAs('win32');
    const dir = realpathSync(mkdtempSync(join(root, 'win-')));
    const table = targetTable(`claude --settings settings-1.json ${MARKER}`);
    const r = stopOnce(guard, table, claudeDir, dir);
    expect(r.n, 'number of marked processes stopped').toBe(1);
    expect(r.killed, 'no SIGKILL for a process that is gone in the injected table').toEqual([2001]);
    const row = abortedRow(dir);
    expect(row.split('\t').slice(1), 'pid, --settings file, empty cwd, empty session').toEqual(['2001', 'settings-1.json', '', '']);
    expect(readFileSync(join(dir, 'quota-guard.log'), 'utf8')).toMatch(/working directory and session unknown on Windows/);
  });
});

// lsof is a POSIX shell stub on PATH; Windows has no such stub, and its cwd is not read at all (covered above).
describe.skipIf(process.platform === 'win32')('quota guard on macOS: cwd of a stopped process from lsof', () => {
  const lsofStub = (body: string) => {
    const path = join(stubDir, 'lsof');
    writeFileSync(path, ['#!/bin/sh', body].join('\n') + '\n');
    chmodSync(path, 0o755);
  };

  it('the cwd and the newest session come from lsof -a -p <pid> -d cwd -Fn', () => {
    const argsFile = join(root, 'lsof-args.txt');
    lsofStub(`echo "$@" > '${argsFile}'\nprintf 'p2001\\nfcwd\\nn/work/projekt-one\\n'`);
    process.env.PATH = `${stubDir}${delimiter}${originalPath}`;
    const projectDir = join(claudeDir, 'projects', encodeProjectPath('/work/projekt-one'));
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, 'stara.jsonl'), '');
    writeFileSync(join(projectDir, 'sesja-1.jsonl'), '');
    utimesSync(join(projectDir, 'stara.jsonl'), new Date('2020-01-01'), new Date('2020-01-01'));

    const guard = loadGuardAs('darwin');
    const dir = realpathSync(mkdtempSync(join(root, 'mac-')));
    const r = stopOnce(guard, targetTable(`claude --settings settings-1.json ${MARKER}`), claudeDir, dir);

    expect(r.n).toBe(1);
    expect(readFileSync(argsFile, 'utf8').trim(), 'lsof arguments').toBe('-a -p 2001 -d cwd -Fn');
    const row = abortedRow(dir);
    expect(row.split('\t').slice(1), 'pid, --settings file, cwd, session').toEqual(['2001', 'settings-1.json', '/work/projekt-one', 'sesja-1']);
    expect(() => readFileSync(join(dir, 'quota-guard.log'), 'utf8'), 'no Windows message on macOS').toThrow();
  });

  it('lsof that runs past its time limit gives an unknown cwd and does not block the stop', () => {
    lsofStub('exec sleep 30');
    process.env.PATH = `${stubDir}${delimiter}${originalPath}`;
    const guard = loadGuardAs('darwin');
    const dir = realpathSync(mkdtempSync(join(root, 'mac-slow-')));
    const started = Date.now();
    const r = stopOnce(guard, targetTable(`claude --settings settings-1.json ${MARKER}`), claudeDir, dir);

    expect(r.n).toBe(1);
    expect(Date.now() - started, 'lsof is cut off at its time limit, not after sleep 30').toBeLessThan(25_000);
    const row = abortedRow(dir);
    expect(row.split('\t').slice(1)).toEqual(['2001', 'settings-1.json', '', '']);
  }, 60_000);
});

describe('quota guard process tree on Windows: a child that started before its parent is not a child', () => {
  // 500 is the parent. 501 and 502 are real children (502 started in the same second). 503 is a reused pid of an older process whose
  // ParentProcessId still names 500, and 504 has no readable start time: neither is a child.
  const TABLE = new Map<number, Row>([
    [500, { ppid: 1, start: 'Mon Dec 21 10:00:05 2026', cmd: 'parent' }],
    [501, { ppid: 500, start: 'Mon Dec 21 10:00:06 2026', cmd: 'later child' }],
    [502, { ppid: 500, start: 'Mon Dec 21 10:00:05 2026', cmd: 'same-second child' }],
    [503, { ppid: 500, start: 'Mon Dec 21 09:00:00 2026', cmd: 'reused pid, older than parent' }],
    [504, { ppid: 500, start: null, cmd: 'start unreadable' }],
  ]);

  it('win32: only rows that did not start before the parent are in the tree', () => {
    const guard = loadGuardAs('win32');
    const pids = guard.descendantTree(500, new Set(), undefined, TABLE).map((d) => d.pid).sort();
    expect(pids).toEqual([501, 502]);
  });

  it('win32: start times are UTC, so the order holds on the night the clocks change in Europe/Warsaw', () => {
    // 29 Mar 2026 in Warsaw: local 02:00-02:59 does not exist, so local readings of 02:30 and 03:10 reorder. Both starts are UTC here.
    const table = new Map<number, Row>([
      [600, { ppid: 1, start: 'Sun Mar 29 02:30:00 2026', cmd: 'parent started 02:30 UTC' }],
      [601, { ppid: 600, start: 'Sun Mar 29 03:10:00 2026', cmd: 'child started 03:10 UTC' }],
      [700, { ppid: 1, start: 'Sun Mar 29 03:10:00 2026', cmd: 'parent started 03:10 UTC' }],
      [701, { ppid: 700, start: 'Sun Mar 29 02:30:00 2026', cmd: 'reused pid started 02:30 UTC, before its parent' }],
    ]);
    const savedTz = process.env.TZ;
    process.env.TZ = 'Europe/Warsaw';
    try {
      expect(new Date(2026, 2, 29, 12).getTimezoneOffset(), 'zone in effect: Warsaw summer time (UTC+2)').toBe(-120);
      const guard = loadGuardAs('win32');
      expect(guard.descendantTree(600, new Set(), undefined, table).map((d) => d.pid), 'child started after its parent').toEqual([601]);
      expect(guard.descendantTree(700, new Set(), undefined, table).map((d) => d.pid), 'child started before its parent').toEqual([]);
    } finally {
      if (savedTz === undefined) delete process.env.TZ;
      else process.env.TZ = savedTz;
    }
  });

  it('control: off Windows the same table gives every row with ppid 500 (no start check)', () => {
    const guard = loadGuardAs('darwin');
    const pids = guard.descendantTree(500, new Set(), undefined, TABLE).map((d) => d.pid).sort();
    expect(pids).toEqual([501, 502, 503, 504]);
  });
});
