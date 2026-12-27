import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireLease, LEASE_REFRESH_MS, LEASE_TTL_MS, type LeaseOwner, refreshLease } from '../channel-lease.js';
import { planChannelSources, sourceInstructions, startChannelSources } from '../channel-runtime.js';
import { createChannelServer } from '../channel-server.js';
import { registerChannelSource } from '../channel-sources.js';

const fsHooks = vi.hoisted(() => ({
  beforeMutation: undefined as ((op: 'renameSync' | 'rmSync') => void) | undefined,
}));

// Runs `fsHooks.beforeMutation` before each rename and remove, so a test can act between the steps of channel-lease.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const beforeMutation = (op: 'renameSync' | 'rmSync'): void => {
    const hook = fsHooks.beforeMutation;
    if (!hook) return;
    fsHooks.beforeMutation = undefined; // calls made by the hook itself are not hooked
    try {
      hook(op);
    } finally {
      fsHooks.beforeMutation = hook;
    }
  };
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      beforeMutation('renameSync');
      return actual.renameSync(...args);
    },
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      beforeMutation('rmSync');
      return actual.rmSync(...args);
    },
  };
});

registerChannelSource('fake-singleton', () => {}, { singleton: true });
// The names of the sources whose signal was aborted.
const ended: string[] = [];
registerChannelSource(
  'fake-held',
  (ctx) =>
    new Promise<void>((resolve) => {
      ctx.signal.addEventListener(
        'abort',
        () => {
          ended.push('fake-held');
          resolve();
        },
        { once: true },
      );
    }),
  { singleton: true },
);

/** A fake session: its own pid, a shared clock in ms, and a set of pids that are alive. */
function session(pid: number, clock: { now: number }, alive: Set<number>): LeaseOwner {
  return { pid, now: () => clock.now, isAlive: (p) => alive.has(p) };
}

describe('channel singleton lease', () => {
  let dir: string;
  let clock: { now: number };
  let alive: Set<number>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-channel-lease-'));
    clock = { now: 0 };
    alive = new Set([1001, 1002]);
    ended.length = 0;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('starts a singleton source in one session only and names it in the instructions of the other', () => {
    const first = planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1001, clock, alive) });
    const second = planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1002, clock, alive) });

    expect(first.started.map((s) => s.name)).toEqual(['fake-singleton']);
    expect(second.started).toEqual([]);
    expect(second.heldElsewhere).toEqual(['fake-singleton']);
    expect(sourceInstructions(second).join(' ')).toContain('"fake-singleton" runs in another session');
  });

  it('lets a second session take the source as soon as the holder pid is gone', () => {
    planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1001, clock, alive) });
    alive.delete(1001);

    const second = planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1002, clock, alive) });
    expect(second.started.map((s) => s.name)).toEqual(['fake-singleton']);
  });

  it('expires a lease that is not refreshed for 30 s, while the holder pid is alive', () => {
    planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1001, clock, alive) });

    clock.now = LEASE_TTL_MS - 1;
    expect(planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1002, clock, alive) }).started).toEqual(
      [],
    );

    clock.now = LEASE_TTL_MS;
    expect(
      planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1002, clock, alive) }).started.map(
        (s) => s.name,
      ),
    ).toEqual(['fake-singleton']);
  });

  it('keeps the lease while the holder refreshes it, and refuses a refresh after a takeover', () => {
    const holder = session(1001, clock, alive);
    const plan = planChannelSources(['fake-singleton'], { omcRoot: dir, owner: holder });
    const leasePath = join(dir, 'state', 'channel', 'fake-singleton.lease');

    clock.now = LEASE_TTL_MS - 1;
    expect(refreshLease(leasePath, holder)).toBe(true);
    clock.now = 2 * LEASE_TTL_MS - 2;
    expect(planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1002, clock, alive) }).started).toEqual(
      [],
    );
    expect(plan.started).toHaveLength(1);

    alive.delete(1001);
    const takeover = planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1002, clock, alive) });
    expect(takeover.started).toHaveLength(1);
    expect(refreshLease(leasePath, holder)).toBe(false);
  });

  it.each([
    ['younger than the replace-in-place threshold', 0],
    ['older than the replace-in-place threshold', LEASE_TTL_MS - 500],
  ])('does not overwrite a takeover that lands between the read and the refresh, for a lease %s', (_, at) => {
    planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1001, clock, alive) });
    const leasePath = join(dir, 'state', 'channel', 'fake-singleton.lease');
    clock.now = at;
    const holder: LeaseOwner = {
      pid: 1001,
      isAlive: () => true,
      // refreshLease reads the lease, then asks for the time: session 1002 takes the lease in that window.
      now: () => {
        writeFileSync(leasePath, JSON.stringify({ pid: 1002, refreshedAt: clock.now }));
        return clock.now;
      },
    };

    expect(refreshLease(leasePath, holder)).toBe(false);
    expect(JSON.parse(readFileSync(leasePath, 'utf8')).pid).toBe(1002);
  });

  it('keeps the lease in place while another session tries to take it during a refresh', () => {
    planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1001, clock, alive) });
    const leasePath = join(dir, 'state', 'channel', 'fake-singleton.lease');
    const holder = session(1001, clock, alive);
    const rival = session(1002, clock, alive);
    const rivalResults: boolean[] = [];
    // Session 1002 asks for the lease at every step of the refresh: it must never get it.
    fsHooks.beforeMutation = () => {
      rivalResults.push(acquireLease(leasePath, rival));
    };

    clock.now = LEASE_REFRESH_MS;
    try {
      expect(refreshLease(leasePath, holder)).toBe(true);
    } finally {
      fsHooks.beforeMutation = undefined;
    }

    expect(rivalResults.length).toBeGreaterThan(0);
    expect(rivalResults).not.toContain(true);
    expect(JSON.parse(readFileSync(leasePath, 'utf8'))).toEqual({ pid: 1001, refreshedAt: LEASE_REFRESH_MS });
  });

  it('throws on a failed rename of an older lease, and treats ENOENT as a lease that is already gone', () => {
    planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1001, clock, alive) });
    const leasePath = join(dir, 'state', 'channel', 'fake-singleton.lease');
    const holder = session(1001, clock, alive);
    // An older lease is taken aside by rename, so the rename is where the refresh can fail.
    clock.now = LEASE_TTL_MS - 500;
    try {
      fsHooks.beforeMutation = (op) => {
        if (op === 'renameSync') throw Object.assign(new Error('rename refused'), { code: 'EPERM' });
      };
      expect(() => refreshLease(leasePath, holder)).toThrow('rename refused');

      fsHooks.beforeMutation = (op) => {
        if (op === 'renameSync') throw Object.assign(new Error('no lease'), { code: 'ENOENT' });
      };
      expect(refreshLease(leasePath, holder)).toBe(false);
    } finally {
      fsHooks.beforeMutation = undefined;
    }
    expect(JSON.parse(readFileSync(leasePath, 'utf8')).pid).toBe(1001);
  });

  it('starts a singleton source once when its name is listed twice', () => {
    const plan = planChannelSources(['fake-singleton', 'fake-singleton'], {
      omcRoot: dir,
      owner: session(1001, clock, alive),
    });

    expect(plan.started.map((s) => s.name)).toEqual(['fake-singleton']);
    expect(plan.heldElsewhere).toEqual([]);
    expect(plan.leases.map((lease) => lease.name)).toEqual(['fake-singleton']);
  });

  it('does not remove a fresh lease that replaces the stale one during a takeover', () => {
    planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1001, clock, alive) });
    const leasePath = join(dir, 'state', 'channel', 'fake-singleton.lease');
    const racing: LeaseOwner = {
      pid: 1002,
      now: () => clock.now,
      isAlive: (pid) => {
        if (pid !== 1001) return pid === 1003 || alive.has(pid);
        // Session 1003 writes its lease after session 1002 has read the stale one and before 1002 removes it.
        writeFileSync(leasePath, JSON.stringify({ pid: 1003, refreshedAt: clock.now }));
        return false;
      },
    };

    const plan = planChannelSources(['fake-singleton'], { omcRoot: dir, owner: racing });
    expect(plan.started).toEqual([]);
    expect(plan.heldElsewhere).toEqual(['fake-singleton']);
    expect(JSON.parse(readFileSync(leasePath, 'utf8')).pid).toBe(1003);
  });

  it('keeps a stale lease in place and reports the source held when its rename is refused', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1001, clock, alive) });
      const leasePath = join(dir, 'state', 'channel', 'fake-singleton.lease');
      alive.delete(1001);
      fsHooks.beforeMutation = (op) => {
        if (op === 'renameSync') throw Object.assign(new Error('rename refused'), { code: 'EPERM' });
      };

      const plan = planChannelSources(['fake-singleton'], { omcRoot: dir, owner: session(1002, clock, alive) });

      expect(plan.started).toEqual([]);
      expect(plan.heldElsewhere).toEqual(['fake-singleton']);
      expect(JSON.parse(readFileSync(leasePath, 'utf8')).pid).toBe(1001);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('cannot take aside the stale lease'));
    } finally {
      fsHooks.beforeMutation = undefined;
      errors.mockRestore();
    }
  });

  it('refreshes the lease from a timer, and stops the source once another session takes the lease', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const plan = planChannelSources(['fake-held'], { omcRoot: dir, owner: session(1001, clock, alive) });
      const runtime = startChannelSources(createChannelServer(), plan, { allowedSenders: new Set() });
      const leasePath = join(dir, 'state', 'channel', 'fake-held.lease');

      // Three refresh periods reach the TTL (30 s). The lease was written at 0, so it is still held by pid 1001 only if the timer refreshed it.
      for (let tick = 1; tick <= 3; tick += 1) {
        clock.now = tick * LEASE_REFRESH_MS;
        await vi.advanceTimersByTimeAsync(LEASE_REFRESH_MS);
      }
      expect(clock.now).toBe(LEASE_TTL_MS);
      expect(planChannelSources(['fake-held'], { omcRoot: dir, owner: session(1002, clock, alive) }).heldElsewhere).toEqual([
        'fake-held',
      ]);

      // Another session takes the lease over. The next refresh finds another pid, and the source is stopped.
      clock.now = 4 * LEASE_REFRESH_MS;
      writeFileSync(leasePath, JSON.stringify({ pid: 1002, refreshedAt: clock.now }));
      await vi.advanceTimersByTimeAsync(LEASE_REFRESH_MS);
      expect(ended).toEqual(['fake-held']);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('lost the lease of source fake-held'));
      await runtime.close();
    } finally {
      vi.useRealTimers();
      errors.mockRestore();
    }
  });

  it('keeps the lease when a rename of a young lease is refused, and refreshes it on the next tick', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const plan = planChannelSources(['fake-held'], { omcRoot: dir, owner: session(1001, clock, alive) });
      const runtime = startChannelSources(createChannelServer(), plan, { allowedSenders: new Set() });
      const leasePath = join(dir, 'state', 'channel', 'fake-held.lease');
      fsHooks.beforeMutation = (op) => {
        if (op === 'renameSync') throw Object.assign(new Error('rename refused'), { code: 'EPERM' });
      };

      // The lease written at 0 is young at 10 s, so the refresh replaces it by a rename, and the rename is refused.
      clock.now = LEASE_REFRESH_MS;
      await vi.advanceTimersByTimeAsync(LEASE_REFRESH_MS);
      expect(ended).toEqual([]);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('retrying'));
      expect(JSON.parse(readFileSync(leasePath, 'utf8'))).toEqual({ pid: 1001, refreshedAt: 0 });

      // The next tick, with renames allowed again, refreshes the lease without the source being stopped.
      fsHooks.beforeMutation = undefined;
      clock.now = 2 * LEASE_REFRESH_MS;
      await vi.advanceTimersByTimeAsync(LEASE_REFRESH_MS);
      expect(ended).toEqual([]);
      expect(JSON.parse(readFileSync(leasePath, 'utf8'))).toEqual({ pid: 1001, refreshedAt: 2 * LEASE_REFRESH_MS });
      await runtime.close();
    } finally {
      fsHooks.beforeMutation = undefined;
      vi.useRealTimers();
      errors.mockRestore();
    }
  });
});
