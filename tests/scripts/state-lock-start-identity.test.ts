// The start identity that launchers compare on macOS and other Unix systems. ps is replaced by a stub that prints the start time in the
// zone and locale of its caller, the way ps does, so that each test can run its process in another zone.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { compareStartIdentity, processStartIdentity, recordedStartIdentity } from '../../scripts/lib/state-lock.mjs';

const START_EPOCH = 1798000000;
const PID = 4000001;
const OTHER_START = 'Mon Jan  1 00:00:00 2001';
// Europe/Berlin repeats 02:00-02:59 on 2026-10-25: the clocks go back at 03:00 CEST. 02:30 CEST is 00:30 UTC, 02:30 CET is 01:30 UTC.
const REPEATED_HOUR_FIRST_MS = Date.UTC(2026, 9, 25, 0, 30);
const REPEATED_HOUR_SECOND_MS = Date.UTC(2026, 9, 25, 1, 30);
const PS_STUB = `#!/bin/sh
LC_ALL=C exec date -d "@$FAKE_PS_EPOCH" '+%a %b %e %H:%M:%S %Y'
`;

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const saved = { PATH: process.env.PATH, TZ: process.env.TZ, FAKE_PS_EPOCH: process.env.FAKE_PS_EPOCH };
let stubDir: string;

// The start text that ps prints for the stub's start time in the zone given, read the way the older launchers read it.
function psTextIn(zone: string): string {
  const out = spawnSync('ps', ['-o', 'lstart=', '-p', String(PID)], {
    encoding: 'utf8',
    env: { ...process.env, TZ: zone, LC_ALL: 'C' },
  });
  return out.stdout.trim();
}

function asMacOs(zone: string) {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  process.env.TZ = zone;
}

beforeAll(() => {
  stubDir = mkdtempSync(join(tmpdir(), 'state-lock-ps-'));
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(join(stubDir, 'ps'), PS_STUB);
  chmodSync(join(stubDir, 'ps'), 0o755);
  process.env.PATH = `${stubDir}:${process.env.PATH ?? ''}`;
  process.env.FAKE_PS_EPOCH = String(START_EPOCH);
});

afterEach(() => {
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  process.env.TZ = saved.TZ;
  process.env.FAKE_PS_EPOCH = String(START_EPOCH);
});

afterAll(() => {
  process.env.PATH = saved.PATH;
  process.env.FAKE_PS_EPOCH = saved.FAKE_PS_EPOCH;
  rmSync(stubDir, { recursive: true, force: true });
});

describe('the start identity on macOS', () => {
  it('reads the same start text in every zone', () => {
    asMacOs('Europe/Berlin');
    const berlin = recordedStartIdentity(PID);
    process.env.TZ = 'Asia/Tokyo';
    const tokyo = recordedStartIdentity(PID);
    const utc = spawnSync('date', ['-d', `@${START_EPOCH}`, '+%a %b %e %H:%M:%S %Y'], {
      encoding: 'utf8',
      env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
    }).stdout.trim();
    expect(berlin).toBe(utc);
    expect(tokyo).toBe(utc);
  });

  it('a record written in UTC is the same start for a process in another zone', () => {
    asMacOs('UTC');
    const record = recordedStartIdentity(PID);
    process.env.TZ = 'Europe/Berlin';
    expect(compareStartIdentity(PID, record as string)).toBe('same');
  });

  it('a record written before, in the zone of its writer, is the same start for a process in that zone', () => {
    asMacOs('Europe/Berlin');
    const legacy = psTextIn('Europe/Berlin');
    expect(compareStartIdentity(PID, legacy)).toBe('same');
  });

  it('reads the two 02:30 starts of a repeated DST hour as the two instants they are', () => {
    asMacOs('Europe/Berlin');
    process.env.FAKE_PS_EPOCH = String(REPEATED_HOUR_FIRST_MS / 1000);
    const first = processStartIdentity(PID);
    process.env.FAKE_PS_EPOCH = String(REPEATED_HOUR_SECOND_MS / 1000);
    const second = processStartIdentity(PID);

    expect(first).toBe(String(REPEATED_HOUR_FIRST_MS));
    expect(second).toBe(String(REPEATED_HOUR_SECOND_MS));
  });

  it('reads the same start identity for a repeated DST hour in every zone', () => {
    process.env.FAKE_PS_EPOCH = String(REPEATED_HOUR_SECOND_MS / 1000);
    asMacOs('Europe/Berlin');
    const berlin = processStartIdentity(PID);
    process.env.TZ = 'America/New_York';
    const newYork = processStartIdentity(PID);

    expect(berlin).toBe(String(REPEATED_HOUR_SECOND_MS));
    expect(newYork).toBe(berlin);
  });

  it('a record of another start is another process', () => {
    asMacOs('Europe/Berlin');
    expect(compareStartIdentity(PID, OTHER_START)).toBe('other');
  });
});
