// The start identity that launchers compare on macOS and other Unix systems. ps is replaced by a stub that prints the start time in the
// zone and locale of its caller, the way ps does, so that each test can run its process in another zone.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { compareStartIdentity, recordedStartIdentity } from '../../scripts/lib/state-lock.mjs';

const START_EPOCH = 1798000000;
const PID = 4000001;
const OTHER_START = 'Mon Jan  1 00:00:00 2001';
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

  it('a record of another start is another process', () => {
    asMacOs('Europe/Berlin');
    expect(compareStartIdentity(PID, OTHER_START)).toBe('other');
  });
});
