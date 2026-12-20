import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LEASE_TTL_MS, type LeaseOwner, refreshLease } from '../channel-lease.js';
import { planChannelSources, sourceInstructions } from '../channel-runtime.js';
import { registerChannelSource } from '../channel-sources.js';

registerChannelSource('fake-singleton', () => {}, { singleton: true });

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
});
