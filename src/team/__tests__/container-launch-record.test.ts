import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { assertHostRecordedLaunch, recordContainerLaunch } from '../container-launch-record.js';
import type { WorkerLaunchDescriptor } from '../types.js';

vi.mock('../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/atomic-write.js')>();
  return { ...actual, atomicWriteFileSync: vi.fn(actual.atomicWriteFileSync) };
});

const TEAM = 'team-a';
const WORKER = 'worker-1';

function launch(name: string): WorkerLaunchDescriptor {
  return { schema_version: 1, provider: 'claude', model: null, binary: '/usr/bin/docker', args: ['run', '--name', name] };
}

let root: string;
let cwd: string;
let previousOmcHome: string | undefined;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-launch-record-')));
  cwd = join(root, 'leader');
  mkdirSync(cwd);
  previousOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(root, 'omc-home');
  vi.mocked(atomicWriteFileSync).mockClear();
});

afterEach(() => {
  if (previousOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = previousOmcHome;
  rmSync(root, { recursive: true, force: true });
});

/** Whether the host registry accepts the launch for the worker, the check a start runs. */
function accepts(descriptor: WorkerLaunchDescriptor): boolean {
  try {
    assertHostRecordedLaunch(descriptor, TEAM, WORKER, cwd, {});
    return true;
  } catch {
    return false;
  }
}

describe('recordContainerLaunch', () => {
  it('writes the record through atomicWriteFileSync, in one write that holds the new launch and the one it replaces', () => {
    const first = launch('a');
    const second = launch('b');

    recordContainerLaunch(cwd, TEAM, WORKER, second, first);

    expect(atomicWriteFileSync).toHaveBeenCalledTimes(1);
    const [path, content] = vi.mocked(atomicWriteFileSync).mock.calls[0]!;
    expect(String(content).split('\n')).toHaveLength(2);
    expect(readFileSync(path, 'utf8')).toBe(content);
    expect([accepts(first), accepts(second)]).toEqual([true, true]);
  });

  it('a failed atomic write leaves the previous record in place, which still accepts its launch', () => {
    const first = launch('a');
    const second = launch('b');
    recordContainerLaunch(cwd, TEAM, WORKER, first);
    vi.mocked(atomicWriteFileSync).mockImplementationOnce(() => {
      throw new Error('disk full');
    });

    expect(() => recordContainerLaunch(cwd, TEAM, WORKER, second, first)).toThrow('disk full');
    expect([accepts(first), accepts(second)]).toEqual([true, false]);
  });
});
