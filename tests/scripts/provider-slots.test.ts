// Behaviour tests of the provider session slots (scripts/provider/lib/slots.cjs) and of the pool holder
// (scripts/provider/provider-slot-hold.cjs) that a limit pause runs to keep new provider sessions from starting.
// Everything runs on a temporary directory; the processes the tests start are their own.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SLOTS_LIB = join(REPO, 'scripts', 'provider', 'lib', 'slots.cjs');
const HOLDER = join(REPO, 'scripts', 'provider', 'provider-slot-hold.cjs');
const requireCjs = createRequire(import.meta.url);
const { acquireSlot, holdSlots, releaseSlot, sessionLimit, tryAcquireSlot } = requireCjs(SLOTS_LIB) as {
  acquireSlot: (profile: { limits: { maxSessions: number; slotWaitMs: number } }, env?: NodeJS.ProcessEnv) => { ok: boolean; file?: string; reason?: string };
  holdSlots: (dir: string, limit: number) => { take: () => boolean; count: () => number; release: () => number };
  releaseSlot: (file: string) => boolean;
  sessionLimit: (profile: { limits: { maxSessions: number } }) => number;
  tryAcquireSlot: (dir: string, limit: number, ownSlots?: Set<string>) => string | null;
};

let dir: string;
let slotsDir: string;
let profilesFile: string;
const children = new Set<ChildProcess>();
const tracked = (child: ChildProcess): ChildProcess => { children.add(child); return child; };
// A slot owner that is not this process: the tests here share one pid, and the same-pid rule of the scan removes
// slots of this pid that no taker names as its own. A short-lived sleeper is a live foreign owner.
const sleeperPid = (): number => tracked(spawn('sleep', ['5'], { stdio: 'ignore' })).pid as number;
// A pid whose process is gone: a child this test spawned and reaped, so the scan and the pause marker treat it as dead.
const reapedPid = async (): Promise<number> => await new Promise((resolve) => {
  const child = tracked(spawn('sleep', ['0'], { stdio: 'ignore' }));
  child.on('exit', () => resolve(child.pid as number));
});
// The pause marker of the pool holder in the slot directory: .pause with { pid, ts }, like claimPause writes it.
const writeMarker = (pid: number): void => { writeFileSync(join(slotsDir, '.pause'), JSON.stringify({ pid, ts: Date.now() }), 'utf8'); };

const slotFiles = (): string[] => (existsSync(slotsDir) ? readdirSync(slotsDir).filter((n) => /^slot-/.test(n)).sort() : []);
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as { pid: number };
const writeSlot = (name: string, pid: number): string => {
  writeFileSync(join(slotsDir, name), JSON.stringify({ pid, ts: Date.now() }), 'utf8');
  return join(slotsDir, name);
};
const envOf = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  ...process.env,
  OMC_PROVIDER_PROFILES_FILE: profilesFile,
  OMC_PROVIDER_STATE_DIR: dir,
  OMC_PROVIDER_MAX_SESSIONS: '2',
  OMC_PROVIDER_SLOT_WAIT_MS: '300',
  ...over,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'provider-slots-'));
  slotsDir = join(dir, 'slots');
  mkdirSync(slotsDir, { recursive: true, mode: 0o700 });
  profilesFile = join(dir, 'providers.jsonc');
  writeFileSync(profilesFile, JSON.stringify({
    defaultProfile: 'tests',
    profiles: { tests: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: { file: join(dir, 'key') }, models: { opus: { id: 'opus-tests' }, sonnet: { id: 'sonnet-tests' } } } },
  }), 'utf8');
});
afterEach(() => {
  for (const child of children) { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
  children.clear();
  rmSync(dir, { recursive: true, force: true });
});

describe('session slots', () => {
  it('one taker keeps the slots it names as its own, and loses them to the same-pid rule without that', () => {
    const first = tryAcquireSlot(slotsDir, 1, new Set());
    expect(first, 'the first take').toBeTruthy();
    expect(tryAcquireSlot(slotsDir, 1, new Set([first as string])), 'the held slot fills the limit, nothing free').toBeNull();
    expect(existsSync(first as string), 'the held slot is kept').toBe(true);
    const again = tryAcquireSlot(slotsDir, 1);
    expect(again, 'without ownSlots the same-pid slot is removed as a recycled pid and a fresh slot is taken').toBeTruthy();
    expect(existsSync(first as string), 'the old slot of this pid is gone').toBe(false);
  });

  it('holdSlots fills the pool to the limit and release frees exactly the held slots', () => {
    writeSlot('slot-foreign.json', sleeperPid());
    const holder = holdSlots(slotsDir, 2);
    expect(holder.take(), 'one slot is free (limit 2, one live foreign slot)').toBe(true);
    expect(holder.take(), 'the pool is full').toBe(false);
    expect(holder.count(), 'the holder holds one slot').toBe(1);
    expect(holder.release(), 'the release reports one slot').toBe(1);
    expect(slotFiles(), 'the held slot is gone').toEqual(['slot-foreign.json']);
  });

  it('a live pause of another process keeps every regular taker from a free slot, the owner is exempt, and a marker of a dead holder unlocks again', async () => {
    writeMarker(sleeperPid());
    expect(tryAcquireSlot(slotsDir, 2), 'no take while the live pause of another process stands, the pool is not even full').toBeNull();
    expect(existsSync(join(slotsDir, '.pause')), 'the live marker stays').toBe(true);
    writeMarker(process.pid);
    expect(tryAcquireSlot(slotsDir, 2), 'the owner of the pause itself takes the free slot').toBeTruthy();
    writeMarker(await reapedPid());
    expect(tryAcquireSlot(slotsDir, 2), 'a marker of a dead holder is removed: the pool unlocks itself').toBeTruthy();
    expect(existsSync(join(slotsDir, '.pause')), 'the stale marker is gone').toBe(false);
  });

  it('holdSlots claims the pause at its start for regular takers and unmarks it at the release', () => {
    const holder = holdSlots(slotsDir, 2);
    let marker: { pid?: number } | null = null;
    try { marker = JSON.parse(readFileSync(join(slotsDir, '.pause'), 'utf8')) as { pid?: number }; } catch { /* no marker */ }
    expect(marker?.pid, 'the holder claims the pause in its slot directory at the start').toBe(process.pid);
    expect(holder.take(), 'the holder itself still takes the free slots').toBe(true);
    expect(holder.release(), 'the release reports the taken slot').toBe(1);
    expect(existsSync(join(slotsDir, '.pause')), 'the marker goes with the release').toBe(false);
  });

  it('acquireSlot refuses while a held slot fills the limit and works again after the release', () => {
    const held = writeSlot('slot-held.json', sleeperPid());
    const refused = acquireSlot({ limits: { maxSessions: 1, slotWaitMs: 200 } }, envOf());
    expect(refused.ok, 'a start finds no free slot').toBe(false);
    expect(refused.reason, 'the refusal says why').toMatch(/no free provider session slot/);
    expect(existsSync(held), 'the refusing read does not remove the live slot').toBe(true);
    unlinkSync(held);
    const taken = acquireSlot({ limits: { maxSessions: 1, slotWaitMs: 200 } }, envOf());
    expect(taken.ok, 'a start succeeds once a slot is free').toBe(true);
    expect(releaseSlot(taken.file as string), 'the probe slot is released').toBe(true);
  });

  it('sessionLimit rejects a limit that is not an integer from 1 to 1024', () => {
    for (const limit of [0, 1025, 1.5, '3' as unknown]) {
      expect(() => sessionLimit({ limits: { maxSessions: limit as number } }), `limit ${String(limit)}`).toThrow(/maxSessions/);
    }
    expect(sessionLimit({ limits: { maxSessions: 8 } })).toBe(8);
  });
});

/** Poll until fn is true (the holder works in another process, so its effects are waited for, not assumed). */
async function waitFor(fn: () => boolean, ms = 10000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (fn()) return;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// One pass of a free-slot check that holds a slot for a moment and gives it back, the way `provider-task start`
// checks a free slot and the way a status read would. A separate process, so the race with the holder is real.
const CHECKER = [
  'const { tryAcquireSlot, releaseSlot } = require(process.argv[1]);',
  'let taken = 0;',
  'for (let i = 0; i < 8; i++) {',
  '  const file = tryAcquireSlot(process.argv[2], 2);',
  '  if (file) { taken += 1; releaseSlot(file); }',
  '  const wait = Date.now() + 20; while (Date.now() < wait) { /* a short hold */ }',
  '}',
  'console.log(taken);',
].join('\n');
const STARTER = [
  'const { acquireSlot } = require(process.argv[1]);',
  'const profile = { limits: { maxSessions: Number(process.env.OMC_PROVIDER_MAX_SESSIONS), slotWaitMs: Number(process.env.OMC_PROVIDER_SLOT_WAIT_MS) } };',
  'const r = acquireSlot(profile, process.env);',
  'console.log(JSON.stringify({ ok: r.ok, reason: r.ok ? undefined : r.reason }));',
].join('\n');

describe('provider-slot-hold', () => {
  it('keeps the pool full while a parallel check takes slots for a moment, and releases its own at the end of its input', async () => {
    const holder = tracked(spawn(process.execPath, [HOLDER], { env: envOf(), stdio: ['pipe', 'pipe', 'pipe'] }));
    let holderOut = '';
    holder.stdout!.on('data', (d: Buffer) => { holderOut += d; });
    // The checks run while the holder fills the pool: none of them may take a slot away for good.
    for (let round = 0; round < 3; round++) {
      const r = spawnSync(process.execPath, ['-e', CHECKER, SLOTS_LIB, slotsDir], { encoding: 'utf8', timeout: 30000 });
      expect(r.status, `checker round ${round}: ${r.stderr}`).toBe(0);
    }
    // After the checks stop, the pool is full again: a start waits out its slot budget and aborts.
    const refused = spawnSync(process.execPath, ['-e', STARTER, SLOTS_LIB], { encoding: 'utf8', env: envOf(), timeout: 30000 });
    expect(JSON.parse(refused.stdout).ok, `a start during the hold: ${refused.stderr}`).toBe(false);
    expect(JSON.parse(refused.stdout).reason).toMatch(/no free provider session slot/);
    expect(slotFiles(), 'the holder holds both slots of the limit').toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 100));   // the output of the holder arrives on the event loop, which the spawnSync calls blocked
    expect(holderOut).toMatch(/holding free provider session slots \(limit 2\)/);
    // The end of its input is the end of the pause: the holder releases exactly the slots it holds.
    holder.stdin!.end();
    await new Promise<void>((resolve) => holder.on('close', (code) => {
      expect(code, 'the holder ends with status 0').toBe(0);
      resolve();
    }));
    expect(holderOut).toMatch(/released 2 held provider session slot\(s\) \(end of input\)/);
    expect(slotFiles(), 'no slot is held any more').toEqual([]);
    const started = spawnSync(process.execPath, ['-e', STARTER, SLOTS_LIB], { encoding: 'utf8', env: envOf(), timeout: 30000 });
    expect(JSON.parse(started.stdout).ok, 'a start succeeds after the release').toBe(true);
  });

  it('takes again a slot that frees while the hold lasts, so a session that ended during the pause frees nothing', async () => {
    const victim = tracked(spawn('sleep', ['30'], { stdio: 'ignore' }));
    writeSlot('slot-victim.json', victim.pid as number);
    const holder = tracked(spawn(process.execPath, [HOLDER], { env: envOf(), stdio: ['pipe', 'pipe', 'pipe'] }));
    // the holder fills the pool (its own slot and the slot of the still running victim)
    await waitFor(() => slotFiles().length === 2, 10000, 'the holder fills the pool');
    process.kill(victim.pid as number, 'SIGKILL');   // the session of this test ends: its slot is a dead-owner slot now
    // a pass of the holder removes the dead slot and takes the freed capacity again
    await waitFor(() => {
      const files = slotFiles();
      return files.length === 2 && files.every((n) => readJson(join(slotsDir, n)).pid !== victim.pid);
    }, 10000, 'the holder takes the freed slot again');
    const refused = spawnSync(process.execPath, ['-e', STARTER, SLOTS_LIB], { encoding: 'utf8', env: envOf(), timeout: 30000 });
    expect(JSON.parse(refused.stdout).ok, 'a start finds no free slot after a session freed one').toBe(false);
    expect(JSON.parse(refused.stdout).reason).toMatch(/no free provider session slot/);
    holder.stdin!.end();
    await new Promise<void>((resolve) => holder.on('close', resolve));
    expect(slotFiles(), 'at the end of its input the holder releases everything it holds').toEqual([]);
  });

  it('a signal releases the slots and ends the holder even while its input stays open', async () => {
    const holder = tracked(spawn(process.execPath, [HOLDER], { env: envOf(), stdio: ['pipe', 'pipe', 'pipe'] }));
    let holderOut = '';
    holder.stdout!.on('data', (d: Buffer) => { holderOut += d; });
    await waitFor(() => slotFiles().length === 2, 10000, 'the holder fills the pool');
    holder.kill('SIGTERM');
    // The holder must end on the signal: the release alone leaves its input referenced, and the guard would
    // then see it as running for the rest of the pause without it ever holding again.
    const code = await new Promise<number | null>((resolve) => {
      const giveUp = setTimeout(() => resolve(null), 5000);
      holder.on('close', (c) => { clearTimeout(giveUp); resolve(c); });
    });
    expect(code, 'the holder ends after the signal instead of staying alive with its input open').toBe(0);
    expect(slotFiles(), 'the slots are released').toEqual([]);
    expect(existsSync(join(slotsDir, '.pause')), 'the pause marker is gone').toBe(false);
    expect(holderOut).toMatch(/released 2 held provider session slot\(s\) \(SIGTERM received\)/);
  });

  it('keeps a start from the slot that a session freed while the hold lasted, and the start succeeds after the release', async () => {
    const victim = tracked(spawn('sleep', ['30'], { stdio: 'ignore' }));
    writeSlot('slot-victim.json', victim.pid as number);
    const holder = tracked(spawn(process.execPath, [HOLDER], { env: envOf(), stdio: ['pipe', 'pipe', 'pipe'] }));
    await waitFor(() => slotFiles().length === 2, 10000, 'the holder fills the pool');
    process.kill(victim.pid as number, 'SIGKILL');
    // The starter polls while the freed capacity is on the disk: between the end of the session and the next
    // pass of the holder the pause must keep the start from taking it, not the luck of the timing.
    const starter = tracked(spawn(process.execPath, ['-e', STARTER, SLOTS_LIB], {
      env: envOf({ OMC_PROVIDER_SLOT_WAIT_MS: '1500' }), stdio: ['ignore', 'pipe', 'pipe'],
    }));
    const result = await new Promise<string>((resolve) => { starter.stdout!.on('data', (d: Buffer) => resolve(d.toString())); });
    expect(JSON.parse(result).ok, 'a start aborts while the pause holds, even though a slot was free for a moment').toBe(false);
    expect(JSON.parse(result).reason).toMatch(/no free provider session slot/);
    expect(slotFiles(), 'the holder holds the freed capacity again').toHaveLength(2);
    holder.stdin!.end();
    await new Promise<void>((resolve) => holder.on('close', resolve));
    expect(slotFiles(), 'at the end of its input the holder releases everything it holds').toEqual([]);
    const started = spawnSync(process.execPath, ['-e', STARTER, SLOTS_LIB], { encoding: 'utf8', env: envOf(), timeout: 30000 });
    expect(JSON.parse(started.stdout).ok, 'a start succeeds after the release').toBe(true);
  });
});
