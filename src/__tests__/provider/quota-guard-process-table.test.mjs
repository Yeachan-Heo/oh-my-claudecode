/* global process */
// processTable of scripts/provider/provider-quota-guard.cjs: off Linux the process table is read with `ps`, run with LC_ALL=C.
// An empty or unparsable table is an error, and stopMatching logs it to quota-guard.log instead of stopping nothing silently.
// The `ps` on PATH is a stub that records its LC_ALL and prints the table given per test. The platform is set to darwin while the
// module loads (LINUX is read at load time) and restored right after. POSIX only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const require = createRequire(import.meta.url);
const GUARD = fileURLToPath(new URL('../../../scripts/provider/provider-quota-guard.cjs', import.meta.url));
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
const originalPath = process.env.PATH;
const originalLcAll = process.env.LC_ALL;

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'quota-process-table-')));
const stubDir = join(root, 'bin');
const envLog = join(root, 'ps-lc-all.txt');
const ROWS = [
  '    1     0 Mon Dec 21 10:00:00 2026 /sbin/init',
  '   42     1 Mon Dec 21 10:00:01 2026 worker --marker',
];

// Replaces the ps stub: it records LC_ALL, then runs the given shell body (the table it prints, or a failure).
const stubPs = (body) => {
  mkdirSync(stubDir, { recursive: true });
  const ps = join(stubDir, 'ps');
  writeFileSync(ps, ['#!/bin/sh', `echo "$LC_ALL" >> ${envLog}`, body].join('\n') + '\n');
  chmodSync(ps, 0o755);
};
const echoRows = (rows) => rows.map((row) => `echo '${row}'`).join('\n');

// Loads the guard as on macOS (the process table is used there); the module keeps its platform decision after the restore.
function loadGuardAsDarwin() {
  delete require.cache[require.resolve(GUARD)];
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  try {
    return require(GUARD);
  } finally {
    Object.defineProperty(process, 'platform', platformDescriptor);
  }
}

let guard;

beforeAll(() => {
  process.env.PATH = `${stubDir}${delimiter}${originalPath}`;
  process.env.LC_ALL = 'de_DE.UTF-8'; // not C: the stub must see C only if the guard sets it
  guard = loadGuardAsDarwin();
});

afterAll(() => {
  process.env.PATH = originalPath;
  if (originalLcAll === undefined) delete process.env.LC_ALL;
  else process.env.LC_ALL = originalLcAll;
  rmSync(root, { recursive: true, force: true });
});

describe('quota guard process table (ps)', () => {
  it('ps is run with LC_ALL=C and its rows are parsed into the children of a pid', () => {
    stubPs(echoRows(ROWS));
    rmSync(envLog, { force: true });
    const tree = guard.descendantTree(1, new Set(), undefined, guard.processTable());
    expect(readFileSync(envLog, 'utf8').trim().split('\n')).toEqual(['C']);
    expect(tree).toEqual([{ pid: 42, start: 'Mon Dec 21 10:00:01 2026' }]);
  });

  it('an empty process table is an error, not an empty tree', () => {
    stubPs('exit 0');
    expect(() => guard.descendantTree(1, new Set(), undefined, guard.processTable())).toThrow(/ps process table unreadable/);
  });

  it('a failing ps is an error', () => {
    stubPs('exit 1');
    expect(() => guard.descendantTree(1, new Set(), undefined, guard.processTable())).toThrow(/ps process table unreadable/);
  });

  it('output without a readable row is an error (the output format is not the one parsed)', () => {
    stubPs("echo 'no table here'");
    expect(() => guard.descendantTree(1, new Set(), undefined, guard.processTable())).toThrow(/ps process table has no readable rows/);
  });

  it('stopMatching logs an unreadable table to quota-guard.log and stops nothing', () => {
    stubPs('exit 0');
    const dir = realpathSync.native(mkdtempSync(join(root, 'state-')));
    const stopped = guard.stopMatching('provider-quota-guard-no-such-marker', dir, {});
    expect(stopped).toBe(0);
    expect(readFileSync(join(dir, 'quota-guard.log'), 'utf8')).toMatch(/process table unreadable \(ps process table unreadable\)/);
  });
});

// stopMatching off Linux (the module is loaded as darwin) with an injected process table: the table is read before SIGTERM, again
// before SIGTERM is sent (the signal table), and again before the SIGKILL stage. SIGKILL goes through process.kill, which is replaced
// for the call so that no real signal is sent; SIGTERM goes through the injected sender, or through the replaced process.kill.
describe('quota guard stopMatching, signals with the table read again', () => {
  const MARKER = 'quota-stop-marker-s5980';
  const row = (pid, ppid, cmd) => ({ ppid, start: `start-of-${pid}`, cmd });
  // Five processes: 2001 carries the marker, 2002 and 2003 are its children, 2004 a child of 2002, 2005 a child of 2003.
  const TREE = [
    [1, row(1, 0, '/sbin/init')],
    [2001, row(2001, 1, `sleep ${MARKER}`)],
    [2002, row(2002, 2001, 'child-a')],
    [2003, row(2003, 2001, 'child-b')],
    [2004, row(2004, 2002, 'grandchild-a')],
    [2005, row(2005, 2003, 'grandchild-b')],
  ];
  const FIVE = [2001, 2002, 2003, 2004, 2005];
  // The table read when pid 2002 was taken by an unrelated process (new start time, parent 1) and 2003 got a new child 2006.
  const reusedTable = () => {
    const table = new Map(TREE);
    table.set(2002, { ppid: 1, start: 'start-of-2002-reused', cmd: 'unrelated process' });
    table.set(2006, row(2006, 2003, 'new-child'));
    return table;
  };

  // realSigterm: SIGTERM goes through the guard's own sender (process.kill), not the injected one.
  function stopWith(readTable, { realSigterm = false } = {}) {
    const dir = realpathSync.native(mkdtempSync(join(root, 'kill-')));
    const termed = [];
    const killed = [];
    const realKill = process.kill;
    process.kill = (pid, signal) => {
      if (signal === 'SIGKILL') { killed.push(pid); return true; }
      if (signal === 'SIGTERM') { termed.push(pid); return true; }
      return realKill.call(process, pid, signal);
    };
    let n;
    try {
      const inject = { processTable: readTable };
      if (!realSigterm) inject.sendSigterm = (targets) => { for (const t of targets) termed.push(t.pid); return targets.length; };
      n = guard.stopMatching(MARKER, dir, { OMC_PROVIDER_STOP_KILL_MS: '0' }, inject);
    } finally {
      process.kill = realKill;
    }
    return { n, dir, termed: [...new Set(termed)].sort((a, b) => a - b), killed: killed.sort((a, b) => a - b) };
  }

  it('a failed table read before SIGTERM sends no signal and is logged', () => {
    let reads = 0;
    const readTable = () => {
      reads += 1;
      if (reads === 2) throw new Error('table unreadable before the signal');
      return new Map(TREE);
    };
    const r = stopWith(readTable);
    expect(reads, 'the table of the match, then the failed read before SIGTERM; no read follows').toBe(2);
    expect(r.n, 'returned count: no target signalled').toBe(0);
    expect(r.termed, 'no SIGTERM without a table to check the start times against').toEqual([]);
    expect(r.killed, 'no SIGKILL: no signal was sent').toEqual([]);
    expect(readFileSync(join(r.dir, 'quota-guard.log'), 'utf8')).toMatch(/process table unreadable before a signal \(table unreadable before the signal\); the matched target was not signalled/);
  });

  it('the read before the SIGKILL stage fails once: the retry reads a table and SIGKILL goes to the five of it', () => {
    let reads = 0;
    const readTable = () => {
      reads += 1;
      if (reads === 3) throw new Error('table unreadable on the first retry');
      return new Map(TREE);
    };
    const r = stopWith(readTable);
    expect(reads, 'match, signal table, one failed read and its retry').toBe(4);
    expect(r.n, 'returned count: the target').toBe(1);
    expect(r.termed, 'SIGTERM to the tree and the target').toEqual(FIVE);
    expect(r.killed, 'SIGKILL to the same five, by the retried table').toEqual(FIVE);
  });

  it('both reads before the SIGKILL stage fail: no SIGKILL is sent and the round logs it', () => {
    let reads = 0;
    const readTable = () => {
      reads += 1;
      if (reads >= 3) throw new Error('table unreadable');
      return new Map(TREE);
    };
    const r = stopWith(readTable);
    expect(reads, 'match, signal table, then two failed reads').toBe(4);
    expect(r.termed, 'SIGTERM still goes to the tree and the target').toEqual(FIVE);
    expect(r.killed, 'no SIGKILL without a fresh table').toEqual([]);
    expect(readFileSync(join(r.dir, 'quota-guard.log'), 'utf8')).toMatch(/no fresh process table before SIGKILL \(two reads failed\): no SIGKILL sent/);
  });

  it('a pid taken by another process is not signalled, and a new child of the target is', () => {
    let reads = 0;
    const readTable = () => {
      reads += 1;
      return reads === 1 ? new Map(TREE) : reusedTable();
    };
    const r = stopWith(readTable);
    expect(reads, 'match, signal table, before SIGKILL').toBe(3);
    expect(r.killed, '2002 (new start time) is not killed; 2006 (new child) is').toEqual([2001, 2003, 2004, 2005, 2006]);
    expect(r.killed).not.toContain(2002);
  });

  it('with the real SIGTERM sender, a pid whose start differs in the signal table gets no SIGTERM', () => {
    let reads = 0;
    const readTable = () => {
      reads += 1;
      return reads === 1 ? new Map(TREE) : reusedTable();
    };
    const r = stopWith(readTable, { realSigterm: true });
    expect(r.termed, '2002 (new start time in the table read before the signals) is not signalled').toEqual([2001, 2003, 2004, 2005]);
    expect(r.killed).not.toContain(2002);
  });

  it('control: with reads that work, the same five get SIGTERM and SIGKILL', () => {
    let reads = 0;
    const readTable = () => { reads += 1; return new Map(TREE); };
    const r = stopWith(readTable);
    expect(reads).toBe(3);
    expect(r.termed).toEqual(FIVE);
    expect(r.killed).toEqual(FIVE);
  });
});
