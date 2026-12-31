import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** What reading the machine-id files does: gives this id, or fails with this code. With `failingFile` set, only that file fails. */
const machine = vi.hoisted(() => ({ id: 'machine-a', failure: '', failingFile: '' }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      const file = args[0];
      if (file !== '/etc/machine-id' && file !== '/var/lib/dbus/machine-id') return actual.readFileSync(...args);
      if (machine.failure && (!machine.failingFile || machine.failingFile === file)) {
        throw Object.assign(new Error(`${machine.failure}: machine id`), { code: machine.failure });
      }
      return `${machine.id}\n`;
    }) as typeof actual.readFileSync,
  };
});

import { recoverAutoCommand } from '../commands/recover.js';
import { captured, fixture, GONE, roots, savedEnv, sessionRow, startedSessions, useFake } from './recover-offers-fixture.js';

const BOOT = 2_000_000_000;

describe('omc recover auto and the machine id', () => {
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    process.env.OMC_RECOVER = '1';
    machine.failure = '';
    machine.failingFile = '';
  });

  afterEach(() => {
    process.env.PATH = savedEnv.PATH;
    process.env.OMC_FAKE_LOG = savedEnv.OMC_FAKE_LOG;
    process.env.OMC_RECOVER = savedEnv.OMC_RECOVER;
  });

  it('applies the saved cutoff when the machine id can no longer be read after the scan', async () => {
    const f = fixture();
    sessionRow(f, 'late', {}, BOOT - 3600);
    sessionRow(f, 'early', {}, BOOT - 3600 - 60 * 60);
    useFake(f);
    await recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: BOOT, processInfo: () => null }, captured().out);
    expect(startedSessions(f)).toEqual(['omc-recover-late']);

    // Only the saved cutoff still knows the newest session. The host lookup of the scan runs before the age is judged.
    rmSync(join(f.omcRoot, 'state', 'sessions', 'late', 'recover.json'));
    const second = captured();
    await recoverAutoCommand({
      globalRoot: f.globalRoot,
      bootTime: BOOT,
      processInfo: () => {
        machine.failure = 'EIO';
        return null;
      },
    }, second.out);
    expect(machine.failure).toBe('EIO');
    expect(second.lines).toContainEqual(expect.stringContaining('early: skipped, stopped before the restart'));
    expect(startedSessions(f)).toEqual(['omc-recover-late']);
  });

  it('resumes nothing when the machine id cannot be read at all, but uses the host name when there is none', async () => {
    const f = fixture();
    useFake(f);
    const settings = { globalRoot: f.globalRoot, bootTime: BOOT, processInfo: () => null };
    machine.failure = 'EIO';
    // A new process has not read the machine id before.
    vi.resetModules();
    const fresh = await import('../commands/recover.js');
    const freshFixture = await import('./recover-offers-fixture.js');
    const blocked = captured();
    expect(await fresh.recoverAutoCommand(settings, blocked.out)).toBe(1);
    expect(blocked.lines).toEqual([expect.stringMatching(/^machine id could not be read: EIO.*; nothing resumed$/)]);
    expect(existsSync(join(f.globalRoot, 'recover', 'age-cutoffs.json'))).toBe(false);

    machine.failure = 'ENOENT';
    freshFixture.sessionRow(f, 'only', {}, BOOT - 3600);
    expect(await fresh.recoverAutoCommand(settings, captured().out)).toBe(0);
    expect(startedSessions(f)).toEqual(['omc-recover-only']);
  });

  it('a machine id file that cannot be read does not stop the next one', async () => {
    machine.failure = 'EACCES';
    machine.failingFile = '/etc/machine-id';
    // A fresh process: the id is read here, not kept from an earlier test.
    vi.resetModules();
    const lib = await import('../../../scripts/lib/session-recover.mjs');
    expect(lib.readMachineId()).toBe('machine-a');
  });

  it('a session started while the machine id could not be read is unknown, never resumed, and its activity counts after a restart', async () => {
    const f = fixture();
    useFake(f);
    // A fresh process: a machine id read once is kept, so the failing start must come before any successful read.
    vi.resetModules();
    const lib = await import('../../../scripts/lib/session-recover.mjs');
    const fresh = await import('../commands/recover.js');
    const bootTime = lib.bootTimeNow();

    machine.failure = 'EIO';
    // The older session has its machine id from before the read failed, and its last activity is an hour old.
    sessionRow(f, 'older', { machineId: 'machine-a', bootTime }, Math.floor(Date.now() / 1000) - 3600);
    // The newer session starts now. SessionStart cannot read the machine id, so it records none.
    const transcript = sessionRow(f, 'started');
    lib.recordSessionForRecovery({
      omcRoot: f.omcRoot,
      directory: f.project,
      data: { transcript_path: transcript },
      sessionId: 'started',
      env: { OMC_RECOVER: '1', OMC_STATE_DIR: f.globalRoot },
      lookup: GONE,
    });
    expect(lib.readRecoverRecord(f.omcRoot, 'started')).toMatchObject({ machineId: null, machineIdUnreadable: true, hostname: lib.hostnameNow() });

    // The id reads again. The machine restarted after both sessions started.
    machine.failure = '';
    const io = captured();
    expect(await fresh.recoverAutoCommand({ globalRoot: f.globalRoot, bootTime: bootTime + 10_000, processInfo: GONE }, io.out)).toBe(0);
    expect(io.lines).toEqual(expect.arrayContaining([
      'started: host could not be read; not resumed',
      expect.stringMatching(/^older: skipped, stopped before the restart/),
    ]));
    expect(startedSessions(f)).toEqual([]);
  });
});
