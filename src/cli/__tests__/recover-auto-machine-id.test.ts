import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** What reading the machine-id files does: gives this id, or fails with this code. */
const machine = vi.hoisted(() => ({ id: 'machine-a', failure: '' }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      if (args[0] !== '/etc/machine-id' && args[0] !== '/var/lib/dbus/machine-id') return actual.readFileSync(...args);
      if (machine.failure) throw Object.assign(new Error(`${machine.failure}: machine id`), { code: machine.failure });
      return `${machine.id}\n`;
    }) as typeof actual.readFileSync,
  };
});

import { recoverAutoCommand } from '../commands/recover.js';
import { captured, fixture, roots, savedEnv, sessionRow, startedSessions, useFake } from './recover-offers-fixture.js';

const BOOT = 2_000_000_000;

describe('omc recover auto and the machine id', () => {
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    process.env.OMC_RECOVER = '1';
    machine.failure = '';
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
});
