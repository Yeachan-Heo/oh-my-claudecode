/**
 * Tests of the shared store of the remote worker host: worker ids and the paths they name, the stored spec and its grant,
 * delivered files, the contact time, the permission ceiling, the per-worker lock and the staging area. Each test runs in a
 * temporary config root.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RemoteError } from '../../../scripts/lib/remote-runs.mjs';
import {
  readDelivered,
  readGrantSpec,
  recordDelivered,
  remoteWorkerDir,
  requireGrantSpec,
  requireWorkerCeiling,
  stagingPath,
  touchContact,
  withWorkerLock,
  workerBranch,
  workerRef,
  workerStateRoot,
} from '../remote-host-store.js';
import { remoteWorkerId } from '../remote-protocol.js';

const fsControl = vi.hoisted(() => ({ vanishing: new Set<string>() }));

// Makes the listed paths disappear for statSync, as a file removed by another operation after readdir does.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    statSync: ((...args: Parameters<typeof actual.statSync>) => {
      if (fsControl.vanishing.has(String(args[0]))) {
        const options: unknown = args[1];
        if (typeof options === 'object' && options !== null && 'throwIfNoEntry' in options && options.throwIfNoEntry === false) return undefined;
        throw Object.assign(new Error('ENOENT: removed by another operation'), { code: 'ENOENT' });
      }
      return actual.statSync(...args);
    }) as typeof actual.statSync,
  };
});

const TEAM = 'team-a';
const WORKER = 'w1';
const ID = remoteWorkerId(TEAM, WORKER, 'instance-1');
const ENV_KEYS = ['OMC_HOME', 'HOME', 'USERPROFILE'] as const;
const savedEnv = new Map<string, string | undefined>();

let root: string;

function errorOf(operation: () => unknown): RemoteError {
  try {
    operation();
  } catch (error) {
    if (error instanceof RemoteError) return error;
    throw error;
  }
  throw new Error('the operation did not fail');
}

function homeOf(id: string = ID): string {
  return join(root, 'remote-workers', id);
}

function storedSpec(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    grant: 'alpha',
    repo: join(root, 'repo'),
    team: TEAM,
    worker: WORKER,
    agent: 'claude',
    model: null,
    effort: null,
    role: null,
    base_commit: 'c'.repeat(40),
    digest: 'd'.repeat(64),
    ...overrides,
  };
}

function writeSpec(spec: Record<string, unknown>): void {
  mkdirSync(homeOf(), { recursive: true });
  writeFileSync(join(homeOf(), 'spec.json'), JSON.stringify(spec));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-store-')));
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  process.env.OMC_HOME = root;
  const home = join(root, 'home');
  mkdirSync(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  rmSync(root, { recursive: true, force: true });
});

describe('worker ids and the paths they name', () => {
  it('maps a valid id to its directory', () => {
    expect(remoteWorkerDir(ID)).toBe(homeOf());
  });

  it('names the branch and the ref of a worker by its id', () => {
    expect(workerBranch(ID)).toBe(`omc-remote/${ID}`);
    expect(workerRef(ID)).toBe(`refs/omc/remote/${ID}`);
  });

  it('names the team state root inside the worker directory', () => {
    expect(workerStateRoot(ID, TEAM)).toBe(join(homeOf(), '.omc', 'state', 'team', TEAM));
  });

  it.each([
    ['an upper-case team', ID.replace(TEAM, 'Team-a')],
    ['an upper-case hex digit', `${TEAM}-${WORKER}-0123456789abcdeF`],
    ['a short hex part', `${TEAM}-${WORKER}-0123456789abcde`],
    ['an id of more than 128 characters', `${'a'.repeat(110)}-w-${'0'.repeat(16)}`],
    ['a path', '../x'],
  ])('refuses %s with bad_request', (_name, id) => {
    expect(errorOf(() => remoteWorkerDir(id)).code).toBe('bad_request');
    expect(errorOf(() => workerBranch(id)).code).toBe('bad_request');
  });

  it('refuses a team name that is not a team name', () => {
    expect(errorOf(() => workerStateRoot(ID, 'Team-A')).code).toBe('bad_request');
  });
});

describe('the stored spec', () => {
  it('is null when there is no spec', () => {
    expect(readGrantSpec(ID, 'alpha')).toBeNull();
  });

  it('is returned to the grant it belongs to', () => {
    writeSpec(storedSpec());
    const spec = readGrantSpec(ID, 'alpha');
    expect(spec?.team).toBe(TEAM);
    expect(spec?.digest).toBe('d'.repeat(64));
  });

  it('is null for a worker of another grant, which then fails as no worker', () => {
    writeSpec(storedSpec());
    expect(readGrantSpec(ID, 'beta')).toBeNull();
    expect(errorOf(() => requireGrantSpec(ID, 'beta')).code).toBe('worker_not_found');
  });

  it('is refused when spec.json has no digest', () => {
    writeSpec(storedSpec({ digest: undefined }));
    expect(errorOf(() => readGrantSpec(ID, 'alpha')).code).toBe('worker_state_invalid');
  });
});

describe('delivered files', () => {
  it('is empty before anything was delivered', () => {
    expect(readDelivered(ID)).toEqual({});
  });

  it('keeps the entries of every record, and the reason a file was rejected', () => {
    mkdirSync(homeOf(), { recursive: true });
    recordDelivered(ID, { 'workers/w1/files/out/a.txt': { sha256: 'a'.repeat(64) } });
    recordDelivered(ID, { 'workers/w1/files/out/b.txt': { sha256: null, rejected: 'path_outside_repo' } });
    expect(readDelivered(ID)).toEqual({
      'workers/w1/files/out/a.txt': { sha256: 'a'.repeat(64) },
      'workers/w1/files/out/b.txt': { sha256: null, rejected: 'path_outside_repo' },
    });
  });

  it('keeps the flag of a refusal the host made', () => {
    mkdirSync(homeOf(), { recursive: true });
    const entry = { sha256: 'b'.repeat(64), rejected: 'larger than 65536 bytes', host_refused: true as const };
    recordDelivered(ID, { 'workers/w1/status.json': entry });
    expect(readDelivered(ID)).toEqual({ 'workers/w1/status.json': entry });
  });

  it('is refused when an entry has no sha256', () => {
    mkdirSync(homeOf(), { recursive: true });
    writeFileSync(join(homeOf(), 'delivered.json'), JSON.stringify({ 'workers/w1/files/out/a.pdf': {} }));
    expect(errorOf(() => readDelivered(ID)).code).toBe('delivered_invalid');
  });

  it.each([['a string', 'yes'], ['false', false]])('is refused when host_refused is %s', (_label, value) => {
    mkdirSync(homeOf(), { recursive: true });
    writeFileSync(join(homeOf(), 'delivered.json'), JSON.stringify({
      'workers/w1/status.json': { sha256: 'c'.repeat(64), rejected: 'larger than 65536 bytes', host_refused: value },
    }));
    expect(errorOf(() => readDelivered(ID)).code).toBe('delivered_invalid');
  });
});

describe('touchContact', () => {
  it('creates the contact file and moves its mtime forward on every call', () => {
    mkdirSync(homeOf(), { recursive: true });
    const contact = join(homeOf(), 'contact');
    touchContact(ID);
    expect(existsSync(contact)).toBe(true);
    utimesSync(contact, 1, 1);
    touchContact(ID);
    expect(statSync(contact).mtimeMs).toBeGreaterThan(1_000);
  });
});

describe('requireWorkerCeiling', () => {
  it('refuses the default ceiling, which is what a missing file means', () => {
    expect(errorOf(() => requireWorkerCeiling()).code).toBe('worker_needs_bypass_ceiling');
  });

  it('accepts bypassPermissions', () => {
    writeFileSync(join(root, 'remote-ceiling.json'), JSON.stringify({ permission_mode: 'bypassPermissions' }));
    expect(() => requireWorkerCeiling()).not.toThrow();
  });
});

describe('withWorkerLock', () => {
  it('runs two operations on one worker one after the other', async () => {
    const events: string[] = [];
    const operation = (name: string) => withWorkerLock(ID, async () => {
      events.push(`start ${name}`);
      await sleep(50);
      events.push(`end ${name}`);
    });
    await Promise.all([operation('a'), operation('b')]);
    expect(events).toHaveLength(4);
    expect(events[1]).toBe(events[0].replace('start', 'end'));
    expect(events[3]).toBe(events[2].replace('start', 'end'));
  });

  it('passes the error of the operation on unchanged, and releases the lock', async () => {
    const failure = new Error('the operation failed');
    await expect(withWorkerLock(ID, () => {
      throw failure;
    })).rejects.toBe(failure);
    await expect(withWorkerLock(ID, () => 'done')).resolves.toBe('done');
  });
});

describe('stagingPath', () => {
  it('returns a new path inside remote-workers/.incoming each time', () => {
    const first = stagingPath();
    const second = stagingPath();
    expect(first).not.toBe(second);
    expect(first.startsWith(join(root, 'remote-workers', '.incoming'))).toBe(true);
  });

  it('removes staged files older than an hour and keeps the fresh ones', () => {
    const incoming = join(root, 'remote-workers', '.incoming');
    mkdirSync(incoming, { recursive: true });
    const old = join(incoming, 'old.bin');
    const fresh = join(incoming, 'fresh.bin');
    writeFileSync(old, 'old');
    writeFileSync(fresh, 'fresh');
    const twoHoursAgo = (Date.now() - 2 * 3_600_000) / 1000;
    utimesSync(old, twoHoursAgo, twoHoursAgo);
    stagingPath();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('skips a staged file that another operation removes while it is checked', () => {
    const incoming = join(root, 'remote-workers', '.incoming');
    mkdirSync(incoming, { recursive: true });
    const gone = join(incoming, 'gone.bin');
    writeFileSync(gone, 'gone');
    const twoHoursAgo = (Date.now() - 2 * 3_600_000) / 1000;
    utimesSync(gone, twoHoursAgo, twoHoursAgo);
    fsControl.vanishing.add(gone);
    try {
      expect(() => stagingPath()).not.toThrow();
    } finally {
      fsControl.vanishing.clear();
    }
  });
});
