// Behaviour of scripts/lib/keep-awake.mjs and its holder scripts/keep-awake-holder.mjs: a session lease keeps one OS sleep
// inhibitor running, the holder and the inhibitor end once no lease is live, a killed holder releases the inhibitor, and a
// missing inhibitor is reported once. The inhibitor is a fake `systemd-inhibit` on PATH that records its argv and runs its last
// argument, so nothing touches the real power state. The process tests run on Linux only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deliverSystemMessage,
  ensureHolder,
  graceLease,
  hasLiveLease,
  inhibitorCommand,
  keepAwakePlatform,
  releaseLease,
  touchLease,
} from '../../scripts/lib/keep-awake.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

// Not on WSL: the holder there runs the real powershell.exe (keep-awake-wsl.test.ts covers WSL with a fake).
const LINUX = process.platform === 'linux' && keepAwakePlatform() === 'linux';
const ORIGINAL_PATH = process.env.PATH ?? '';
const ORIGINAL_ENV = { ...process.env };

let base: string;
let configDir: string;
let binDir: string;

function leaseDir(): string {
  return join(configDir, '.omc', 'keep-awake');
}

function writeLease(sessionId: string, until: number): void {
  mkdirSync(leaseDir(), { recursive: true });
  writeFileSync(join(leaseDir(), `${sessionId}.json`), JSON.stringify({ until }));
}

/** Removes the state files of the leases and of the holder, keeping the directory for a holder that is still running. */
function removeLeaseFiles(): void {
  if (!existsSync(leaseDir())) return;
  for (const name of readdirSync(leaseDir())) rmSync(join(leaseDir(), name), { recursive: true, force: true });
}

function readUntil(sessionId: string): number {
  return JSON.parse(readFileSync(join(leaseDir(), `${sessionId}.json`), 'utf8')).until;
}

function holderPid(): number {
  try {
    return Number(JSON.parse(readFileSync(join(leaseDir(), 'holder.json'), 'utf8')).pid);
  } catch {
    return 0;
  }
}

/** True while the process exists and is not a zombie (an unreaped child that has already exited). */
function alive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat[stat.lastIndexOf(')') + 2] !== 'Z';
  } catch (error) {
    // No /proc outside Linux: the kill probe above already showed that the process exists.
    if (process.platform !== 'linux') return true;
    // On Linux a missing entry means the process was reaped after the kill probe. Any other read error proves nothing about the process.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return false;
    throw error;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls `check` every 50 ms until it holds or `ms` have passed. */
async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

/** Puts a fake `systemd-inhibit` first on PATH; it records its argv and pid (and appends each pid to `spawns`), then runs its last argument. */
function fakeInhibitor(): { log: string; pidFile: string; spawns: string } {
  const log = join(base, 'inhibit-argv.txt');
  const pidFile = join(base, 'inhibit-pid.txt');
  const spawns = join(base, 'inhibit-spawns.txt');
  const path = join(binDir, 'systemd-inhibit');
  writeFileSync(path, [
    '#!/bin/sh',
    `printf '%s\\n' "$@" > "${log}"`,
    `echo $$ > "${pidFile}"`,
    `echo $$ >> "${spawns}"`,
    'for last in "$@"; do :; done',
    'exec sh -c "$last"',
    '',
  ].join('\n'));
  chmodSync(path, 0o755);
  process.env.PATH = `${binDir}${delimiter}${ORIGINAL_PATH}`;
  return { log, pidFile, spawns };
}

/** Puts a fake `systemd-inhibit` first on PATH that records its pid and exits at once with a failure. */
function failingInhibitor(): { spawns: string } {
  const spawns = join(base, 'inhibit-spawns.txt');
  const path = join(binDir, 'systemd-inhibit');
  writeFileSync(path, ['#!/bin/sh', `echo $$ >> "${spawns}"`, 'exit 1', ''].join('\n'));
  chmodSync(path, 0o755);
  process.env.PATH = `${binDir}${delimiter}${ORIGINAL_PATH}`;
  return { spawns };
}

/** Pids of the inhibitors started so far, one per holder that ran one. */
function inhibitorSpawns(spawns: string): number[] {
  return existsSync(spawns) ? readFileSync(spawns, 'utf8').trim().split('\n').map(Number) : [];
}

/** Runs a hook script with the session JSON on stdin; the environment is the test's, with keep-awake switched by the caller. */
function runHook(script: string, input: Record<string, unknown>): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: configDir };
  delete env.OMC_STATE_DIR;
  const result = spawnSync(process.execPath, [join(ROOT, 'scripts', script)], {
    input: JSON.stringify(input),
    cwd: base,
    encoding: 'utf8',
    env,
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** The hooks that extend a lease, each with the event fields it reads from stdin. */
const LEASE_HOOKS: Array<[string, Record<string, unknown>]> = [
  ['pre-tool-enforcer.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo ok' } }],
  ['keyword-detector.mjs', { hook_event_name: 'UserPromptSubmit', prompt: 'hello' }],
  ['context-guard-stop.mjs', { hook_event_name: 'Stop' }],
];

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'keep-awake-'));
  configDir = join(base, 'config');
  binDir = join(base, 'bin');
  mkdirSync(binDir, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = configDir;
  process.env.OMC_KEEP_AWAKE = '1';
  process.env.OMC_KEEP_AWAKE_POLL_MS = '100';
});

afterEach(async () => {
  const pid = holderPid();
  // Removing the leases lets the holder end on its next poll; a holder that does not end is killed. The directory is removed only
  // after the holder has ended: a holder that still runs writes its lock files into it, and rmSync would fail with ENOTEMPTY.
  removeLeaseFiles();
  if (!(await until(() => !alive(pid), 5000)) && alive(pid)) {
    process.kill(pid, 'SIGKILL');
    await until(() => !alive(pid), 2000);
  }
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  Object.assign(process.env, ORIGINAL_ENV);
  rmSync(base, { recursive: true, force: true });
});

describe('inhibitorCommand', () => {
  it('builds the argv of each platform around the holder pid and returns null elsewhere', () => {
    expect(inhibitorCommand('darwin', 4242)).toEqual(['caffeinate', '-i', '-w', '4242']);
    expect(inhibitorCommand('linux', 4242)).toEqual([
      'systemd-inhibit',
      '--what=sleep',
      '--who=OMC',
      '--why=OMC session busy',
      '--mode=block',
      'sh',
      '-c',
      'while kill -0 4242; do sleep 5; done',
    ]);
    const windows = inhibitorCommand('win32', 4242) ?? [];
    expect(windows[0]).toBe('powershell');
    const script = windows[windows.length - 1];
    // A failing call (it returns 0) must end the script with a non-zero exit, so the holder records it in failed.json.
    expect(script.startsWith("$ErrorActionPreference = 'Stop'; ")).toBe(true);
    expect(script).toContain('SetThreadExecutionState([uint32]2147483649)');
    expect(script).toContain('SetThreadExecutionState([uint32]2147483649) -eq 0) { exit 1 }');
    // The bare hex literal is Int32 in Windows PowerShell and does not convert to the uint parameter.
    expect(script).not.toMatch(/0x[0-9a-f]/i);
    expect(script).toContain('Wait-Process -Id 4242');
    expect(inhibitorCommand('freebsd', 4242)).toBeNull();
  });
});

describe('keep-awake: nothing happens without OMC_KEEP_AWAKE=1', () => {
  it('writes no lease, starts no holder and reports nothing', () => {
    delete process.env.OMC_KEEP_AWAKE;
    fakeInhibitor();
    expect(touchLease('s1', 900)).toBeNull();
    expect(graceLease('s1', 90)).toBeNull();
    expect(existsSync(leaseDir())).toBe(false);
  });
});

describe.skipIf(!LINUX)('keep-awake holder (Linux, fake systemd-inhibit)', () => {
  it('a touched lease starts a holder that runs the inhibitor with the sleep and block options', async () => {
    const fake = fakeInhibitor();
    expect(touchLease('s1', 900)).toBeNull();
    const remaining = readUntil('s1') - Date.now();
    expect(remaining).toBeGreaterThan(889_000);
    expect(remaining).toBeLessThanOrEqual(900_000);
    expect(await until(() => existsSync(fake.log), 5000)).toBe(true);
    expect(alive(holderPid())).toBe(true);
    const argv = readFileSync(fake.log, 'utf8').split('\n');
    expect(argv).toContain('--what=sleep');
    expect(argv).toContain('--mode=block');
  });

  it('the holder and the inhibitor end once the lease has run out', async () => {
    const fake = fakeInhibitor();
    // Keep the lease long enough that the detached holder starts the inhibitor
    // even on a loaded machine, then shorten it to test the lease running out.
    writeLease('s1', Date.now() + 10_000);
    expect(ensureHolder()).toBeNull();
    const pid = holderPid();
    expect(alive(pid)).toBe(true);
    expect(await until(() => existsSync(fake.pidFile), 5000)).toBe(true);
    const inhibitorPid = Number(readFileSync(fake.pidFile, 'utf8'));
    writeLease('s1', Date.now() + 100);
    expect(await until(() => !alive(pid) && !alive(inhibitorPid), 3000)).toBe(true);
    expect(existsSync(join(leaseDir(), 'holder.json'))).toBe(false);
  });

  it('the holder keeps running until the later of two leases has run out', async () => {
    fakeInhibitor();
    writeLease('s1', Date.now() + 1000);
    writeLease('s2', Date.now() + 3000);
    expect(ensureHolder()).toBeNull();
    const pid = holderPid();
    await sleep(2000);
    expect(alive(pid)).toBe(true);
    expect(await until(() => !alive(pid), 4000)).toBe(true);
  });

  it('a killed holder releases the inhibitor within a few seconds', async () => {
    const fake = fakeInhibitor();
    expect(touchLease('s1', 900)).toBeNull();
    expect(await until(() => existsSync(fake.pidFile), 5000)).toBe(true);
    const inhibitorPid = Number(readFileSync(fake.pidFile, 'utf8'));
    const pid = holderPid();
    expect(pid).toBeGreaterThan(0);
    process.kill(pid, 'SIGKILL');
    expect(await until(() => !alive(inhibitorPid), 8000)).toBe(true);
  });

  it('a second touch within the margin does not rewrite the lease', async () => {
    fakeInhibitor();
    expect(touchLease('s1', 900)).toBeNull();
    const file = join(leaseDir(), 's1.json');
    const first = statSync(file).mtimeMs;
    await sleep(1000);
    expect(touchLease('s1', 900)).toBeNull();
    expect(statSync(file).mtimeMs).toBe(first);
  });

  it('releaseLease removes the lease of its session', async () => {
    fakeInhibitor();
    expect(touchLease('s1', 900)).toBeNull();
    // The holder removes its record before it exits, so the pid is read while the record exists.
    const pid = holderPid();
    expect(pid).toBeGreaterThan(0);
    releaseLease('s1');
    expect(existsSync(join(leaseDir(), 's1.json'))).toBe(false);
    expect(await until(() => !alive(pid), 5000)).toBe(true);
  });

  it('graceLease sets the lease to the grace period and shortens a longer one', async () => {
    fakeInhibitor();
    writeLease('s1', Date.now() + 10_000_000);
    const before = Date.now();
    expect(graceLease('s1', 90)).toBeNull();
    expect(readUntil('s1')).toBeGreaterThanOrEqual(before + 90_000);
    expect(readUntil('s1')).toBeLessThanOrEqual(Date.now() + 90_000);
  });

  it('the holder runs in the keep-awake state directory, not in the directory of the hook', () => {
    fakeInhibitor();
    expect(touchLease('s1', 900)).toBeNull();
    const pid = holderPid();
    expect(pid).toBeGreaterThan(0);
    expect(readlinkSync(`/proc/${pid}/cwd`)).toBe(realpathSync(leaseDir()));
  });

  it('a relative CLAUDE_CONFIG_DIR gives the holder the absolute state directory, so it runs the inhibitor', async () => {
    const fake = fakeInhibitor();
    process.env.CLAUDE_CONFIG_DIR = relative(process.cwd(), configDir);
    expect(touchLease('s1', 900)).toBeNull();
    expect(await until(() => inhibitorSpawns(fake.spawns).length === 1, 5000)).toBe(true);
    expect(readlinkSync(`/proc/${holderPid()}/cwd`)).toBe(realpathSync(leaseDir()));
  });

  it('a missing inhibitor is reported once and starts no holder', () => {
    const empty = join(base, 'empty');
    mkdirSync(empty, { recursive: true });
    process.env.PATH = empty;
    const first = touchLease('s1', 900);
    expect(first).toContain('systemd-inhibit');
    expect(touchLease('s1', 900)).toBeNull();
    expect(existsSync(join(leaseDir(), 'holder.json'))).toBe(false);
    expect(existsSync(join(leaseDir(), 'unavailable.json'))).toBe(true);
  });

  it.each(LEASE_HOOKS)('%s carries the missing-inhibitor notice in its JSON output once', (script, fields) => {
    const empty = join(base, 'empty');
    mkdirSync(empty, { recursive: true });
    process.env.PATH = empty;
    const input = { ...fields, session_id: `notice-${script}`, cwd: base };
    const first = runHook(script, input);
    expect(first.status).toBe(0);
    expect(JSON.parse(first.stdout).systemMessage).toContain('OMC KEEP AWAKE');
    expect(JSON.parse(first.stdout).systemMessage).toContain('systemd-inhibit');
    const second = runHook(script, input);
    expect(second.status).toBe(0);
    expect(JSON.parse(second.stdout).systemMessage).toBeUndefined();
  });

  it('repeated touches reuse the live holder and start one inhibitor', async () => {
    const fake = fakeInhibitor();
    expect(touchLease('s1', 900)).toBeNull();
    expect(await until(() => inhibitorSpawns(fake.spawns).length === 1, 5000)).toBe(true);
    const pid = holderPid();
    expect(pid).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(join(leaseDir(), 'holder.json'), 'utf8')).start).toEqual(expect.any(String));
    await sleep(300);
    expect(touchLease('s1', 900)).toBeNull();
    expect(touchLease('s2', 900)).toBeNull();
    expect(ensureHolder()).toBeNull();
    expect(holderPid()).toBe(pid);
    await sleep(300);
    expect(inhibitorSpawns(fake.spawns)).toHaveLength(1);
  });

  it('a killed holder is replaced by a new live holder on the next touch', async () => {
    const fake = fakeInhibitor();
    expect(touchLease('s1', 900)).toBeNull();
    expect(await until(() => inhibitorSpawns(fake.spawns).length === 1, 5000)).toBe(true);
    const old = holderPid();
    process.kill(old, 'SIGKILL');
    expect(await until(() => !alive(old), 5000)).toBe(true);
    expect(touchLease('s1', 900)).toBeNull();
    const fresh = holderPid();
    expect(fresh).not.toBe(old);
    expect(alive(fresh)).toBe(true);
    expect(await until(() => inhibitorSpawns(fake.spawns).length === 2, 5000)).toBe(true);
  });

  it('a holder record whose pid belongs to an unrelated live process is replaced', async () => {
    fakeInhibitor();
    const unrelated = spawn('sleep', ['30']);
    try {
      const unrelatedPid = unrelated.pid ?? 0;
      expect(alive(unrelatedPid)).toBe(true);
      mkdirSync(leaseDir(), { recursive: true });
      const record = join(leaseDir(), 'holder.json');
      writeFileSync(record, JSON.stringify({ pid: unrelatedPid, start: 'not-its-start' }));
      // A record that has not been refreshed for a while (as after a reboot) is probed, not trusted.
      const aged = new Date(Date.now() - 60_000);
      utimesSync(record, aged, aged);
      expect(touchLease('s1', 900)).toBeNull();
      const pid = holderPid();
      expect(pid).not.toBe(unrelatedPid);
      expect(alive(pid)).toBe(true);
      expect(alive(unrelatedPid)).toBe(true);
    } finally {
      unrelated.kill('SIGKILL');
    }
  });

  it('a fresh holder record keeps the live holder without re-reading its start identity', async () => {
    const fake = fakeInhibitor();
    expect(touchLease('s1', 900)).toBeNull();
    expect(await until(() => inhibitorSpawns(fake.spawns).length === 1, 5000)).toBe(true);
    const pid = holderPid();
    // The holder beats this record on every poll, so a fresh record with a live pid is trusted on the hot path.
    writeFileSync(join(leaseDir(), 'holder.json'), JSON.stringify({ pid, start: 'not-its-start' }));
    expect(touchLease('s1', 900)).toBeNull();
    expect(touchLease('s2', 900)).toBeNull();
    expect(holderPid()).toBe(pid);
    expect(inhibitorSpawns(fake.spawns)).toHaveLength(1);
  });

  it('a fresh holder record of a dead process is replaced at once', async () => {
    const fake = fakeInhibitor();
    const dead = spawnSync(process.execPath, ['-e', '']).pid ?? 0;
    expect(dead).toBeGreaterThan(0);
    mkdirSync(leaseDir(), { recursive: true });
    writeFileSync(join(leaseDir(), 'holder.json'), JSON.stringify({ pid: dead, start: null }));
    expect(touchLease('s1', 900)).toBeNull();
    const pid = holderPid();
    expect(pid).not.toBe(dead);
    expect(alive(pid)).toBe(true);
    expect(await until(() => inhibitorSpawns(fake.spawns).length === 1, 5000)).toBe(true);
  });

  it('an inhibitor that exits at once ends its holder, is reported once and is not retried before the back-off', async () => {
    const fake = failingInhibitor();
    expect(touchLease('s1', 900)).toBeNull();
    const pid = holderPid();
    expect(pid).toBeGreaterThan(0);
    expect(await until(() => !alive(pid), 5000)).toBe(true);
    expect(existsSync(join(leaseDir(), 'holder.json'))).toBe(false);
    expect(existsSync(join(leaseDir(), 'failed.json'))).toBe(true);
    const notice = touchLease('s1', 900);
    expect(notice).toContain('OMC KEEP AWAKE');
    expect(notice).toContain('systemd-inhibit');
    expect(touchLease('s1', 900)).toBeNull();
    expect(inhibitorSpawns(fake.spawns)).toHaveLength(1);
  });

  it('a failed inhibitor is tried again once its back-off has passed', async () => {
    const fake = failingInhibitor();
    mkdirSync(leaseDir(), { recursive: true });
    writeFileSync(join(leaseDir(), 'failed.json'), JSON.stringify({ command: 'systemd-inhibit', at: Date.now() - 11 * 60_000, notified: true }));
    expect(touchLease('s1', 900)).toBeNull();
    // The holder removes its record before it exits, so the pid is read while the record exists.
    const pid = holderPid();
    expect(pid).toBeGreaterThan(0);
    expect(await until(() => inhibitorSpawns(fake.spawns).length === 1, 5000)).toBe(true);
    expect(await until(() => existsSync(join(leaseDir(), 'failed.json')) && JSON.parse(readFileSync(join(leaseDir(), 'failed.json'), 'utf8')).at > Date.now() - 60_000, 5000)).toBe(true);
    expect(await until(() => !alive(pid), 5000)).toBe(true);
  });

  it('a signalled holder removes its record and ends with its inhibitor', async () => {
    const fake = fakeInhibitor();
    expect(touchLease('s1', 900)).toBeNull();
    expect(await until(() => inhibitorSpawns(fake.spawns).length === 1, 5000)).toBe(true);
    const pid = holderPid();
    const [inhibitorPid] = inhibitorSpawns(fake.spawns);
    process.kill(pid, 'SIGTERM');
    expect(await until(() => !alive(pid) && !alive(inhibitorPid), 5000)).toBe(true);
    expect(existsSync(join(leaseDir(), 'holder.json'))).toBe(false);
  });

  it('the hooks extend the lease of their session when OMC_KEEP_AWAKE=1', () => {
    fakeInhibitor();
    for (const [script, fields] of LEASE_HOOKS) {
      const sid = `hook-${script.replace('.mjs', '')}`;
      expect(runHook(script, { ...fields, session_id: sid, cwd: base }).status, script).toBe(0);
      expect(existsSync(join(leaseDir(), `${sid}.json`)), script).toBe(true);
      expect(readUntil(sid) - Date.now(), script).toBeGreaterThan(60_000);
    }
  });

  it('the Stop hook shortens the lease to 300 s when the payload lists no background work', () => {
    fakeInhibitor();
    writeLease('stop-1', Date.now() + 900_000);
    expect(runHook('context-guard-stop.mjs', { hook_event_name: 'Stop', session_id: 'stop-1', cwd: base }).status).toBe(0);
    const short = readUntil('stop-1') - Date.now();
    expect(short).toBeGreaterThan(290_000);
    expect(short).toBeLessThanOrEqual(300_000);
    writeLease('stop-empty', Date.now() + 900_000);
    runHook('context-guard-stop.mjs', { hook_event_name: 'Stop', session_id: 'stop-empty', cwd: base, background_tasks: [], session_crons: 0 });
    expect(readUntil('stop-empty') - Date.now()).toBeLessThanOrEqual(300_000);
  });

  it('the Stop hook keeps the normal lease while the payload lists background work', () => {
    fakeInhibitor();
    for (const [i, background] of ([{ background_tasks: [{ id: 't1' }] }, { session_crons: 1 }, { background_tasks: { t1: {} } }] as Record<string, unknown>[]).entries()) {
      const sid = `stop-bg-${i}`;
      writeLease(sid, Date.now() + 900_000);
      expect(runHook('context-guard-stop.mjs', { hook_event_name: 'Stop', session_id: sid, cwd: base, ...background }).status).toBe(0);
      expect(readUntil(sid) - Date.now(), JSON.stringify(background)).toBeGreaterThan(889_000);
    }
  });

  it('the Stop hook extends a lease that is nearly out to the normal lease while the payload lists background work', () => {
    fakeInhibitor();
    writeLease('stop-bg-near-end', Date.now() + 10_000);
    expect(runHook('context-guard-stop.mjs', { hook_event_name: 'Stop', session_id: 'stop-bg-near-end', cwd: base, background_tasks: [{ id: 't1' }] }).status).toBe(0);
    expect(readUntil('stop-bg-near-end') - Date.now()).toBeGreaterThan(889_000);
  });

  it('the hooks write no lease and start no holder when OMC_KEEP_AWAKE is unset', () => {
    fakeInhibitor();
    delete process.env.OMC_KEEP_AWAKE;
    for (const [script, fields] of LEASE_HOOKS) {
      expect(runHook(script, { ...fields, session_id: 'off-1', cwd: base }).status, script).toBe(0);
    }
    expect(existsSync(leaseDir())).toBe(false);
  });

  it('the hooks print no keep-awake notice when OMC_KEEP_AWAKE is unset and no inhibitor is on PATH', () => {
    delete process.env.OMC_KEEP_AWAKE;
    const empty = join(base, 'empty');
    mkdirSync(empty, { recursive: true });
    process.env.PATH = empty;
    for (const [script, fields] of LEASE_HOOKS) {
      const result = runHook(script, { ...fields, session_id: 'off-2', cwd: base });
      expect(JSON.parse(result.stdout).systemMessage, script).toBeUndefined();
    }
    expect(existsSync(join(leaseDir(), 'unavailable.json'))).toBe(false);
  });

  it('session-end releases the lease of its session only when OMC_KEEP_AWAKE=1', () => {
    fakeInhibitor();
    writeLease('end-1', Date.now() + 900_000);
    delete process.env.OMC_KEEP_AWAKE;
    runHook('session-end.mjs', { hook_event_name: 'SessionEnd', session_id: 'end-1', cwd: base });
    expect(existsSync(join(leaseDir(), 'end-1.json'))).toBe(true);
    process.env.OMC_KEEP_AWAKE = '1';
    runHook('session-end.mjs', { hook_event_name: 'SessionEnd', session_id: 'end-1', cwd: base });
    expect(existsSync(join(leaseDir(), 'end-1.json'))).toBe(false);
  });
});

describe('keep-awake lease files', () => {
  it('removes a lease that ended more than an hour ago and keeps one that ended recently or is still live', () => {
    const now = Date.now();
    writeLease('stale', now - 2 * 60 * 60_000);
    writeLease('recent', now - 60_000);
    writeLease('live', now + 60_000);
    expect(hasLiveLease(leaseDir(), now)).toBe(true);
    expect(existsSync(join(leaseDir(), 'stale.json'))).toBe(false);
    expect(existsSync(join(leaseDir(), 'recent.json'))).toBe(true);
    expect(existsSync(join(leaseDir(), 'live.json'))).toBe(true);
  });
});

describe('deliverSystemMessage', () => {
  const print = console.log;
  afterEach(() => {
    console.log = print;
  });

  /** Replaces console.log with a recorder before the notice is armed, since deliverSystemMessage wraps whatever is there. */
  function recorder(): string[] {
    const out: string[] = [];
    console.log = (...args: unknown[]) => {
      out.push(String(args[0]));
    };
    return out;
  }

  it('merges the notice into the first JSON object and drops suppressOutput', () => {
    const out = recorder();
    deliverSystemMessage('NOTE');
    console.log(JSON.stringify({ continue: true, suppressOutput: true }));
    expect(JSON.parse(out[0])).toEqual({ continue: true, systemMessage: 'NOTE' });
  });

  it('appends the notice to an existing systemMessage', () => {
    const out = recorder();
    deliverSystemMessage('NOTE');
    console.log(JSON.stringify({ continue: true, systemMessage: 'HOOK' }));
    expect(JSON.parse(out[0]).systemMessage).toBe('HOOK\nNOTE');
  });

  it('delivers the notice once and leaves later output untouched', () => {
    const out = recorder();
    deliverSystemMessage('NOTE');
    console.log(JSON.stringify({ continue: true, suppressOutput: true }));
    console.log(JSON.stringify({ continue: true, suppressOutput: true }));
    expect(JSON.parse(out[1])).toEqual({ continue: true, suppressOutput: true });
  });

  it('passes non-JSON and array output through and keeps the notice for the next JSON object', () => {
    const out = recorder();
    deliverSystemMessage('NOTE');
    console.log('plain text');
    console.log(JSON.stringify([1, 2]));
    console.log(JSON.stringify({ continue: true }));
    expect(out[0]).toBe('plain text');
    expect(out[1]).toBe('[1,2]');
    expect(JSON.parse(out[2])).toEqual({ continue: true, systemMessage: 'NOTE' });
  });
});
