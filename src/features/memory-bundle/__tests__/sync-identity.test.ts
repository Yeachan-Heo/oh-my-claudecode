import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { syncMemoryGit } from '../git-transport.js';
import type { MachineIdReading } from '../../../utils/cache-occupancy.js';
import { deviceIdOf } from '../sync.js';
import { tempDir, writeText } from './test-helpers.js';

/**
 * The host name and the machine id this process reports; the tests change them to play a rename, another machine, an absent machine id (`''`) or
 * a failed read (`null`).
 */
const host = vi.hoisted(() => ({ name: 'laptop', machine: 'machine-1' as string | null }));

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  hostname: () => host.name,
}));

vi.mock('../../../utils/cache-occupancy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/cache-occupancy.js')>()),
  machineIdReading: (): MachineIdReading => (host.machine === null ? { state: 'unreadable' } : host.machine === '' ? { state: 'absent' } : { state: 'id', id: host.machine }),
}));

/** An invented device id, in the form the sync gives a device. */
const OLD = '0a1b2c3d-0000-4000-8000-000000000042';
const SSH_MESSAGE = 'nas:pamiec.git is not a GitHub repository confirmed private: pass allowNonPrivate to sync with it';
const BINDING = /^machine:[0-9a-f]{16}$/;
const HOST_BINDING = /^host:[0-9a-f]{16}$/;

let dirs: string[];

beforeEach(() => {
  dirs = [];
  host.name = 'laptop';
  host.machine = 'machine-1';
});

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function project(): string {
  const dir = tempDir('omc-sync-identity-');
  dirs.push(dir);
  return dir;
}

function recordOf(projectRoot: string): string {
  return join(getOmcRoot(projectRoot), 'state', 'device-id');
}

/** The second line of the device record: the binding, after the id. */
function bindingOf(projectRoot: string): string {
  return readFileSync(recordOf(projectRoot), 'utf8').split('\n')[1];
}

describe('device id of the memory sync', () => {
  it('macOS: a renamed Mac keeps its device id, and the record is not rewritten', () => {
    const p = project();
    host.machine = 'IOPlatformUUID-A';
    const id = deviceIdOf(p).id;
    const record = readFileSync(recordOf(p), 'utf8');

    host.name = 'renamed-mac';

    expect(deviceIdOf(p)).toEqual({ id });
    expect(readFileSync(recordOf(p), 'utf8')).toBe(record);
  });

  it('a failed machine id read keeps the device id, also after a rename, and does not rewrite the record', () => {
    const p = project();
    const id = deviceIdOf(p).id;
    const record = readFileSync(recordOf(p), 'utf8');

    host.machine = null;
    expect(deviceIdOf(p)).toEqual({ id });

    host.name = 'renamed-laptop';
    expect(deviceIdOf(p)).toEqual({ id });
    expect(readFileSync(recordOf(p), 'utf8')).toBe(record);
  });

  it('a failed read on the first run does not make a second device once the id is readable', () => {
    const p = project();
    host.machine = null;
    const id = deviceIdOf(p).id;
    expect(bindingOf(p)).toMatch(HOST_BINDING);

    host.machine = 'machine-1';

    expect(deviceIdOf(p)).toEqual({ id });
    expect(bindingOf(p)).toMatch(BINDING);
  });

  it('gives another machine with the same host name a new device id, with a warning that holds no raw machine id', () => {
    const p = project();
    const id = deviceIdOf(p).id;

    host.machine = 'machine-2';
    const other = deviceIdOf(p);

    expect(other.id).not.toBe(id);
    expect(other.warning).toContain('made on another machine');
    expect(other.warning).not.toContain('machine-1');
    expect(deviceIdOf(p)).toEqual({ id: other.id });
  });

  it('writes the record with a digest of the machine id, never the raw id', () => {
    const p = project();

    const { id } = deviceIdOf(p);

    const [idLine, binding] = readFileSync(recordOf(p), 'utf8').split('\n');
    expect(idLine).toBe(id);
    expect(binding).toMatch(BINDING);
    expect(readFileSync(recordOf(p), 'utf8')).not.toContain('machine-1');
  });

  it('keeps the id of a record made under the host name, and writes the record with the machine binding', () => {
    const p = project();
    writeText(recordOf(p), `${OLD}\nlaptop\n`);

    expect(deviceIdOf(p)).toEqual({ id: OLD });
    expect(readFileSync(recordOf(p), 'utf8')).toMatch(new RegExp(`^${OLD}\\nmachine:[0-9a-f]{16}\\n$`));

    host.name = 'renamed-laptop';
    expect(deviceIdOf(p)).toEqual({ id: OLD });
  });

  it('gives a new id to a record made under another host name, with a warning', () => {
    const p = project();
    writeText(recordOf(p), `${OLD}\nold-name\n`);

    const identity = deviceIdOf(p);

    expect(identity.id).not.toBe(OLD);
    expect(identity.warning).toContain('old-name');
    expect(readFileSync(recordOf(p), 'utf8')).toMatch(new RegExp(`^${identity.id}\\nmachine:[0-9a-f]{16}\\n$`));
  });

  it('without a machine id the first record is bound to the host name, and a later readable machine id keeps the id', () => {
    const p = project();
    host.machine = '';
    const id = deviceIdOf(p).id;

    host.machine = 'machine-1';
    const identity = deviceIdOf(p);

    expect(identity).toEqual({ id });
    expect(bindingOf(p)).toMatch(BINDING);
  });

  it('without a machine id a record of another host name is replaced by a new device id', () => {
    const p = project();
    host.machine = '';
    writeText(recordOf(p), `${OLD}\nold-name\n`);

    const identity = deviceIdOf(p);

    expect(identity.id).not.toBe(OLD);
    expect(identity.warning).toContain('old-name');
    expect(bindingOf(p)).toMatch(HOST_BINDING);
  });

  it('without a machine id a record bound to another host name is replaced by a new device id', () => {
    const p = project();
    host.machine = '';
    const otherHost = `host:${createHash('sha256').update('old-name').digest('hex').slice(0, 16)}`;
    writeText(recordOf(p), `${OLD}\n${otherHost}\n`);

    expect(deviceIdOf(p).id).not.toBe(OLD);
  });

  it('without a machine id the record of this host name keeps the device id', () => {
    const p = project();
    host.machine = '';
    const id = deviceIdOf(p).id;

    expect(deviceIdOf(p)).toEqual({ id });
    expect(bindingOf(p)).toMatch(HOST_BINDING);
  });

  it('without a machine id a record bound to a machine id is not kept', () => {
    const p = project();
    const id = deviceIdOf(p).id;

    host.machine = '';
    const identity = deviceIdOf(p);

    expect(identity.id).not.toBe(id);
    expect(identity.warning).toContain('made on another machine');
  });
});

describe('address of the memory sync', () => {
  it('takes an SSH alias with a path (host:path) as an address, not as a path in the project', async () => {
    const p = project();

    const report = await syncMemoryGit({ projectRoot: p, remote: 'nas:pamiec.git' });

    expect(report.code).toBe(3);
    expect(report.messages).toEqual([SSH_MESSAGE]);
  });

  it('keeps a Windows drive path (C:\\repo) as a path in the project', async () => {
    const p = project();
    const drivePath = 'C:\\pamiec.git';

    const report = await syncMemoryGit({ projectRoot: p, remote: drivePath });

    expect(report.code).toBe(3);
    expect(report.messages).toEqual([`${resolve(p, drivePath)} is not a GitHub repository confirmed private: pass allowNonPrivate to sync with it`]);
  });
});
