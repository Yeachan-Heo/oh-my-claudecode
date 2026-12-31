/**
 * Handoff of the PR watch daemon to newer installed code (OMC_DAEMON_HANDOFF=1). The successor is a real node process
 * whose daemon module is a stand-in at a fake package root; the checks and the spawn of the handoff run for real.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { announceDaemonCode, nextDaemonCode, RUNNING_VERSION } from '../../../lib/daemon-code.js';
import { handOffToNewerCode, processStartToken, prWatchDaemonStatus, runDaemonLoop } from '../daemon.js';
import { addWatch, mutateRecord, prWatchRoot, readRecord, type PrKey } from '../store.js';
import type { PrWatchEvent } from '../transitions.js';

const TEST_MS = 30_000;
const KEY: PrKey = { host: 'github.com', owner: 'acme', repo: 'app', number: 12 };
const EVENT: PrWatchEvent = { kind: 'ci_failure', key: 'ci-1', summary: 'build failed on PR 12' };
// A successor that keeps running until it is stopped.
const RUNS = 'export function runDaemonProcess() { setInterval(() => {}, 1000); }\n';
// A successor that loads and then throws when it starts.
const FAILS = "export function runDaemonProcess() { throw new Error('broken successor'); }\n";

interface PidRecord {
  pid: number;
  startToken: string;
  version?: string;
}

describe('pr-watch daemon handoff to newer installed code', () => {
  const saved = { OMC_HOME: process.env.OMC_HOME, OMC_DAEMON_HANDOFF: process.env.OMC_DAEMON_HANDOFF };
  let home: string;
  let root: string;
  let successors: number[] = [];

  function newerRoot(version: string, daemonSource: string): string {
    const dir = join(home, `omc-${version}`);
    mkdirSync(join(dir, 'dist', 'features', 'pr-watch'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'oh-my-claudecode', version, type: 'module' }));
    writeFileSync(join(dir, 'dist', 'features', 'pr-watch', 'daemon.js'), daemonSource);
    return dir;
  }

  // The record the start path writes for this process while OMC_DAEMON_HANDOFF=1.
  function ownRecord(): PidRecord {
    return { pid: process.pid, startToken: processStartToken(process.pid) ?? '', version: RUNNING_VERSION };
  }

  function readPidFile(): PidRecord {
    return JSON.parse(readFileSync(join(root, 'daemon.pid'), 'utf8')) as PidRecord;
  }

  function stopSuccessors(): void {
    for (const pid of successors) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Already gone.
      }
    }
    successors = [];
  }

  beforeEach(() => {
    // realpath: the daemon compares paths it reads back, and a symlinked tmp root (macOS) would differ from them.
    home = realpathSync(mkdtempSync(join(tmpdir(), 'pr-watch-handoff-')));
    process.env.OMC_HOME = home;
    process.env.OMC_DAEMON_HANDOFF = '1';
    root = prWatchRoot();
    addWatch({ ...KEY, url: 'https://github.com/acme/app/pull/12', cwd: home, nowMs: 1 }, root);
    mutateRecord(KEY, (record) => { record.pending.push(EVENT); }, root);
    writeFileSync(join(root, 'daemon.pid'), JSON.stringify(ownRecord()));
  });

  afterEach(() => {
    stopSuccessors();
    rmSync(home, { recursive: true, force: true });
    if (saved.OMC_HOME === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = saved.OMC_HOME;
    if (saved.OMC_DAEMON_HANDOFF === undefined) delete process.env.OMC_DAEMON_HANDOFF;
    else process.env.OMC_DAEMON_HANDOFF = saved.OMC_DAEMON_HANDOFF;
  });

  it('moves the watch: the record names the successor pid and its version, and pending events stay', async () => {
    expect(announceDaemonCode(newerRoot('999.0.1', RUNS), { OMC_DAEMON_HANDOFF: '1' })).toBe('written');

    // The loop returns once the successor is up: this process then stops.
    await expect(runDaemonLoop(root, process.env)).resolves.toBeUndefined();

    const record = readPidFile();
    successors.push(record.pid);
    expect(record.pid).not.toBe(process.pid);
    expect(record.version).toBe('999.0.1');
    expect(prWatchDaemonStatus(root)).toEqual({ running: true, pid: record.pid });
    expect(readRecord(KEY, root)?.pending).toEqual([EVENT]);
  }, TEST_MS);

  it('a successor that fails leaves this process with its own record, and the version is not taken again for now', async () => {
    expect(announceDaemonCode(newerRoot('999.0.2', FAILS), { OMC_DAEMON_HANDOFF: '1' })).toBe('written');

    await expect(handOffToNewerCode(root, process.env)).resolves.toBe(false);

    expect(readPidFile()).toEqual(ownRecord());
    expect(prWatchDaemonStatus(root)).toEqual({ running: true, pid: process.pid });
    expect(readRecord(KEY, root)?.pending).toEqual([EVENT]);
    expect(nextDaemonCode()).toBeNull();
    expect(readFileSync(join(root, 'daemon.log'), 'utf8')).toContain('"event":"handoff_failed"');
  }, TEST_MS);

  it('without OMC_DAEMON_HANDOFF=1 nothing moves: no successor starts and the record stays as it was', async () => {
    expect(announceDaemonCode(newerRoot('999.0.3', RUNS), { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    delete process.env.OMC_DAEMON_HANDOFF;
    const before = readFileSync(join(root, 'daemon.pid'), 'utf8');

    await expect(handOffToNewerCode(root, process.env)).resolves.toBe(false);

    expect(readFileSync(join(root, 'daemon.pid'), 'utf8')).toBe(before);
    expect(existsSync(join(root, 'daemon.log'))).toBe(false);
  }, TEST_MS);
});
