import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { hostnameNow, machineIdNow } from '../../../../scripts/lib/session-recover.mjs';
import { type ProcessLookup, scanRecoverableSessions, scanSessions } from '../scan.js';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Fixture {
  globalRoot: string;
  project: string;
  omcRoot: string;
}

function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'omc-recover-scan-'));
  roots.push(base);
  const globalRoot = join(base, 'global');
  const project = join(base, 'project');
  const omcRoot = join(project, '.omc');
  mkdirSync(join(globalRoot, 'recover'), { recursive: true });
  mkdirSync(join(omcRoot, 'state', 'runs'), { recursive: true });
  writeFileSync(
    join(globalRoot, 'recover', 'projects.jsonl'),
    `${JSON.stringify({ projectRoot: project, omcRoot, ts: '2026-12-16T08:00:00Z' })}\n`,
  );
  return { globalRoot, project, omcRoot };
}

function writeLedger(f: Fixture, rows: Record<string, unknown>[]): void {
  writeFileSync(join(f.omcRoot, 'state', 'runs', 'ledger.jsonl'), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
}

function writeMode(f: Fixture, sid: string, active: boolean): void {
  const dir = join(f.omcRoot, 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ralph-state.json'), JSON.stringify({ active, current_phase: 'execution' }));
}

function writeRecord(f: Fixture, sid: string, record: Record<string, unknown>): void {
  const dir = join(f.omcRoot, 'state', 'sessions', sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'recover.json'), JSON.stringify({
    cwd: f.project,
    bootTime: 1000,
    permission_mode: 'default',
    pluginRoot: null,
    hostPid: 4242,
    hostStart: HOST_START,
    machineId: machineIdNow(),
    hostname: hostnameNow(),
    ...record,
  }));
}

function writeTranscript(f: Fixture, name: string, rows: unknown[]): string {
  const path = join(f.project, name);
  writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
  return path;
}

const START = { ts: '2026-12-16T08:00:00Z', run: 'ralph', sessionId: 'abc', event: 'start' };
const END = { ts: '2026-12-16T09:00:00Z', run: 'ralph', sessionId: 'abc', event: 'end', outcome: 'completed' };
const ASSISTANT = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } };
const USER = { type: 'user', message: { role: 'user', content: 'fix it' } };

/** The session as a crash leaves it: a start edge, an active mode, a record with its claude host, and a transcript. */
function seed(
  f: Fixture,
  opts: { rows?: unknown[]; record?: Record<string, unknown>; active?: boolean; ledger?: Record<string, unknown>[] } = {},
): void {
  writeLedger(f, opts.ledger ?? [START]);
  writeMode(f, 'abc', opts.active ?? true);
  writeRecord(f, 'abc', { transcript_path: writeTranscript(f, 't.jsonl', opts.rows ?? [ASSISTANT]), ...opts.record });
}

// Host process lookups. The record holds pid 4242 with the start time ps prints under the fixed locale and zone (UTC).
const HOST_START = 'Tue Dec 22 09:00:00 2026';
const GONE: ProcessLookup = () => null;
const LIVE: ProcessLookup = () => ({ ppid: 1, start: HOST_START, args: 'claude --resume abc' });
const SHIFTED: ProcessLookup = () => ({ ppid: 1, start: 'Tue Dec 22 09:00:01 2026', args: 'bash' });
const REUSED: ProcessLookup = () => ({ ppid: 1, start: 'Mon Dec 21 08:00:00 2026', args: 'bash' });
const UNREADABLE: ProcessLookup = () => {
  throw new Error('ps cannot run');
};

function scan(f: Fixture, lookup: ProcessLookup, bootTime = 5000) {
  return scanRecoverableSessions({ globalRoot: f.globalRoot, bootTime, processInfo: lookup });
}

describe('scanSessions: unknown hosts', () => {
  it('a host that cannot be checked is unknown, not interrupted', () => {
    const f = fixture();
    seed(f);
    expect(scanSessions({ globalRoot: f.globalRoot, bootTime: 5000, processInfo: UNREADABLE })).toEqual({
      candidates: [],
      unknown: [{
        sessionId: 'abc',
        projectRoot: f.project,
        cwd: f.project,
      }],
      ageOnly: [expect.objectContaining({ sessionId: 'abc', reason: 'boot-changed' })],
      unreadable: [],
    });
  });

  it('a record whose host could not be read when SessionStart wrote it is unknown, whatever the process table says, on the same boot', () => {
    const f = fixture();
    seed(f, { record: { hostPid: null, hostStart: null, hostUnreadable: true } });
    expect(scanSessions({ globalRoot: f.globalRoot, bootTime: 1000, processInfo: GONE })).toMatchObject({
      candidates: [],
      unknown: [{ sessionId: 'abc' }],
    });
  });

  it('a record whose host could not be read is interrupted after a restart, with reason boot-changed: the restart ended that host', () => {
    const f = fixture();
    seed(f, { record: { hostPid: null, hostStart: null, hostUnreadable: true } });
    expect(scanSessions({ globalRoot: f.globalRoot, bootTime: 5000, processInfo: GONE })).toMatchObject({
      candidates: [{ sessionId: 'abc', reason: 'boot-changed' }],
      unknown: [],
    });
  });

  it('a live host and a host of another machine are not unknown', () => {
    const f = fixture();
    seed(f);
    expect(scanSessions({ globalRoot: f.globalRoot, bootTime: 5000, processInfo: LIVE })).toEqual({
      candidates: [], unknown: [], ageOnly: [expect.objectContaining({ sessionId: 'abc', reason: 'boot-changed' })], unreadable: [],
    });
    const other = fixture();
    seed(other, { record: { hostPid: null, hostStart: null, hostUnreadable: true, machineId: 'another-machine' } });
    expect(scanSessions({ globalRoot: other.globalRoot, bootTime: 5000, processInfo: GONE })).toEqual({ candidates: [], unknown: [], ageOnly: [], unreadable: [] });
  });
  it('two index rows with one state root list a session once: a candidate after a restart, unknown on the same boot', () => {
    const f = fixture();
    seed(f, { record: { hostPid: null, hostStart: null, hostUnreadable: true } });
    const rows = [f.project, `${f.project}-2`].map((projectRoot) => `${JSON.stringify({ projectRoot, omcRoot: f.omcRoot, ts: '2026-12-16T08:00:00Z' })}\n`);
    writeFileSync(join(f.globalRoot, 'recover', 'projects.jsonl'), rows.join(''));
    expect(scanSessions({ globalRoot: f.globalRoot, bootTime: 5000, processInfo: GONE }).candidates).toHaveLength(1);
    expect(scanSessions({ globalRoot: f.globalRoot, bootTime: 1000, processInfo: GONE }).unknown).toHaveLength(1);
  });
  it('one session under two state roots, unread in the first and gone in the second, is a candidate once', () => {
    const f = fixture();
    seed(f, { record: { hostPid: null, hostStart: null, hostUnreadable: true } });
    // The same session id under a second project (its cwd moved): the record there names a host that is gone.
    const g: Fixture = { globalRoot: f.globalRoot, project: join(f.project, '..', 'moved'), omcRoot: join(f.project, '..', 'moved', '.omc') };
    mkdirSync(join(g.omcRoot, 'state', 'runs'), { recursive: true });
    seed(g);
    const rows = [f, g].map((root) => `${JSON.stringify({ projectRoot: root.project, omcRoot: root.omcRoot, ts: '2026-12-16T08:00:00Z' })}\n`);
    writeFileSync(join(f.globalRoot, 'recover', 'projects.jsonl'), rows.join(''));
    const scanned = scanSessions({ globalRoot: f.globalRoot, bootTime: 1000, processInfo: GONE });
    expect(scanned.candidates).toHaveLength(1);
    expect(scanned.candidates[0]).toMatchObject({ sessionId: 'abc', omcRoot: g.omcRoot, reason: 'host-exited' });
    expect(scanned.unknown).toEqual([]);
  });
});

describe('scanRecoverableSessions', () => {
  it('a host that is gone after a boot change is listed as boot-changed', () => {
    const f = fixture();
    seed(f);
    expect(scan(f, GONE)).toMatchObject([{ sessionId: 'abc', kind: 'interrupted_turn', reason: 'boot-changed', cwd: f.project }]);
  });

  it('a host that is gone in the same boot is listed as host-exited', () => {
    const f = fixture();
    seed(f);
    expect(scan(f, GONE, 1000)).toMatchObject([{ sessionId: 'abc', reason: 'host-exited' }]);
  });

  it('a record without a machine id is not listed, whatever the process table says', () => {
    const f = fixture();
    seed(f, { record: { machineId: undefined } });
    expect(scan(f, GONE)).toEqual([]);
  });

  it('a pid that now belongs to another process counts as a gone host', () => {
    const f = fixture();
    seed(f);
    expect(scan(f, REUSED, 1000)).toMatchObject([{ sessionId: 'abc', reason: 'host-exited' }]);
  });

  it('a live host is never listed, even after a boot change and an idle transcript', () => {
    const f = fixture();
    seed(f);
    expect(scan(f, LIVE)).toEqual([]);
  });

  it('a host whose start time moved by one second is still alive, so it is not listed', () => {
    const f = fixture();
    seed(f);
    expect(scan(f, SHIFTED, 1000)).toEqual([]);
  });

  it('a host that cannot be checked is not listed', () => {
    const f = fixture();
    seed(f);
    expect(scan(f, UNREADABLE)).toEqual([]);
  });

  it('a session whose record names no host is not listed, whatever its transcript', () => {
    const f = fixture();
    seed(f, { record: { hostPid: null, hostStart: null } });
    expect(scan(f, GONE)).toEqual([]);
  });

  it('a session without a recover record is not listed', () => {
    const f = fixture();
    writeLedger(f, [START]);
    writeMode(f, 'abc', true);
    expect(scan(f, GONE)).toEqual([]);
  });

  it('a mode switched off by a direct write, with no end edge, is not resumed', () => {
    const f = fixture();
    seed(f, { active: false });
    expect(scan(f, GONE)).toEqual([]);
  });

  it('a mode whose state file is gone is not resumed', () => {
    const f = fixture();
    seed(f);
    rmSync(join(f.omcRoot, 'state', 'sessions', 'abc', 'ralph-state.json'));
    expect(scan(f, GONE)).toEqual([]);
  });

  it('an end edge after the start clears the session', () => {
    const f = fixture();
    seed(f, { ledger: [START, END] });
    expect(scan(f, GONE)).toEqual([]);
  });

  it('a user prompt without an answer as the last row is interrupted_prompt', () => {
    const f = fixture();
    seed(f, { rows: [ASSISTANT, USER] });
    expect(scan(f, GONE)).toMatchObject([{ sessionId: 'abc', kind: 'interrupted_prompt' }]);
  });

  it('a missing transcript is degraded_history', () => {
    const f = fixture();
    seed(f, { record: { transcript_path: join(f.project, 'gone.jsonl') } });
    expect(scan(f, GONE)).toMatchObject([{ sessionId: 'abc', kind: 'degraded_history', reason: 'boot-changed' }]);
  });
});
