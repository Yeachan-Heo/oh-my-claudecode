// Behaviour tests of the provider session slots (scripts/provider/lib/slots.cjs) and of the pool holder
// (scripts/provider/provider-slot-hold.cjs) that a limit pause runs to keep new provider sessions from starting.
// Everything runs on a temporary directory; the processes the tests start are their own.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SLOTS_LIB = join(REPO, 'scripts', 'provider', 'lib', 'slots.cjs');
const HOLDER = join(REPO, 'scripts', 'provider', 'provider-slot-hold.cjs');
const PROVIDER_TASK = join(REPO, 'scripts', 'provider', 'provider-task.cjs');
const requireCjs = createRequire(import.meta.url);
const { acquireSlot, claimPause, holdSlots, pauseInForce, releaseSlot, sessionLimit, SLOT_MAX_AGE_MS, tryAcquireSlot } = requireCjs(SLOTS_LIB) as {
  acquireSlot: (profile: { limits: { maxSessions: number; slotWaitMs: number } }, env?: NodeJS.ProcessEnv) => { ok: boolean; file?: string; reason?: string };
  claimPause: (dir: string) => boolean;
  holdSlots: (dir: string, limit: number) => { take: () => boolean; count: () => number; release: () => number };
  pauseInForce: (dir: string) => Array<{ pid: number; ts: number }>;
  releaseSlot: (file: string) => boolean;
  sessionLimit: (profile: { limits: { maxSessions: number } }) => number;
  tryAcquireSlot: (dir: string, limit: number, ownSlots?: Set<string>) => string | null;
  SLOT_MAX_AGE_MS: number;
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
// The pause marker of a pool holder in the slot directory: .pause-<pid> with { pid, ts }, like claimPause writes it.
const writeMarker = (pid: number): void => { writeFileSync(join(slotsDir, `.pause-${pid}`), JSON.stringify({ pid, ts: Date.now() }), 'utf8'); };
// A marker of a recycled pid: the pid it names is alive again, but the process at it was started at another
// time than the start field claims (1 is the stale identity of the previous life of the holder).
const writeRecycledMarker = (pid: number): void => { writeFileSync(join(slotsDir, `.pause-${pid}`), JSON.stringify({ pid, ts: Date.now(), start: 1 }), 'utf8'); };
// The start time of a process, read the way slots.cjs reads it (field 22 of /proc/<pid>/stat); null without procfs.
const procStartTime = (pid: number): number | null => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
  } catch { return null; }
};
// A start identity read the way the platform probe of slots.cjs reads it on a host without procfs: ps lstart,
// ms after the epoch; null when ps does not answer (for example on Windows).
const psStartTime = (pid: number): number | null => {
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: 5000 });
  if (ps.status !== 0 || !ps.stdout) return null;
  const time = new Date(ps.stdout.trim()).getTime();
  return Number.isFinite(time) && time > 0 ? time : null;
};
// The start identity of a process, named the way the reader of slots.cjs names it on this platform: the /proc
// field where procfs answers, the ps probe on a host without procfs that reports macOS, null when no probe of
// the platform answers. The assertions pair it with what claimPause and tryAcquireSlot write, and the records
// the tests write are judged by that reader, so this mirror has to follow it on every platform the suite runs
// on: paired with a proc-only read, a suite that is green on Linux fails on a Mac, where the claim names the
// start ps reports and a record without the field is judged by the pid alone and ages out.
const startIdentityOf = (pid: number): number | null => procStartTime(pid) ?? (process.platform === 'darwin' ? psStartTime(pid) : null);
// A preload that turns the process that loads it into a simulated host: the platform reports the given name, and
// /proc reads fail the way that host fails them. 'all' is a host without procfs (every /proc read fails with
// ENOENT, so the identity reader of slots.cjs runs the probe of the platform the way it does on a real Mac or
// Windows machine); 'others' is a Linux host that hides the processes of other users (hidepid): the process reads
// its own /proc entry, every other one fails with EACCES. The preload must load before slots.cjs is required.
const simulatedHostPreload = (file: string, platform: NodeJS.Platform, hidden: 'all' | 'others'): string => {
  const source = [
    'const fs = require("node:fs");',
    'const realReadFileSync = fs.readFileSync;',
    `const hidden = ${JSON.stringify(hidden)};`,
    'fs.readFileSync = function (path, ...rest) {',
    '  const entry = typeof path === "string" ? /^\\/proc\\/(\\d+)\\//.exec(path) : null;',
    '  if (typeof path === "string" && path.indexOf("/proc/") === 0 && (hidden === "all" || (entry && Number(entry[1]) !== process.pid))) {',
    '    const e = new Error(hidden === "all" ? "ENOENT: simulated host without procfs" : "EACCES: simulated host that hides other processes");',
    '    e.code = hidden === "all" ? "ENOENT" : "EACCES";',
    '    throw e;',
    '  }',
    '  return realReadFileSync.call(fs, path, ...rest);',
    '};',
    `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)}, configurable: true });`,
  ].join('\n');
  writeFileSync(file, source, 'utf8');
  return file;
};
const noProcfsDarwinPreload = (file: string): string => simulatedHostPreload(file, 'darwin', 'all');
// The absolute path of the real ps, which the stand-in probe of a simulated macOS host forwards to.
const REAL_PS = spawnSync('sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).stdout.trim();
// A stand-in for the identity probe of a simulated host, put first on the PATH of the process under test: ps for
// macOS (forwards to the real ps, so the identities are the real ones), powershell for Windows (answers from a
// table of pid -> start ticks the test writes, printing what the script asks for: the ticks, preceded by the id
// when the script prints the id). Every call appends the pids it was asked about to the log as one JSON line;
// with fail set it answers nothing and exits 1, a probe that cannot read the identity.
const probeStandIn = (binDir: string, platform: 'darwin' | 'win32', log: string, table: Record<number, string> = {}, fail = false): string => {
  mkdirSync(binDir, { recursive: true });
  const source = [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    `const log = ${JSON.stringify(log)};`,
    `const table = ${JSON.stringify(table)};`,
    `const fail = ${JSON.stringify(fail)};`,
    'const args = process.argv.slice(2);',
    platform === 'darwin'
      ? 'const list = args[args.indexOf("-p") + 1] || "";'
      : 'const script = args[args.length - 1] || ""; const list = (/-Id\\s+([\\d,\\s]+)/.exec(script) || ["", ""])[1];',
    'const ids = list.split(/[,\\s]+/).filter(Boolean).map(Number);',
    'fs.appendFileSync(log, JSON.stringify(ids) + "\\n");',
    'if (fail) process.exit(1);',
    platform === 'darwin'
      ? `const real = require("node:child_process").spawnSync(${JSON.stringify(REAL_PS)}, args, { encoding: "utf8" }); process.stdout.write(real.stdout || ""); process.exit(real.status ?? 1);`
      : 'const named = /\\.Id\\b/.test(script); for (const id of ids) if (table[id]) process.stdout.write((named ? id + " " : "") + table[id] + "\\n");',
  ].join('\n');
  // The Windows probe is found under SystemRoot, where the code runs the system PowerShell by its absolute path.
  const file = platform === 'darwin' ? join(binDir, 'ps') : join(binDir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, source, { mode: 0o755 });
  return binDir;
};
// The calls of a probe stand-in, each the list of pids it was asked about.
const probeCalls = (log: string): number[][] => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as number[]) : []);
// The marker files that stand in the slot directory right now.
const markerFiles = (): string[] => (existsSync(slotsDir) ? readdirSync(slotsDir).filter((n) => /^\.pause-/.test(n)).sort() : []);

const slotFiles = (): string[] => (existsSync(slotsDir) ? readdirSync(slotsDir).filter((n) => /^slot-/.test(n)).sort() : []);
// The owner of a listed slot file, undefined when the file is gone or half written: a name from a listing is not a promise that the file is
// still there and whole (a slot is written in place, and the next taker removes the slot of a dead owner), so a wait that lists and then
// reads must look again instead of failing with ENOENT. Any other error stays an error.
const slotPid = (name: string): number | undefined => {
  try { return (JSON.parse(readFileSync(join(slotsDir, name), 'utf8')) as { pid: number }).pid; } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' || e instanceof SyntaxError) return undefined;
    throw e;
  }
};
const notOwnedBy = (name: string, pid: number | undefined): boolean => { const owner = slotPid(name); return owner !== undefined && owner !== pid; };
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

  it('a live pause of another process keeps every regular taker from a free slot, a holder is exempt through its own marker, and the marker of a dead holder unlocks again', async () => {
    const holder = sleeperPid();
    writeMarker(holder);
    expect(tryAcquireSlot(slotsDir, 2), 'no take while the live pause of another process stands, the pool is not even full').toBeNull();
    expect(existsSync(join(slotsDir, `.pause-${holder}`)), 'the live marker stays').toBe(true);
    writeMarker(process.pid);
    expect(tryAcquireSlot(slotsDir, 2), 'the holder of the pause itself takes, exempt through its own marker beside the live marker of the other holder').toBeTruthy();
    unlinkSync(join(slotsDir, `.pause-${process.pid}`));
    const dead = await reapedPid();
    writeMarker(dead);
    expect(pauseInForce(slotsDir).map((h) => h.pid), 'the read-only scan of the start check reports the live holders, not the dead one').toEqual([holder]);
    expect(existsSync(join(slotsDir, `.pause-${dead}`)), 'the read-only scan removes nothing').toBe(true);
    expect(tryAcquireSlot(slotsDir, 2), 'a live marker of another holder keeps every taker without an own marker out again, a dead marker unlocks nothing').toBeNull();
    expect(existsSync(join(slotsDir, `.pause-${dead}`)), 'the cleanup of the taker removes the stale marker even when the take is refused').toBe(false);
    unlinkSync(join(slotsDir, `.pause-${holder}`));
    expect(tryAcquireSlot(slotsDir, 2), 'with only the marker of a dead holder left, the taker removes it and the pool unlocks itself').toBeTruthy();
  });

  it('a marker whose start names a previous life of a recycled pid keeps no pause in force', async () => {
    // The holder died without its release and the OS handed its pid to an unrelated process: signal 0 reaches
    // the new process, so only the start identity in the marker can tell the recycled pid from the holder.
    const recycled = sleeperPid();
    writeRecycledMarker(recycled);
    expect(pauseInForce(slotsDir).map((h) => h.pid), 'the read-only scan does not report the recycled pid as a live holder').toEqual([]);
    expect(existsSync(join(slotsDir, `.pause-${recycled}`)), 'the read-only scan removes nothing').toBe(true);
    expect(tryAcquireSlot(slotsDir, 2), 'a taker without an own marker takes the free slot: the recycled pid holds no pause').toBeTruthy();
    expect(existsSync(join(slotsDir, `.pause-${recycled}`)), 'the cleanup of the taker removes the marker of the recycled pid').toBe(false);
  });

  it('a recycled pid is not exempt from a live pause through the marker of its previous life', () => {
    writeRecycledMarker(process.pid);
    expect(pauseInForce(slotsDir), 'a marker of a previous life of this pid is no pause').toEqual([]);
    const foreign = sleeperPid();
    writeMarker(foreign);
    expect(tryAcquireSlot(slotsDir, 2), 'the recycled pid takes nothing while the live pause of another holder stands').toBeNull();
    expect(existsSync(join(slotsDir, `.pause-${process.pid}`)), 'the cleanup of the taker removed the marker of the previous life').toBe(false);
    expect(existsSync(join(slotsDir, `.pause-${foreign}`)), 'the live marker of the real holder stays').toBe(true);
  });
  it('a marker past the age limit whose holder still lives in the life it names keeps the pause in force', () => {
    // A weekly pause the guard extends at every reset while a fresh cache stays over the threshold holds the pool
    // for weeks: a holder runs longer than the slot age limit. The age limit judges the markers that cannot prove
    // their life (no start field); a marker that names the still standing life of its living holder holds the
    // pause however old it is, or the cleanup deletes it and lets starts into the continuing pause while the
    // holder keeps running.
    const holder = sleeperPid();
    writeFileSync(join(slotsDir, `.pause-${holder}`), JSON.stringify({ pid: holder, ts: Date.now() - SLOT_MAX_AGE_MS - 60_000, start: startIdentityOf(holder) }), 'utf8');
    expect(pauseInForce(slotsDir).map((h) => h.pid), 'the read-only scan still reports the aged marker of the living holder').toEqual([holder]);
    expect(tryAcquireSlot(slotsDir, 2), 'a regular taker takes nothing while the long pause stands').toBeNull();
    expect(existsSync(join(slotsDir, `.pause-${holder}`)), 'the cleanup keeps the marker of the living holder').toBe(true);
  });

  it('the claim of a holder names the start of its process, so a recycled pid cannot inherit it', () => {
    expect(claimPause(slotsDir), 'the claim lands').toBe(true);
    const marker = JSON.parse(readFileSync(join(slotsDir, `.pause-${process.pid}`), 'utf8')) as { pid: number; start: number | null };
    expect(marker.pid, 'the marker names this pid').toBe(process.pid);
    expect(marker.start, 'the marker names the start identity of this process on this platform').toBe(startIdentityOf(process.pid));
    expect(pauseInForce(slotsDir).map((h) => h.pid), 'the identified claim stands as a live own pause').toEqual([process.pid]);
  });

  it('a taken slot names the start of its owner, so a recycled pid cannot inherit it', () => {
    const file = tryAcquireSlot(slotsDir, 1);
    expect(file, 'the take').toBeTruthy();
    const slot = JSON.parse(readFileSync(file as string, 'utf8')) as { pid: number; start: number | null };
    expect(slot.start, 'the slot names the start identity of this process on this platform').toBe(startIdentityOf(process.pid));
  });

  it('a slot whose start names a previous life of a recycled pid frees the capacity again', () => {
    const recycled = sleeperPid();
    const file = join(slotsDir, 'slot-recycled.json');
    writeFileSync(file, JSON.stringify({ pid: recycled, ts: Date.now(), start: 1 }), 'utf8');
    expect(tryAcquireSlot(slotsDir, 1), 'the recycled pid does not fill the limit').toBeTruthy();
    expect(existsSync(file), 'the taker removes the slot of the recycled pid').toBe(false);
  });
  it('a slot past the age limit whose owner still lives in the life it names fills the limit', () => {
    // The same judgement for the slot files: the held slots of a holder of a pause of weeks and the slot of any
    // session that outlives the age limit stay counted while their owner lives in the life the slot names, and
    // the scan of a taker does not reap them.
    const owner = sleeperPid();
    const file = join(slotsDir, 'slot-aged-live.json');
    writeFileSync(file, JSON.stringify({ pid: owner, ts: Date.now() - SLOT_MAX_AGE_MS - 60_000, start: startIdentityOf(owner) }), 'utf8');
    expect(tryAcquireSlot(slotsDir, 1), 'the live slot of the long run holds the limit').toBeNull();
    expect(existsSync(file), 'the scan does not reap the slot of the living owner').toBe(true);
  });
  it.skipIf(process.platform === 'win32')('a holder without procfs names its process by the platform probe in the claim', () => {
    // macOS has no /proc: a claim written without a start identity there is judged by the pid alone, so a holder
    // killed without its release keeps the pool closed while the OS reuses its pid. On the simulated host the
    // claim names the start ps reports, like the /proc identity of a Linux holder.
    const preload = noProcfsDarwinPreload(join(dir, 'no-procfs-darwin.cjs'));
    const claimer = [
      'const fs = require("node:fs");',
      `require(${JSON.stringify(preload)});`, // before slots.cjs: the simulated host is in force when the reader loads
      'const { claimPause } = require(process.argv[1]);',
      'const psStart = (pid) => { const { spawnSync } = require("node:child_process");',
      '  const ps = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, timeout: 5000 });',
      '  if (ps.status !== 0 || !ps.stdout) return null;',
      '  const time = new Date(ps.stdout.trim()).getTime();',
      '  return Number.isFinite(time) && time > 0 ? time : null; };',
      'const ok = claimPause(process.argv[2]);',
      'const marker = JSON.parse(fs.readFileSync(process.argv[2] + "/.pause-" + process.pid, "utf8"));',
      'fs.writeFileSync(process.argv[3], JSON.stringify({ ok, written: marker.start, probed: psStart(process.pid) }), "utf8");',
    ].join('\n');
    const report = join(dir, 'claim-report.json');
    const claimed = spawnSync(process.execPath, ['-e', claimer, SLOTS_LIB, slotsDir, report], { encoding: 'utf8', timeout: 30000 });
    expect(claimed.status, `the claim of the simulated holder runs: ${claimed.stderr}`).toBe(0);
    const outcome = JSON.parse(readFileSync(report, 'utf8')) as { ok: boolean; written: number | string | null; probed: number | null };
    expect(outcome.ok, 'the claim is written').toBe(true);
    expect(outcome.probed, 'ps answers for the simulated holder').toBeTruthy();
    expect(outcome.written, 'the claim names the start ps reports for the holder').toBe(outcome.probed);
  });
  it.skipIf(process.platform === 'win32')('a pause marker identified by the platform probe stands only while that identity matches', () => {
    // Judged on the simulated host: a marker whose ps identity matches its live holder holds the pause, the
    // identity of another life of the pid holds nothing, and a record without the field is judged by the pid alone.
    const preload = noProcfsDarwinPreload(join(dir, 'no-procfs-darwin-judge.cjs'));
    const judge = [
      'const fs = require("node:fs");',
      `require(${JSON.stringify(preload)});`, // before slots.cjs: the simulated host is in force when the reader loads
      'const { pauseInForce, tryAcquireSlot } = require(process.argv[1]);',
      'const live = pauseInForce(process.argv[2]).map((h) => h.pid).sort((a, b) => a - b);',
      'const taken = tryAcquireSlot(process.argv[2], 2);',
      'fs.writeFileSync(process.argv[3], JSON.stringify({ live, taken }), "utf8");',
    ].join('\n');
    const run = (): { live: number[]; taken: string | null } => {
      const report = join(dir, `judge-report-${Math.random().toString(36).slice(2, 8)}.json`);
      const judged = spawnSync(process.execPath, ['-e', judge, SLOTS_LIB, slotsDir, report], { encoding: 'utf8', timeout: 30000 });
      expect(judged.status, `the judge of the simulated host runs: ${judged.stderr}`).toBe(0);
      return JSON.parse(readFileSync(report, 'utf8')) as { live: number[]; taken: string | null };
    };
    const holder = tracked(spawn('sleep', ['30'], { stdio: 'ignore' }));
    const recycled = tracked(spawn('sleep', ['30'], { stdio: 'ignore' }));
    const legacy = tracked(spawn('sleep', ['30'], { stdio: 'ignore' }));
    const start = psStartTime(holder.pid as number);
    expect(start, 'ps answers for the live holder').toBeTruthy();
    writeFileSync(join(slotsDir, `.pause-${holder.pid}`), JSON.stringify({ pid: holder.pid, ts: Date.now(), start }), 'utf8');
    // The identity of another life of the pid: a recycled holder holds no pause and fills no limit. The stored
    // value is the real identity minus a day, so it differs from every live process by far more than the second
    // resolution of the probe.
    writeFileSync(join(slotsDir, `.pause-${recycled.pid}`), JSON.stringify({ pid: recycled.pid, ts: Date.now(), start: (psStartTime(holder.pid as number) ?? 0) - 86_400_000 }), 'utf8');
    // A record without the field, from an older writer or a host where no probe answers: pid alone, as before.
    writeFileSync(join(slotsDir, `.pause-${legacy.pid}`), JSON.stringify({ pid: legacy.pid, ts: Date.now() }), 'utf8');
    const outcome = run();
    expect(outcome.live, 'the identified holder and the pid-only record hold the pause, the recycled one holds nothing')
      .toEqual([holder.pid as number, legacy.pid as number].sort((a, b) => a - b));
    expect(outcome.taken, 'no take while the live markers stand').toBeNull();
  });
  // A reader that cannot read the start identity of a live owner learns nothing about its life: a probe that times
  // out or fails, or a procfs that hides the processes of other users. Judging that unknown as another life deletes
  // the marker of a live holder, which never restores it (it stays claimed), and lets starts into the pause; the
  // same judgement frees the slots of live sessions. Only an identity that was read and differs names another life.
  const UNREADABLE_HOSTS = [
    { host: 'a Linux host whose procfs hides the processes of other users', platform: 'linux', hidden: 'others', probe: null },
    { host: 'a Windows host whose probe fails', platform: 'win32', hidden: 'all', probe: 'win32' },
    { host: 'a macOS host whose probe fails', platform: 'darwin', hidden: 'all', probe: 'darwin' },
  ] as const;
  for (const { host, platform, hidden, probe } of UNREADABLE_HOSTS) {
    it.skipIf(process.platform === 'win32')(`on ${host} a record whose identity cannot be read is judged by the pid alone, not removed as another life`, () => {
      const holder = sleeperPid();
      const owner = sleeperPid();
      // The identities the writers named in their own lives; the reader cannot read them back.
      const named = (pid: number): number | string | null => (platform === 'win32' ? `ticks:63900${String(pid).padStart(13, '0')}` : platform === 'darwin' ? psStartTime(pid) : procStartTime(pid));
      expect(named(holder), 'the writer of the marker named an identity').toBeTruthy();
      const markerPath = join(slotsDir, `.pause-${holder}`);
      const slotPath = join(slotsDir, 'slot-unreadable.json');
      writeFileSync(markerPath, JSON.stringify({ pid: holder, ts: Date.now(), start: named(holder) }), 'utf8');
      writeFileSync(slotPath, JSON.stringify({ pid: owner, ts: Date.now(), start: named(owner) }), 'utf8');
      const preload = simulatedHostPreload(join(dir, `unreadable-${platform}.cjs`), platform, hidden);
      const log = join(dir, `unreadable-${platform}-probe.log`);
      const bin = probe ? probeStandIn(join(dir, `unreadable-${platform}-bin`), probe, log, {}, true) : '';
      const path = probe ? `${bin}:${process.env.PATH ?? ''}` : process.env.PATH ?? '';
      const judge = [
        'const fs = require("node:fs");',
        `require(${JSON.stringify(preload)});`,
        'const { pauseInForce, tryAcquireSlot } = require(process.argv[1]);',
        'const [, , dir, report, markerPath, slotPath] = process.argv;',
        'const live = pauseInForce(dir).map((h) => h.pid);',
        'const pauseTake = tryAcquireSlot(dir, 2);',
        'const markerStays = fs.existsSync(markerPath);',
        'fs.rmSync(markerPath, { force: true });',
        'const poolTake = tryAcquireSlot(dir, 1);',
        'fs.writeFileSync(report, JSON.stringify({ live, pauseTake, markerStays, poolTake, slotStays: fs.existsSync(slotPath) }), "utf8");',
      ].join('\n');
      const report = join(dir, `unreadable-${platform}-report.json`);
      const judged = spawnSync(process.execPath, ['-e', judge, SLOTS_LIB, slotsDir, report, markerPath, slotPath], { encoding: 'utf8', env: { ...process.env, PATH: path, SystemRoot: bin || process.env.SystemRoot }, timeout: 30000 });
      expect(judged.status, `the judge of the simulated host runs: ${judged.stderr}`).toBe(0);
      if (probe) expect(probeCalls(log).flat(), 'the reader asked the probe of the platform about the holder').toContain(holder);
      const outcome = JSON.parse(readFileSync(report, 'utf8')) as { live: number[]; pauseTake: string | null; markerStays: boolean; poolTake: string | null; slotStays: boolean };
      expect(outcome.live, 'the read-only scan reports the live holder whose identity it cannot read').toEqual([holder]);
      expect(outcome.pauseTake, 'a regular taker takes nothing while that pause stands').toBeNull();
      expect(outcome.markerStays, 'the cleanup of the taker keeps the marker of the live holder').toBe(true);
      expect(outcome.poolTake, 'the slot of the live owner whose identity cannot be read fills the limit').toBeNull();
      expect(outcome.slotStays, 'the scan of the taker keeps the slot of the live owner').toBe(true);
    });
  }
  it.skipIf(process.platform === 'win32')('the read-only start check counts a slot whose owner identity cannot be read', () => {
    // The same judgement in the free-slot check of provider-task start, on a Linux host whose procfs hides the
    // processes of other users: the slot of a live owner stays counted, the start refuses.
    const owner = sleeperPid();
    writeFileSync(join(slotsDir, 'slot-unreadable.json'), JSON.stringify({ pid: owner, ts: Date.now(), start: procStartTime(owner) }), 'utf8');
    const teamStub = join(dir, 'team-stub-unreadable.sh');
    writeFileSync(teamStub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const preload = simulatedHostPreload(join(dir, 'hidden-procfs-start-check.cjs'), 'linux', 'others');
    const startEnv = envOf({
      ANTHROPIC_BASE_URL: '',
      CLAUDE_PLUGIN_ROOT: '',
      OMC_PROVIDER: '',
      OMC_STATE_DIR: join(dir, 'omc-state'),
      OMC_PROVIDER_TASK_TEAM_BIN: teamStub,
      OMC_PROVIDER_MAX_SESSIONS: '1',
      NODE_OPTIONS: `--require ${preload}`,
    });
    const args = [PROVIDER_TASK, 'start', '--cwd', dir, 'a probe task against a slot whose owner cannot be read'];
    const refused = spawnSync(process.execPath, args, { encoding: 'utf8', env: startEnv, timeout: 30000 });
    expect(refused.status, `the start refuses with exit 3: ${refused.stderr}`).toBe(3);
    expect(refused.stderr, 'the refusal names the pool, not the pause').toMatch(/no free provider session slot/);
  });
  // The scan of a taker runs under the slot lock: one probe process per live record of a near-full pool (up to
  // 1024 slots, a PowerShell start each on Windows) outlasts the lease of the lock, another taker takes the lock
  // of the live scan over as stale and counts the same free capacity. The identities of a scan come from one probe.
  for (const platform of ['win32', 'darwin'] as const) {
    it.skipIf(process.platform === 'win32')(`on a simulated ${platform} host without procfs one probe names every record a scan judges, however many stand`, () => {
      const live = Array.from({ length: 6 }, () => sleeperPid());
      const recycled = sleeperPid();
      const holders = Array.from({ length: 3 }, () => sleeperPid());
      const recycledHolder = sleeperPid();
      const table: Record<number, string> = {};
      for (const pid of [...live, recycled, ...holders, recycledHolder]) table[pid] = `63900${String(pid).padStart(13, '0')}`;
      // The identity a reader of this host reads for a live process, and one of another life of the pid.
      const identity = (pid: number): number | string | null => (platform === 'win32' ? `ticks:${table[pid]}` : psStartTime(pid));
      const another = (pid: number): number | string => (platform === 'win32' ? 'ticks:1' : (psStartTime(pid) ?? 0) - 86_400_000);
      for (const pid of holders) writeFileSync(join(slotsDir, `.pause-${pid}`), JSON.stringify({ pid, ts: Date.now(), start: identity(pid) }), 'utf8');
      writeFileSync(join(slotsDir, `.pause-${recycledHolder}`), JSON.stringify({ pid: recycledHolder, ts: Date.now(), start: another(recycledHolder) }), 'utf8');
      for (const pid of live) writeFileSync(join(slotsDir, `slot-live-${pid}.json`), JSON.stringify({ pid, ts: Date.now(), start: identity(pid) }), 'utf8');
      writeFileSync(join(slotsDir, 'slot-recycled.json'), JSON.stringify({ pid: recycled, ts: Date.now(), start: another(recycled) }), 'utf8');
      const preload = simulatedHostPreload(join(dir, `batch-${platform}.cjs`), platform, 'all');
      const log = join(dir, `batch-${platform}-probe.log`);
      const bin = probeStandIn(join(dir, `batch-${platform}-bin`), platform, log, table);
      const judge = [
        'const fs = require("node:fs");',
        `require(${JSON.stringify(preload)});`,
        'const { pauseInForce, tryAcquireSlot } = require(process.argv[1]);',
        'const [, , dir, report, log, limit] = process.argv;',
        'const holders = pauseInForce(dir).map((h) => h.pid).sort((a, b) => a - b);',
        'fs.appendFileSync(log, "[]\\n");',
        'for (const name of fs.readdirSync(dir)) if (name.startsWith(".pause-")) fs.rmSync(dir + "/" + name);',
        'const taken = tryAcquireSlot(dir, Number(limit));',
        'fs.writeFileSync(report, JSON.stringify({ holders, taken }), "utf8");',
      ].join('\n');
      const report = join(dir, `batch-${platform}-report.json`);
      const judged = spawnSync(process.execPath, ['-e', judge, SLOTS_LIB, slotsDir, report, log, String(live.length + 1)], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, SystemRoot: bin }, timeout: 60000 });
      expect(judged.status, `the judge of the simulated host runs: ${judged.stderr}`).toBe(0);
      const outcome = JSON.parse(readFileSync(report, 'utf8')) as { holders: number[]; taken: string | null };
      expect(outcome.holders, 'the live holders hold the pause, the recycled one holds nothing').toEqual([...holders].sort((a, b) => a - b));
      expect(outcome.taken, 'the live slots leave one free slot once the recycled slot is gone').toBeTruthy();
      expect(existsSync(join(slotsDir, 'slot-recycled.json')), 'the slot of the recycled pid is removed').toBe(false);
      expect(slotFiles().filter((n) => n.startsWith('slot-live-')).length, 'every live slot stays').toBe(live.length);
      const calls = probeCalls(log);
      const split = calls.findIndex((pids) => pids.length === 0);
      const records = new Set([...live, recycled, ...holders, recycledHolder]);
      const asking = (part: number[][]): number[][] => part.filter((pids) => pids.some((pid) => records.has(pid)));
      const markerCalls = asking(calls.slice(0, split));
      const slotCalls = asking(calls.slice(split + 1));
      expect(markerCalls.length, `one probe for the markers of the pause scan, not one per marker: ${JSON.stringify(markerCalls)}`).toBe(1);
      expect([...markerCalls[0]].sort((a, b) => a - b), 'that probe names every identified marker').toEqual([...holders, recycledHolder].sort((a, b) => a - b));
      expect(slotCalls.length, `one probe for the slots of the take, not one per slot: ${JSON.stringify(slotCalls)}`).toBe(1);
      expect([...slotCalls[0]].sort((a, b) => a - b), 'that probe names every identified slot').toEqual([...live, recycled].sort((a, b) => a - b));
    });
  }

  it('holdSlots claims the pause at its start for regular takers and unmarks it at the release', () => {
    const holder = holdSlots(slotsDir, 2);
    let marker: { pid?: number } | null = null;
    try { marker = JSON.parse(readFileSync(join(slotsDir, `.pause-${process.pid}`), 'utf8')) as { pid?: number }; } catch { /* no marker */ }
    expect(marker?.pid, 'the holder claims the pause in its slot directory at the start').toBe(process.pid);
    expect(holder.take(), 'the holder itself still takes the free slots').toBe(true);
    expect(holder.release(), 'the release reports the taken slot').toBe(1);
    expect(markerFiles(), 'the marker goes with the release').toEqual([]);
  });
  it('retries a pause claim the directory refused at the start, and takes no slot until the marker stands', () => {
    // A stale directory at the predictable marker path: the claim of the start cannot be written, and a hold that
    // gave up on it degraded silently to the refill passes alone for the rest of the pause.
    mkdirSync(join(slotsDir, `.pause-${process.pid}`));
    const holder = holdSlots(slotsDir, 2);
    expect(() => holder.take(), 'no take while the claim fails, the holder says why').toThrow(/pause marker/);
    expect(slotFiles(), 'no slot of the holder is on the disk while the claim fails').toEqual([]);
    expect(pauseInForce(slotsDir), 'a directory at the marker path is no pause').toEqual([]);
    // Once the path clears, the next pass claims the pause and the hold begins: no silent one-shot.
    rmdirSync(join(slotsDir, `.pause-${process.pid}`));
    expect(holder.take(), 'the holder takes the slot after the late claim').toBe(true);
    expect(pauseInForce(slotsDir).map((h) => h.pid), 'the marker stands after the late claim').toEqual([process.pid]);
    expect(holder.release(), 'the release reports the held slot').toBe(1);
    expect(markerFiles(), 'the marker goes with the release').toEqual([]);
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

  // A taker that is killed inside its first take. `point` names where the child kills itself: 'write' is the first
  // write of the owner text (into the lock file itself where the lock is created empty first, into the private file
  // where it is published whole), 'before-link' and 'after-link' the two sides of the atomic publication of the lock.
  // A lock the dead taker leaves must never block the next taker for the lock lease.
  const KILLED_TAKER = [
    'const fs = require("node:fs");',
    'const [lib, dir, point] = process.argv.slice(1);',
    'const die = () => process.kill(process.pid, "SIGKILL");',
    'if (point === "write") { const real = fs.writeSync; fs.writeSync = function (fd, data, ...rest) { if (String(data).includes("token")) die(); return real.call(fs, fd, data, ...rest); }; }',
    'if (point === "before-link" || point === "after-link") { const real = fs.linkSync; fs.linkSync = function (...args) { if (point === "before-link") die(); const r = real.apply(fs, args); die(); return r; }; }',
    'require(lib).tryAcquireSlot(dir, 1);',
  ].join('\n');

  it.each(['write', 'before-link', 'after-link'])('a taker killed at %s leaves no lock that blocks the next taker', (point) => {
    const r = spawnSync(process.execPath, ['-e', KILLED_TAKER, SLOTS_LIB, slotsDir, point], { encoding: 'utf8', timeout: 30000 });
    expect(r.signal, `the child killed itself at ${point}: ${r.stderr}`).toBe('SIGKILL');
    // a lock of a dead owner is taken over by the first attempt that meets it, the slot by the next; an empty lock of the
    // gap would hold every attempt for the lock lease (LOCK_MAX_AGE_MS, 60 s)
    const taken = [1, 2, 3].map(() => tryAcquireSlot(slotsDir, 1)).find(Boolean);
    expect(taken, 'a slot is taken within three attempts after the kill').toBeTruthy();
  });

  it('the lock path is only ever created whole, by a link: never by an exclusive create that leaves an empty file for a moment', () => {
    const spy = [
      'const fs = require("node:fs");',
      'const calls = { lockCreates: 0, links: 0 };',
      'const realOpen = fs.openSync; fs.openSync = function (path, flags, ...rest) { if (String(path).endsWith("/.lock") && flags === "wx") calls.lockCreates += 1; return realOpen.call(fs, path, flags, ...rest); };',
      'const realLink = fs.linkSync; fs.linkSync = function (...args) { calls.links += 1; return realLink.apply(fs, args); };',
      'require(process.argv[1]).tryAcquireSlot(process.argv[2], 1);',
      'console.log(JSON.stringify(calls));',
    ].join('\n');
    const r = spawnSync(process.execPath, ['-e', spy, SLOTS_LIB, slotsDir], { encoding: 'utf8', timeout: 30000 });
    expect(JSON.parse(r.stdout), r.stderr).toEqual({ lockCreates: 0, links: 1 });
  });

  it.each(['EPERM', 'EISDIR'])('a file system without hard links (%s) takes the lock by exclusive create and leaves no private file behind', (code) => {
    const noLink = [
      'const fs = require("node:fs");',
      `fs.linkSync = () => { const e = new Error("${code}: simulated file system without hard links"); e.code = "${code}"; throw e; };`,
      'const file = require(process.argv[1]).tryAcquireSlot(process.argv[2], 1);',
      'console.log(JSON.stringify({ taken: Boolean(file) }));',
    ].join('\n');
    const r = spawnSync(process.execPath, ['-e', noLink, SLOTS_LIB, slotsDir], { encoding: 'utf8', timeout: 30000 });
    expect(JSON.parse(r.stdout), r.stderr).toEqual({ taken: true });
    expect(readdirSync(slotsDir).filter((n) => n.startsWith('.lock')), 'no lock and no private file stands').toEqual([]);
  });

  it('a private lock file that a kill left behind is removed once it is older than the lock lease, a fresh one stays', () => {
    const stale = join(slotsDir, '.lock-1-1-stale');
    const fresh = join(slotsDir, '.lock-2-2-fresh');
    writeFileSync(stale, '', 'utf8');
    writeFileSync(fresh, '', 'utf8');
    const old = new Date(Date.now() - 120_000);
    utimesSync(stale, old, old);
    expect(tryAcquireSlot(slotsDir, 1), 'the take works beside them').toBeTruthy();
    expect(existsSync(stale), 'the stale private file is gone').toBe(false);
    expect(existsSync(fresh), 'a fresh one may belong to a taker that is just publishing').toBe(true);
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

/** Poll until a file the child writes holds a complete JSON document (existence alone may race the flush). */
async function waitForJson<T>(path: string, ms = 10000, what = path): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as T;
    } catch {
      if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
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
      return files.length === 2 && files.every((n) => notOwnedBy(n, victim.pid));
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
    expect(markerFiles(), 'the pause markers are gone').toEqual([]);
    expect(holderOut).toMatch(/released 2 held provider session slot\(s\) \(SIGTERM received\)/);
  });
  it('ends with the masked configuration error when the limit is invalid, not with a raw failure', () => {
    // sessionLimit (an integer from 1 to 1024) is stricter than the profile schema (a minimum only): the check must
    // run in the handled initialization, so an over-limit value is a masked configuration error with status 2 and no
    // raw stack trace, and the guard can restart the holder on its later checks.
    const r = spawnSync(process.execPath, [HOLDER], { encoding: 'utf8', env: envOf({ OMC_PROVIDER_MAX_SESSIONS: '2000' }), timeout: 30000 });
    expect(r.status, `status 2: ${r.stderr.slice(0, 400)}`).toBe(2);
    expect(r.stderr).toMatch(/limits\.maxSessions must be an integer from 1 to 1024/);
    expect(r.stderr, 'no raw stack trace').not.toMatch(/\n {4}at /);
    expect(slotFiles(), 'the failed holder took no slot').toEqual([]);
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

// mkfifo makes the slot file that blocks a taker in the scan of the directory; without it the stall of the
// recheck test cannot be placed deterministically between the pause check and the slot write.
const HAS_MKFIFO = spawnSync('mkfifo', ['--version']).status === 0;

describe('provider-task start and overlapping holders', () => {
  it('refuses with exit 3 while a live pause stands even though no slot file fills the limit, and starts once it ends', async () => {
    const holder = sleeperPid();
    writeMarker(holder);
    // The start runs against a dead base url, a stub team command and a redirected omc state, so the refusal and
    // the start both stay inside the temporary directory: no executor, no omc call.
    const teamStub = join(dir, 'team-stub.sh');
    writeFileSync(teamStub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const startEnv = envOf({
      ANTHROPIC_BASE_URL: '',
      CLAUDE_PLUGIN_ROOT: '',
      OMC_PROVIDER: '',
      OMC_STATE_DIR: join(dir, 'omc-state'),
      OMC_PROVIDER_TASK_TEAM_BIN: teamStub,
    });
    const args = [PROVIDER_TASK, 'start', '--cwd', dir, 'a probe task of the paused pool'];
    const taskFiles = () => (existsSync(join(dir, 'tasks')) ? readdirSync(join(dir, 'tasks')).filter((n) => /^[0-9a-f]{8}\.json$/.test(n)) : []);
    const refused = spawnSync(process.execPath, args, { encoding: 'utf8', env: startEnv, timeout: 30000 });
    expect(refused.status, `the start refuses with exit 3: ${refused.stderr}`).toBe(3);
    expect(refused.stderr, 'the refusal names the pause').toMatch(/paused/);
    expect(taskFiles(), 'the refused start leaves no task state behind').toEqual([]);
    unlinkSync(join(slotsDir, `.pause-${holder}`));
    const started = spawnSync(process.execPath, args, { encoding: 'utf8', env: startEnv, timeout: 30000 });
    expect(started.status, `the start goes through without the pause: ${started.stderr}`).toBe(0);
    expect(started.stdout.trim(), 'the id of the started task').toMatch(/^[0-9a-f]{8}$/);
    expect(taskFiles(), 'the started task has its state file').toHaveLength(1);
  });

  it('the read-only start check does not count the slot of a recycled pid against the limit', () => {
    const recycled = sleeperPid();
    writeFileSync(join(slotsDir, 'slot-recycled.json'), JSON.stringify({ pid: recycled, ts: Date.now(), start: 1 }), 'utf8');
    const teamStub = join(dir, 'team-stub-recycled.sh');
    writeFileSync(teamStub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const startEnv = envOf({
      ANTHROPIC_BASE_URL: '',
      CLAUDE_PLUGIN_ROOT: '',
      OMC_PROVIDER: '',
      OMC_STATE_DIR: join(dir, 'omc-state'),
      OMC_PROVIDER_TASK_TEAM_BIN: teamStub,
      OMC_PROVIDER_MAX_SESSIONS: '1',
    });
    const args = [PROVIDER_TASK, 'start', '--cwd', dir, 'a probe task against a recycled slot'];
    const started = spawnSync(process.execPath, args, { encoding: 'utf8', env: startEnv, timeout: 30000 });
    expect(started.status, `the start goes through: ${started.stderr}`).toBe(0);
    expect(started.stdout.trim(), 'the id of the started task').toMatch(/^[0-9a-f]{8}$/);
  });

  it('the markers of two holders stand side by side, and the end of one leaves the pause of the other in force', async () => {
    const victim = tracked(spawn('sleep', ['30'], { stdio: 'ignore' }));
    writeSlot('slot-victim.json', victim.pid as number);
    const holderA = tracked(spawn(process.execPath, [HOLDER], { env: envOf(), stdio: ['pipe', 'pipe', 'pipe'] }));
    await waitFor(() => slotFiles().length === 2, 10000, 'holder A fills the pool');
    const markerOf = (pid: number) => markerFiles().find((n) => n === `.pause-${pid}`);
    await waitFor(() => markerOf(holderA.pid as number) !== undefined, 10000, 'holder A claims its marker');
    const holderB = tracked(spawn(process.execPath, [HOLDER], { env: envOf(), stdio: ['pipe', 'pipe', 'pipe'] }));
    await waitFor(() => markerFiles().length === 2, 10000, 'holder B claims its own marker beside the marker of A');
    holderB.kill('SIGTERM');
    await new Promise<void>((resolve) => holderB.on('close', () => resolve()));
    expect(markerOf(holderA.pid as number), 'the marker of holder A survives the end of holder B').toBeTruthy();
    expect(markerFiles(), 'only the marker of the holder that is still running stands').toHaveLength(1);
    // The pause of A is still in force: the capacity the ended session frees stays out of reach for a start.
    process.kill(victim.pid as number, 'SIGKILL');
    await waitFor(() => slotFiles().length === 2 && slotFiles().every((n) => notOwnedBy(n, victim.pid)), 10000, 'holder A takes the freed slot again');
    const starter = tracked(spawn(process.execPath, ['-e', STARTER, SLOTS_LIB], {
      env: envOf({ OMC_PROVIDER_SLOT_WAIT_MS: '1500' }), stdio: ['ignore', 'pipe', 'pipe'],
    }));
    const result = await new Promise<string>((resolve) => { starter.stdout!.on('data', (d: Buffer) => resolve(d.toString())); });
    expect(JSON.parse(result).ok, 'a start aborts while the pause of the surviving holder stands').toBe(false);
    expect(JSON.parse(result).reason).toMatch(/no free provider session slot/);
    holderA.stdin!.end();
    await new Promise<void>((resolve) => holderA.on('close', resolve));
    expect(markerFiles(), 'the markers end with the holders').toEqual([]);
    const started = spawnSync(process.execPath, ['-e', STARTER, SLOTS_LIB], { encoding: 'utf8', env: envOf(), timeout: 30000 });
    expect(JSON.parse(started.stdout).ok, 'a start succeeds when no holder is left').toBe(true);
  });

  it.skipIf(!HAS_MKFIFO)('a taker stalled in the scan writes no slot into a pause claimed after its pause check', async () => {
    const fifo = join(slotsDir, 'slot-stalled.json');
    expect(spawnSync('mkfifo', [fifo]).status, 'mkfifo makes the blocking slot file').toBe(0);
    const report = join(dir, 'stalled-report.json');
    const STALLER = [
      'const fs = require("node:fs");',
      'const { tryAcquireSlot } = require(process.argv[1]);',
      'const taken = tryAcquireSlot(process.argv[2], 2);',
      'fs.writeFileSync(process.argv[3], JSON.stringify({ taken }), "utf8");',
    ].join('\n');
    tracked(spawn(process.execPath, ['-e', STALLER, SLOTS_LIB, slotsDir, report], { stdio: 'ignore' }));
    // The staller takes the slot lock and blocks reading the fifo in the scan of the directory: its pause check
    // is already behind it while it still holds the lock.
    await waitFor(() => existsSync(join(slotsDir, '.lock')), 10000, 'the staller holds the slot lock');
    // A claim of the module publishes only under the lock (the parked-write test below pins that), so the marker
    // here is written the way a publisher that ignores the lock puts it there: the recheck must refuse the parked
    // taker whatever writer it obeyed.
    writeMarker(process.pid);
    expect(existsSync(join(slotsDir, `.pause-${process.pid}`)), 'the marker stands while the staller holds the lock').toBe(true);
    // The write into the fifo returns only when the staller opened it for reading, so the json arrives in the scan
    // that runs after the pause check of the staller; a staller that had already finished would hang the write.
    const dead = await reapedPid();
    const feed = spawnSync('sh', ['-c', 'printf "%s" "$1" > "$2"', 'sh', JSON.stringify({ pid: dead, ts: Date.now() }), fifo], { timeout: 15000 });
    expect(feed.status, 'the staller was blocked in the scan when the claim was published').toBe(0);
    const stalled = await waitForJson<{ taken: string | null }>(report, 10000, 'the staller reports its attempt');
    expect(stalled.taken, 'the slot write is refused: the pause was read again after the scan').toBeNull();
    expect(slotFiles(), 'no slot of the stalled taker is on the disk').toEqual([]);
    expect(existsSync(fifo), 'the blocking file went out with the scan of the staller (a dead owner)').toBe(false);
  });
  it.skipIf(!HAS_MKFIFO)('a claim published while a taker holds the lock survives the cleanup of that taker, and only dead or too old markers go', async () => {
    // The slot fifo parks the staller between its pause reads, so the claim and the markers that must not survive
    // appear after its first pause read and before its recheck: the recheck judges every marker on its own freshly
    // read content, so the live claim survives that read and refuses the taker, while the marker of a dead holder
    // and the one past the age limit are unlinked by the same read.
    const fifo = join(slotsDir, 'slot-stalled.json');
    expect(spawnSync('mkfifo', [fifo]).status, 'mkfifo makes the blocking slot file').toBe(0);
    const report = join(dir, 'stalled-report.json');
    const STALLER = [
      'const fs = require("node:fs");',
      'const { tryAcquireSlot } = require(process.argv[1]);',
      'const taken = tryAcquireSlot(process.argv[2], 2);',
      'fs.writeFileSync(process.argv[3], JSON.stringify({ taken }), "utf8");',
    ].join('\n');
    tracked(spawn(process.execPath, ['-e', STALLER, SLOTS_LIB, slotsDir, report], { stdio: 'ignore' }));
    await waitFor(() => existsSync(join(slotsDir, '.lock')), 10000, 'the staller holds the slot lock');
    // The claim marker is written while the staller holds the lock, the way a publisher between the reads of the
    // staller puts it there; a claim of the module itself publishes only under the lock (the parked-write test
    // below pins that).
    writeMarker(process.pid);
    expect(existsSync(join(slotsDir, `.pause-${process.pid}`)), 'the claim was published while the staller held the lock').toBe(true);
    // Live by pid but past the age limit: only the age half of the cleanup must remove it.
    const aged = tracked(spawn('sleep', ['30'], { stdio: 'ignore' }));
    writeFileSync(join(slotsDir, '.pause-old'), JSON.stringify({ pid: aged.pid as number, ts: Date.now() - SLOT_MAX_AGE_MS - 60_000 }), 'utf8');
    // A marker of a holder that is gone: the identity half of the cleanup must remove it.
    const dead = await reapedPid();
    writeFileSync(join(slotsDir, '.pause-dead'), JSON.stringify({ pid: dead, ts: Date.now() }), 'utf8');
    // The feed returns only when the staller opened the fifo for reading; a staller that had already finished
    // would hang the feed into a loud timeout.
    const feed = spawnSync('sh', ['-c', 'printf "%s" "$1" > "$2"', 'sh', 'x', fifo], { timeout: 15000 });
    expect(feed.status, 'the staller was blocked in the slot scan while the markers appeared').toBe(0);
    const stalled = await waitForJson<{ taken: string | null }>(report, 10000, 'the staller reports its attempt');
    expect(markerFiles(), 'the live claim survived the read of the staller').toEqual([`.pause-${process.pid}`]);
    expect(stalled.taken, 'the taker still writes no slot: the claim the recheck read refuses it').toBeNull();
    expect(slotFiles(), 'no slot of the stalled taker is on the disk').toEqual([]);
    expect(existsSync(fifo), 'the blocking slot file went out with the scan of the staller (not JSON)').toBe(false);
    expect(existsSync(join(slotsDir, '.pause-old')), 'the marker past the age limit is cleaned up').toBe(false);
    expect(existsSync(join(slotsDir, '.pause-dead')), 'the marker of a dead holder is cleaned up').toBe(false);
  });
  it.skipIf(!HAS_MKFIFO)('a claim publishes nothing while a taker sits parked at its slot write inside its critical section', async () => {
    // The taker here is parked between its pause recheck and its slot write (a preload blocks the write on a fifo)
    // while it still holds the lock: a claim published without the lock at this point let the resuming taker write
    // its slot into the pause that already stood, and the slot stayed counted until the session ended. The claim
    // of this process must come back empty handed there and land first once the critical section is closed.
    const fifo = join(dir, 'write-park.fifo');
    expect(spawnSync('mkfifo', [fifo]).status, 'mkfifo makes the parking fifo').toBe(0);
    const atWrite = join(dir, 'at-slot-write.json');
    const report = join(dir, 'parked-report.json');
    const PARKED = [
      'const fs = require("node:fs");',
      'const realWriteFileSync = fs.writeFileSync;',
      'const realReadFileSync = fs.readFileSync;',
      'let parked = false;',
      'fs.writeFileSync = function (path, ...rest) {',
      '  if (!parked && typeof path === "string" && /slot-[^/]*[.]json$/.test(path)) {',
      '    parked = true;',
      '    realWriteFileSync(process.argv[4], "{}");',
      '    realReadFileSync(process.argv[5]);',
      '  }',
      '  return realWriteFileSync.call(fs, path, ...rest);',
      '};',
      'const { tryAcquireSlot } = require(process.argv[1]);',
      'const taken = tryAcquireSlot(process.argv[2], 2);',
      'realWriteFileSync(process.argv[3], JSON.stringify({ taken }));',
    ].join('\n');
    tracked(spawn(process.execPath, ['-e', PARKED, SLOTS_LIB, slotsDir, report, atWrite, fifo], { stdio: 'ignore' }));
    await waitFor(() => existsSync(join(slotsDir, '.lock')), 10000, 'the parked taker holds the slot lock');
    await waitFor(() => existsSync(atWrite), 10000, 'the taker reached its slot write inside its critical section');
    // The claim finds the lock of the parked taker: it must publish nothing, so the resuming taker cannot write
    // its slot into a pause that stands.
    expect(claimPause(slotsDir), 'the claim fails while the critical section of the taker is open').toBe(false);
    expect(existsSync(join(slotsDir, `.pause-${process.pid}`)), 'no marker was published inside the critical section of the taker').toBe(false);
    // The take completes before any claim stands: the feed releases the parked write and with it the lock.
    spawnSync('sh', ['-c', 'printf x > "$1"', 'sh', fifo], { timeout: 15000 });
    const parkedTake = await waitForJson<{ taken: string | null }>(report, 10000, 'the parked taker reports its take');
    expect(parkedTake.taken, 'the take of the parked taker completed before the claim landed').toBeTruthy();
    // The claim lands first once the critical section is closed, and the standing pause keeps a fresh taker out
    // beside the slot the first taker kept.
    expect(claimPause(slotsDir), 'the claim lands once the critical section is closed').toBe(true);
    expect(markerFiles(), 'exactly the marker of this holder stands').toEqual([`.pause-${process.pid}`]);
    const FRESH = [
      'const fs = require("node:fs");',
      'const { tryAcquireSlot } = require(process.argv[1]);',
      'const taken = tryAcquireSlot(process.argv[2], 2);',
      'fs.writeFileSync(process.argv[3], JSON.stringify({ taken }), "utf8");',
    ].join('\n');
    const refuseReport = join(dir, 'refused-report.json');
    tracked(spawn(process.execPath, ['-e', FRESH, SLOTS_LIB, slotsDir, refuseReport], { stdio: 'ignore' }));
    const refused = await waitForJson<{ taken: string | null }>(refuseReport, 10000, 'the fresh taker reports its attempt');
    expect(refused.taken, 'the standing pause keeps the fresh taker out').toBeNull();
  });
  it.skipIf(!HAS_MKFIFO)('the set a pause read returns names a claim published while the read ran', async () => {
    // The fifo parks the reader inside its first pass; the writer that feeds it publishes the claim first, so the
    // claim lands after the pass that listed the markers and before the pass whose set the read returns. The read
    // must name the claim, or a taker passes its recheck on a pre-cleanup snapshot and writes a slot into a live
    // pause. The writer opens the fifo for writing first (it blocks until the reader opened it), then writes the
    // claim, then feeds, so the claim is always inside the read. Both markers name live holders, so neither pass
    // removes the fifo and both passes read it.
    const fifo = join(slotsDir, '.pause-blocker');
    expect(spawnSync('mkfifo', [fifo]).status, 'mkfifo makes the blocking marker file').toBe(0);
    const holder = tracked(spawn('sleep', ['30'], { stdio: 'ignore' }));
    const claimer = tracked(spawn('sleep', ['30'], { stdio: 'ignore' }));
    const payload = JSON.stringify({ pid: holder.pid as number, ts: Date.now() });
    const claimPath = join(slotsDir, `.pause-${claimer.pid as number}`);
    const claimPayload = JSON.stringify({ pid: claimer.pid as number, ts: Date.now() });
    const report = join(dir, 'pause-read-report.json');
    const READER = [
      'const fs = require("node:fs");',
      'const { readPause } = require(process.argv[1]);',
      'const holders = readPause(process.argv[2]);',
      'fs.writeFileSync(process.argv[3], JSON.stringify(holders.map((h) => h.pid)), "utf8");',
    ].join('\n');
    const reader = tracked(spawn(process.execPath, ['-e', READER, SLOTS_LIB, slotsDir, report], { stdio: 'ignore' }));
    // The reader must reach the fifo and park there; a reader that exits at once means the pause read it needs is
    // not available (readPause internal), and no feed could ever pair with it.
    const readerExited = new Promise<boolean>((resolve) => { reader.on('exit', () => resolve(true)); });
    const parked = await Promise.race([readerExited, new Promise((resolve) => { setTimeout(() => resolve(false), 5000); })]);
    expect(parked, 'the reader stays parked inside its pause read').toBe(false);
    // First feed: blocks until the reader opened the fifo in its first pass, writes the claim while it is parked
    // there, then hands the reader the live payload.
    const claimAndFeed = spawnSync('sh', [
      '-c',
      'exec 3>"$1"; printf "%s" "$2" > "$3"; printf "%s" "$4" >&3; exec 3>&-',
      'sh', fifo, claimPayload, claimPath, payload,
    ], { timeout: 30000 });
    expect(claimAndFeed.status, `the claim landed while the reader was parked in its first pass: ${claimAndFeed.stderr}`).toBe(0);
    expect(existsSync(claimPath), 'the claim was published during the read').toBe(true);
    // Second feed: blocks until the reader opened the fifo again (its last pass), then hands it the payload.
    const feedLast = spawnSync('sh', ['-c', 'exec 3>"$1"; printf "%s" "$2" >&3; exec 3>&-', 'sh', fifo, payload], { timeout: 30000 });
    expect(feedLast.status, 'the last pass of the read was still reading the markers while the claim stood').toBe(0);
    const returned = await waitForJson<number[]>(report, 10000, 'the reader reports the set it returned');
    expect(returned, 'the returned set names the holder of the fifo and the claim published during the read')
      .toEqual(expect.arrayContaining([holder.pid as number, claimer.pid as number]));
  });
  it('the Windows identity probe runs the system PowerShell by its absolute path, so a powershell planted in the cwd cannot run', () => {
    // The probe is reached on win32 only when no procfs answers; a pid past pid_max has no /proc entry, so the probe runs.
    const script = [
      "Object.defineProperty(process, 'platform', { value: 'win32' });",
      "const cp = require('node:child_process');",
      'const calls = [];',
      "cp.spawnSync = (cmd) => { calls.push(cmd); return { status: 0, stdout: '' }; };",
      `const { startIdentities } = require(${JSON.stringify(SLOTS_LIB)});`,
      'startIdentities([2000000000]);',
      'process.stdout.write(JSON.stringify(calls));',
    ].join('\n');
    const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 10000 });
    expect(res.status, res.stderr).toBe(0);
    const calls = JSON.parse(res.stdout) as string[];
    expect(calls, 'one probe for the one pid').toHaveLength(1);
    expect(win32.isAbsolute(calls[0]), `the probe is an absolute path, not the bare name: ${calls[0]}`).toBe(true);
    expect(calls[0].toLowerCase(), 'the probe is the PowerShell executable').toMatch(/[\\/]powershell\.exe$/);
  });
  it('the read-only start check judges a slot identified by the platform probe by that identity', () => {
    // A slot file of a host without procfs carries a platform identity (ps on macOS); the start check must read it
    // with the same reader as the slot module, or it miscounts the pool on that host in both directions.
    const holder = tracked(spawn('sleep', ['30'], { stdio: 'ignore' }));
    const start = psStartTime(holder.pid as number);
    expect(start, 'ps answers for the live holder').toBeTruthy();
    writeFileSync(join(slotsDir, 'slot-probe.json'), JSON.stringify({ pid: holder.pid, ts: Date.now(), start }), 'utf8');
    const teamStub = join(dir, 'team-stub-probe.sh');
    writeFileSync(teamStub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const preload = noProcfsDarwinPreload(join(dir, 'no-procfs-darwin-start-check.cjs'));
    const startEnv = envOf({
      ANTHROPIC_BASE_URL: '',
      CLAUDE_PLUGIN_ROOT: '',
      OMC_PROVIDER: '',
      OMC_STATE_DIR: join(dir, 'omc-state'),
      OMC_PROVIDER_TASK_TEAM_BIN: teamStub,
      OMC_PROVIDER_MAX_SESSIONS: '1',
      NODE_OPTIONS: `--require ${preload}`,
    });
    const args = [PROVIDER_TASK, 'start', '--cwd', dir, 'a probe task against a platform-identified slot'];
    const refused = spawnSync(process.execPath, args, { encoding: 'utf8', env: startEnv, timeout: 30000 });
    expect(refused.status, `the start refuses with exit 3: ${refused.stderr}`).toBe(3);
    expect(refused.stderr, 'the refusal names the pool, not the pause').toMatch(/no free provider session slot/);
    // The identity of another life of the pid: the slot frees the capacity again and the start goes through. The
    // stored value is the real identity minus a day, so it differs from every live process by far more than the
    // second resolution of the probe.
    writeFileSync(join(slotsDir, 'slot-probe.json'), JSON.stringify({ pid: holder.pid, ts: Date.now(), start: (psStartTime(holder.pid as number) ?? 0) - 86_400_000 }), 'utf8');
    const started = spawnSync(process.execPath, args, { encoding: 'utf8', env: startEnv, timeout: 30000 });
    expect(started.status, `the start goes through past the recycled slot: ${started.stderr}`).toBe(0);
    expect(started.stdout.trim(), 'the id of the started task').toMatch(/^[0-9a-f]{8}$/);
  });
  it('the read-only start check counts a slot past the age limit whose owner still lives in the life it names', () => {
    // The free-slot check of start judges the slot files by the same rules as the slot module: the slot of a
    // session that outlives the age limit while it lives (a pool held by a holder of a weekly pause of weeks)
    // must not free the capacity in the read-only check either.
    const owner = sleeperPid();
    writeFileSync(join(slotsDir, 'slot-aged-live.json'), JSON.stringify({ pid: owner, ts: Date.now() - SLOT_MAX_AGE_MS - 60_000, start: startIdentityOf(owner) }), 'utf8');
    const teamStub = join(dir, 'team-stub-aged-live.sh');
    writeFileSync(teamStub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const startEnv = envOf({
      ANTHROPIC_BASE_URL: '',
      CLAUDE_PLUGIN_ROOT: '',
      OMC_PROVIDER: '',
      OMC_STATE_DIR: join(dir, 'omc-state'),
      OMC_PROVIDER_TASK_TEAM_BIN: teamStub,
      OMC_PROVIDER_MAX_SESSIONS: '1',
    });
    const args = [PROVIDER_TASK, 'start', '--cwd', dir, 'a probe task against the slot of a long living session'];
    const refused = spawnSync(process.execPath, args, { encoding: 'utf8', env: startEnv, timeout: 30000 });
    expect(refused.status, `the start refuses with exit 3: ${refused.stderr}`).toBe(3);
    expect(refused.stderr, 'the refusal names the pool, not the pause').toMatch(/no free provider session slot/);
  });
});
