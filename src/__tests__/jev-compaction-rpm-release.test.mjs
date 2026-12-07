/* global setTimeout, clearTimeout */
/**
 * Tests for the give-back of an admission in hooks/jev-compaction.mjs: a request that does not go out
 * returns the process cap and, under OMC_JEV_MAX_RPM, the slot of its minute, so the next request of the
 * minute is admitted at the limit of one.
 *
 * The admission is driven through admissionForTests, against the minute file on the real disk in a
 * directory of the test. These tests are the helpers of the call-site tests in
 * jev-compaction-rpm-paths.test.mjs: the exits of the call sites are covered there. The limit counts UTC
 * minutes: a test does not start where the minute would change during it.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { admissionForTests, register } from '../../hooks/jev-compaction.mjs';

const dirs = [];

beforeEach(() => {
  // A fresh session: the process cap and the shared queue start empty.
  register(() => {});
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const MINUTE_FILE = /\/rpm-\d+$/;

/**
 * The host of the module as the admission uses it: the minute files on the real disk and the timers.
 * Every write waits for `beforeWrite(path)` first and is collected, so a test can wait for the writes
 * still in flight.
 */
function host(beforeWrite = async () => {}) {
  const writes = [];
  const $ = {
    fs: {
      read: async (path) => readFileSync(path, 'utf8'),
      exists: async (path) => existsSync(path),
      write: (path, text) => {
        const done = (async () => {
          await beforeWrite(path);
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, text);
        })();
        writes.push(done);
        return done;
      },
    },
    clock: {
      after: (ms, fn) => {
        const timer = setTimeout(fn, ms);
        return { cancel: () => clearTimeout(timer) };
      },
      sleep: async () => { throw new Error('the admission must not use $.clock.sleep'); },
    },
  };
  return { $, writes };
}

/** The shared settings of one test: a scope directory of its own and the given limit per minute. */
function config(dir, maxRpm = 1) {
  return { maxRequests: 0, shared: { breaker: false, maxRpm, dir } };
}

function freshScope() {
  const root = mkdtempSync(join(tmpdir(), 'jev-rpm-release-'));
  dirs.push(root);
  return join(root, 'scope');
}

/** The lines of the minute files of a scope, in file order. */
function minuteLines(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.startsWith('rpm-'))
    .sort()
    .flatMap((name) => readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean));
}

async function calmMinute() {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 8000) await new Promise((resolve) => setTimeout(resolve, left + 200));
}

const later = (ms = 5000) => Date.now() + ms;

describe('admission and give-back at the limit of one request a minute', () => {
  it('a request that is given back frees its slot: the next request of the minute is admitted', async () => {
    await calmMinute();
    const dir = freshScope();
    const cfg = config(dir);
    const { $ } = host();
    const first = await admissionForTests.admit($, cfg, later());
    expect(first.skip).toBeUndefined();
    await admissionForTests.giveBack($, cfg, first);
    await admissionForTests.settled();
    const [grant, release] = minuteLines(dir);
    expect(grant).toMatch(/^\S+ 1$/);
    expect(release).toBe(`-${grant.split(' ')[0]} 0`);
    // Giving back twice writes nothing more: the admission is given back once.
    await admissionForTests.giveBack($, cfg, first);
    await admissionForTests.settled();
    expect(minuteLines(dir)).toHaveLength(2);
    const second = await admissionForTests.admit($, cfg, later());
    expect(second.skip).toBeUndefined();
  });

  it('a request that went out keeps its slot: the next request of the minute is refused and writes nothing', async () => {
    await calmMinute();
    const dir = freshScope();
    const cfg = config(dir);
    const { $ } = host();
    const sent = await admissionForTests.admit($, cfg, later());
    expect(sent.skip).toBeUndefined();
    const refused = await admissionForTests.admit($, cfg, later());
    expect(refused.skip).toEqual({ mode: 'cap', count: 1, threshold: 1, limit: 1 });
    const lines = minuteLines(dir);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\S+ 1$/);
  });

  it('a deadline that passes while the minute file takes the slot gives the slot back', async () => {
    await calmMinute();
    const dir = freshScope();
    const cfg = config(dir);
    const deadline = later(1000);
    // The line of the grant lands 300 ms after the deadline. The shared step gives up at the deadline. A timer that fires a
    // millisecond before the clock reads the deadline returns the admission instead, and its caller gives it back: either way
    // the grant is followed by its give-back, and the give-back waits in the shared queue behind the late write.
    const hold = host(async (path) => {
      if (MINUTE_FILE.test(path)) await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline + 300 - Date.now())));
    });
    const admission = await admissionForTests.admit(hold.$, cfg, deadline);
    expect(admission.skip === undefined || admission.skip.mode === 'deadline').toBe(true);
    if (admission.skip === undefined) await admissionForTests.giveBack(hold.$, cfg, admission);
    await admissionForTests.settled();
    await Promise.all(hold.writes);
    const [grant, release] = minuteLines(dir);
    expect(grant).toMatch(/^\S+ 1$/);
    expect(release).toBe(`-${grant.split(' ')[0]} 0`);
    const next = host();
    const nextAdmission = await admissionForTests.admit(next.$, cfg, later());
    await Promise.all(next.writes);
    expect(nextAdmission.skip).toBeUndefined();
  }, 15_000);
});
