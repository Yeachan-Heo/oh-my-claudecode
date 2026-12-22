// The supervisor's decisions of the managed local model service, without a server: the clock, the lease count, the server signal and the exit are
// injected into supervisorControl (lib/local-service.cjs), so the idle stop, a lease taken after the stop decision, and the removal or failure
// mark of the record run here as plain calls.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { supervisorControl } = require('../../../scripts/provider/lib/local-service.cjs');

const OWN_PID = 4242;
const service = { healthUrl: 'http://127.0.0.1:9/models', idleStopMs: 1000, readyTimeoutMs: 5000 };

describe('managed local service: supervisor control', () => {
  let dir;
  let clock;
  let leases;
  let signals;
  let exits;
  let pidFile;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'local-service-control-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // A fresh supervisor record of this process, written to the record file as the supervisor writes it; the clock starts at 0.
  function control({ leaseCount = () => 0 } = {}) {
    pidFile = join(dir, `service-${Math.random().toString(36).slice(2)}.pid`);
    const record = { runner: { pid: OWN_PID, start: null }, server: { pid: 9999, start: null }, ready: false, ts: 0 };
    writeFileSync(pidFile, JSON.stringify(record));
    clock = 0;
    leases = leaseCount;
    signals = [];
    exits = [];
    return supervisorControl({
      dir,
      pidFile,
      ownPid: OWN_PID,
      service,
      record,
      now: () => clock,
      leases: () => leases(),
      signalServer: () => signals.push('TERM'),
      log: { line() {} },
      exit: (code) => exits.push(code),
    });
  }
  const onFile = () => JSON.parse(readFileSync(pidFile, 'utf8'));

  it('stops the server once the service has been idle for idleStopMs without leases', () => {
    const sup = control();
    sup.answered(true);
    clock = 500;
    sup.tick();
    expect(signals).toHaveLength(0);
    clock = 1100;
    sup.tick();
    expect(signals).toEqual(['TERM']);
    expect(onFile().stopping).toBe(true);
  });

  // The idle stop is decided, the mark is written, then the lease count is read again: a launcher that took its lease in between keeps the server.
  it('gives way to a lease taken after the idle decision: the mark is cleared and the server keeps running', () => {
    // No lease when the tick decides, one when the decision re-reads the lease count: the lease arrives in between.
    let reads = 0;
    const sup = control({ leaseCount: () => (reads++ === 0 ? 0 : 1) });
    sup.answered(true);
    clock = 1100;
    sup.tick();
    expect(signals).toHaveLength(0);
    expect(onFile().stopping).toBe(false);
    expect(sup.isStopping()).toBe(false);
  });

  it('keeps the server while a lease is held, however long the service has been ready', () => {
    const sup = control({ leaseCount: () => 1 });
    sup.answered(true);
    clock = 9000;
    sup.answered(true);
    clock = 10000;
    sup.tick();
    expect(signals).toHaveLength(0);
  });

  it('stops a service that never became ready within readyTimeoutMs, even with leases held', () => {
    const sup = control({ leaseCount: () => 1 });
    clock = 5000;
    sup.tick();
    expect(signals).toEqual(['TERM']);
    expect(onFile().stopping).toBe(true);
  });

  it('removes its record when the server ends after a normal stop', () => {
    const sup = control();
    sup.answered(true);
    clock = 1100;
    sup.tick();
    sup.finish('server ended (0)', 0);
    expect(existsSync(pidFile)).toBe(false);
    expect(exits).toEqual([0]);
  });

  it('keeps a failure mark when the server ends before it was ready', () => {
    const sup = control();
    sup.finish('server ended (1)', 1);
    const record = onFile();
    expect(record.failed.code).toBe(1);
    expect(typeof record.failed.ts).toBe('number');
    expect(exits).toEqual([0]);
  });

  it('removes the record instead of marking a failure while the supervisor stops the server', () => {
    const sup = control();
    sup.stopServer('signal SIGTERM');
    sup.finish('server ended (1)', 1);
    expect(existsSync(pidFile)).toBe(false);
  });

  it('leaves the record of another supervisor alone', () => {
    const sup = control();
    const other = { ...onFile(), runner: { pid: OWN_PID + 1, start: null } };
    writeFileSync(pidFile, JSON.stringify(other));
    sup.finish('server ended (0)', 0);
    expect(onFile()).toEqual(other);
  });
});
