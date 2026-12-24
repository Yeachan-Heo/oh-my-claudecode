// The off-record check of scripts/lib/off-record-gate.mjs with a fake statSync and lstatSync. Windows answers a path under a file with
// ENOENT, Linux with ENOTDIR, so the ancestor walk for ENOENT only runs on Windows; the fake makes it run everywhere.
import { lstatSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { offRecordEverSync, offRecordMarkedSync } from '../../scripts/lib/off-record-gate.mjs';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, lstatSync: vi.fn(actual.lstatSync), statSync: vi.fn(actual.statSync) };
});

// The marker itself is read with lstatSync, its ancestors with statSync: both answer the same.
function fakeStat(implementation) {
  lstatSync.mockImplementation(implementation);
  statSync.mockImplementation(implementation);
}

const LOG = join('state', 'jev');
const MARKER = join(LOG, 'off-record', 's1');
const env = { OMC_JEV_LOG_DIR: LOG };

const enoent = (path) => Object.assign(new Error(`ENOENT: no such file or directory, stat '${path}'`), { code: 'ENOENT' });
const file = () => ({ isDirectory: () => false });
const directory = () => ({ isDirectory: () => true });

// Stats the paths listed in `entries`; every other path is missing (ENOENT).
function fakeFs(entries) {
  const known = new Map(entries);
  fakeStat((path) => {
    const stat = known.get(path);
    if (stat) return stat;
    throw enoent(path);
  });
}

describe('off-record: a missing trace or marker under a file (Windows ENOENT)', () => {
  it('counts as present when the parent of the trace is a file', () => {
    fakeFs([[join(LOG, 'off-record-seen'), file()]]);
    expect(offRecordEverSync('s1', env)).toBe(true);
  });

  it('counts as present when a higher ancestor is a file', () => {
    fakeFs([[LOG, file()]]);
    expect(offRecordEverSync('s1', env)).toBe(true);
  });

  it('counts as absent when the first existing ancestor is a directory', () => {
    fakeFs([[LOG, directory()]]);
    expect(offRecordEverSync('s1', env)).toBe(false);
  });

  it('counts as absent when no ancestor exists', () => {
    fakeFs([]);
    expect(offRecordEverSync('s1', env)).toBe(false);
  });

  it('counts a session with only a marker as off-record (switched off before the trace existed)', () => {
    fakeFs([
      [LOG, directory()],
      [join(LOG, 'off-record'), directory()],
      [MARKER, file()],
    ]);
    expect(offRecordEverSync('s1', env)).toBe(true);
  });

  it('counts a marker that cannot be read as present', () => {
    fakeStat((path) => {
      if (path === MARKER) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      throw enoent(path);
    });
    expect(offRecordEverSync('s1', env)).toBe(true);
  });
});

describe('off-record: the egress check of a marker that cannot be read', () => {
  const on = { ...env, OMC_OFF_RECORD: '1' };

  it('counts a marker that cannot be read (EACCES) as present', () => {
    fakeStat((path) => {
      if (path === MARKER) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      throw enoent(path);
    });
    expect(offRecordMarkedSync('s1', on)).toBe(true);
  });

  it('counts a marker under a file (state directory that is a file) as present', () => {
    fakeFs([[LOG, file()]]);
    expect(offRecordMarkedSync('s1', on)).toBe(true);
  });

  it('control: a missing marker is not present', () => {
    fakeFs([[LOG, directory()]]);
    expect(offRecordMarkedSync('s1', on)).toBe(false);
  });
});
