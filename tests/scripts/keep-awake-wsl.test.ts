// The WSL path of scripts/lib/keep-awake.mjs: the holder runs powershell.exe through WSL interop, so the Windows host stays awake. The
// inhibitor reads one line per holder poll on its stdin, and ends at the end of stdin or after a silence of six polls or 30 s, whichever is
// longer. The process
// tests put a fake `powershell.exe` on PATH, a shell script that records its argv and pid, copies its stdin into a file and records any
// signal it gets, so nothing touches the real power state; they run on Linux only. The tests that run the real script run on Windows only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  ensureHolder,
  inhibitorCommand,
  inhibitorProgram,
  inhibitorStdio,
  keepAwakePlatform,
  procVersionIsWsl,
  releaseLease,
  touchLease,
} from '../../scripts/lib/keep-awake.mjs';

const LINUX = process.platform === 'linux';
const WINDOWS = process.platform === 'win32';
const ORIGINAL_PATH = process.env.PATH ?? '';
const ORIGINAL_ENV = { ...process.env };

let base: string;
let configDir: string;
let binDir: string;

function leaseDir(): string {
  return join(configDir, '.omc', 'keep-awake');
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

/**
 * The environment of a WSL session with interop on: WSLENV and WSL_INTEROP as WSL sets them, the fake powershell.exe first on PATH
 * (`ORIGINAL_PATH` keeps the shell tools the fake uses), and a 100 ms holder poll. `extra` sets a key, or removes it when undefined.
 */
function wslEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OMC_KEEP_AWAKE: '1',
    OMC_KEEP_AWAKE_POLL_MS: '100',
    CLAUDE_CONFIG_DIR: configDir,
    WSLENV: 'WT_SESSION',
    WSL_INTEROP: '/run/WSL/1_interop',
    PATH: `${binDir}${delimiter}${ORIGINAL_PATH}`,
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

/**
 * Writes the fake powershell.exe: the `body` lines run after its shell setup. A signal it gets is recorded in `ps-signals.txt`, and the
 * default trap then keeps it running, so a fake that is still up after a signal is visible. `onTerm` replaces that trap.
 */
function fakePowershell(body: string[], onTerm?: string): void {
  const signals = join(base, 'ps-signals.txt');
  const trap = onTerm ?? `echo signal >> "${signals}"`;
  writeFileSync(join(binDir, 'powershell.exe'), ['#!/bin/sh', `trap '${trap}' TERM INT HUP`, ...body, ''].join('\n'));
  chmodSync(join(binDir, 'powershell.exe'), 0o755);
}

/** The fake that records its argv and pid, copies the lines of its stdin to `ps-lines.txt`, and writes `ps-eof.txt` once stdin closes. */
function waitingFake(): { argv: string; spawns: string; lines: string; eof: string; signals: string } {
  const argv = join(base, 'ps-argv.txt');
  const spawns = join(base, 'ps-spawns.txt');
  const lines = join(base, 'ps-lines.txt');
  const eof = join(base, 'ps-eof.txt');
  fakePowershell([`printf '%s\\n' "$@" > "${argv}"`, `echo $$ >> "${spawns}"`, `cat >> "${lines}"`, `echo eof > "${eof}"`]);
  return { argv, spawns, lines, eof, signals: join(base, 'ps-signals.txt') };
}

function spawnedPids(spawns: string): number[] {
  return existsSync(spawns) ? readFileSync(spawns, 'utf8').trim().split('\n').map(Number) : [];
}

/** The number of lines the holder has written to the fake's stdin. */
function linesFed(path: string): number {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').length - 1 : 0;
}

/** Removes the state files of the leases and of the holder. The directory stays while a holder that still runs writes into it. */
function removeLeaseFiles(): void {
  if (!existsSync(leaseDir())) return;
  for (const name of readdirSync(leaseDir())) rmSync(join(leaseDir(), name), { recursive: true, force: true });
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'keep-awake-wsl-'));
  configDir = join(base, 'config');
  binDir = join(base, 'bin');
  mkdirSync(binDir, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = configDir;
});

afterEach(async () => {
  // The holder removes its record before it ends, so its pid is read while the record still exists.
  const pid = holderPid();
  // Removing the state files lets a live holder end on its next poll; a holder that does not end is killed.
  removeLeaseFiles();
  if (!(await until(() => !alive(pid), 5000)) && alive(pid)) {
    process.kill(pid, 'SIGKILL');
    await until(() => !alive(pid), 2000);
  }
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  Object.assign(process.env, ORIGINAL_ENV);
  // The base directory goes last: a holder that was still running wrote its lock files into it.
  rmSync(base, { recursive: true, force: true });
});

describe('keep-awake on WSL: platform, command and stdio', () => {
  it('names powershell.exe as the WSL inhibitor and keeps its stdin open only there', () => {
    expect(inhibitorProgram('wsl')).toBe('powershell.exe');
    expect(inhibitorProgram('linux')).toBe('systemd-inhibit');
    expect(inhibitorStdio('wsl')).toEqual(['pipe', 'ignore', 'ignore']);
    expect(inhibitorStdio('linux')).toBe('ignore');
    expect(inhibitorStdio('darwin')).toBe('ignore');
  });

  it('builds a PowerShell argv that sets the execution state and reads the lines of stdin, not the Linux pid', () => {
    const argv = inhibitorCommand('wsl', 4242) ?? [];
    expect(argv.slice(0, 4)).toEqual(['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    expect(argv).toHaveLength(5);
    const script = Buffer.from(argv[4], 'base64').toString('utf16le');
    expect(script).toContain("$ErrorActionPreference = 'Stop'");
    expect(script).toContain('SetThreadExecutionState([uint32]2147483649)');
    // A failing call (it returns 0) ends the script with a non-zero exit, which the holder records in failed.json.
    expect(script).toContain('SetThreadExecutionState([uint32]2147483649) -eq 0) { exit 1 }');
    // The bare hex literal is Int32 in Windows PowerShell and does not convert to the uint parameter.
    expect(script).not.toMatch(/0x[0-9a-f]/i);
    // The script reads one line per poll and ends at the end of stdin, or when the wait for a line times out.
    // Its own StreamReader: [Console]::In reads synchronously, so Wait on its ReadLineAsync would never wait.
    expect(script).toContain('$in = New-Object System.IO.StreamReader([Console]::OpenStandardInput())');
    expect(script).not.toContain('[Console]::In');
    expect(script).toContain('$line = $in.ReadLineAsync()');
    expect(script).toContain('if ($null -eq $line.Result) { break }');
    expect(script).toMatch(/\bexit 0$/);
    expect(script).not.toContain('ReadToEnd');
    expect(script).not.toContain('Wait-Process');
    expect(script).not.toContain('4242');
  });

  it('waits for a line for six polls, but never less than 30 s, and keeps the wait within an Int32', () => {
    const scriptOf = (pollMs?: number, minSilenceMs?: number): string => {
      const argv = inhibitorCommand('wsl', 4242, pollMs, minSilenceMs) ?? [];
      return Buffer.from(argv[4], 'base64').toString('utf16le');
    };
    // Six 100 ms polls are 600 ms, so the 30 s floor applies.
    expect(scriptOf(100)).toContain('$line.Wait(30000)');
    expect(scriptOf()).toContain('$line.Wait(30000)');
    // Six 10 s polls are 60 s, which is longer than the floor.
    expect(scriptOf(10_000)).toContain('$line.Wait(60000)');
    // The floor is a parameter, so a test can shorten it.
    expect(scriptOf(100, 1000)).toContain('$line.Wait(1000)');
    expect(scriptOf(2_000_000_000)).toContain('$line.Wait(2147483647)');
  });

  it('recognises the WSL kernel release in /proc/version and no other', () => {
    expect(procVersionIsWsl('Linux version 5.15.167.4-microsoft-standard-WSL2 (root@1d7e5f8c5a5a) (gcc) #1 SMP')).toBe(true);
    expect(procVersionIsWsl('Linux version 6.12.107+deb13-amd64 (debian-kernel@lists.debian.org) (gcc-14) #1 SMP PREEMPT_DYNAMIC')).toBe(false);
  });

  it.skipIf(!LINUX)('is judged by the WSL rule: WSLENV set, even empty, makes the platform wsl', () => {
    expect(keepAwakePlatform({ WSLENV: 'WT_SESSION' })).toBe('wsl');
    expect(keepAwakePlatform({ WSLENV: '' })).toBe('wsl');
  });
});

describe.skipIf(!LINUX)('keep-awake on WSL with a fake powershell.exe (Linux)', () => {
  it('runs powershell.exe with the WSL argv, feeds it a line per poll, and ends it at the end of the lease without a signal', async () => {
    const fake = waitingFake();
    expect(touchLease('s1', 900, wslEnv())).toBeNull();
    expect(await until(() => spawnedPids(fake.spawns).length === 1, 5000)).toBe(true);
    expect(readFileSync(fake.argv, 'utf8').split('\n').slice(0, 4)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand', expect.any(String)]);
    expect(await until(() => linesFed(fake.lines) >= 3, 5000)).toBe(true);
    const holder = holderPid();
    expect(alive(holder)).toBe(true);

    releaseLease('s1');
    expect(await until(() => existsSync(fake.eof), 5000)).toBe(true);
    expect(await until(() => !alive(holder), 5000)).toBe(true);
    // The holder closed stdin and waited for the exit: the fake ended on the end of its input and was not signalled.
    expect(existsSync(fake.signals)).toBe(false);
  });

  it('ends the inhibitor when the holder is killed, because the holder exit closes its stdin', async () => {
    const fake = waitingFake();
    expect(touchLease('s1', 900, wslEnv())).toBeNull();
    expect(await until(() => spawnedPids(fake.spawns).length === 1, 5000)).toBe(true);
    const holder = holderPid();
    process.kill(holder, 'SIGKILL');

    expect(await until(() => existsSync(fake.eof), 5000)).toBe(true);
  });

  it('kills the inhibitor only after its wait for the exit runs out, when it does not end on the end of stdin', async () => {
    // This fake ignores stdin and ends on SIGTERM, so the holder has to kill it after WSL_EXIT_WAIT_MS (5 s).
    fakePowershell(['echo $$ >> "' + join(base, 'ps-spawns.txt') + '"', 'while :; do sleep 0.1; done'], `echo signal >> "${join(base, 'ps-signals.txt')}"; exit 0`);
    expect(touchLease('s1', 900, wslEnv())).toBeNull();
    expect(await until(() => spawnedPids(join(base, 'ps-spawns.txt')).length === 1, 5000)).toBe(true);
    const holder = holderPid();
    const released = Date.now();
    releaseLease('s1');
    expect(await until(() => existsSync(join(base, 'ps-signals.txt')), 15_000)).toBe(true);
    // The holder first closes stdin and waits WSL_EXIT_WAIT_MS (5 s) for the exit, so the kill comes 5 s after the lease ended, not at once.
    expect(Date.now() - released).toBeGreaterThanOrEqual(4500);
    expect(await until(() => !alive(holder), 15_000)).toBe(true);
  }, 30_000);

  it('keeps the holder running when the inhibitor has closed its stdin: each write to the closed pipe fails with EPIPE, which is ignored', async () => {
    // The fake closes its stdin (fd 0) and lives on, so every line the holder writes meets a closed pipe. Its trap ends it on SIGTERM.
    fakePowershell(['echo $$ >> "' + join(base, 'ps-spawns.txt') + '"', 'exec 0<&-', 'while :; do sleep 0.1; done'], 'exit 0');
    expect(touchLease('s1', 900, wslEnv())).toBeNull();
    expect(await until(() => spawnedPids(join(base, 'ps-spawns.txt')).length === 1, 5000)).toBe(true);
    const holder = holderPid();
    const inhibitor = spawnedPids(join(base, 'ps-spawns.txt'))[0];
    // Twenty 100 ms polls after the inhibitor closed its stdin.
    await sleep(2000);
    expect(alive(holder)).toBe(true);
    expect(alive(inhibitor)).toBe(true);
    expect(existsSync(join(leaseDir(), 'failed.json'))).toBe(false);
    releaseLease('s1');
    expect(await until(() => !alive(holder), 15_000)).toBe(true);
  }, 30_000);

  it('reports a failing inhibitor once: the call returns non-zero, the holder records it, and the next touch says so', async () => {
    fakePowershell(['exit 1']);
    const env = wslEnv();
    expect(touchLease('s1', 900, env)).toBeNull();
    // The holder writes the failure and then removes its record before it ends; the next touch sees the failure once its record is gone.
    expect(await until(() => existsSync(join(leaseDir(), 'failed.json')) && !existsSync(join(leaseDir(), 'holder.json')), 5000)).toBe(true);
    const notice = touchLease('s1', 900, env);
    expect(notice).toMatch(/the sleep inhibitor "powershell\.exe" stopped while a session was busy/);
    expect(touchLease('s1', 900, env)).toBeNull();
  });

  it('records an inhibitor that exits while the lease lives, and the holder ends with it', async () => {
    fakePowershell(['sleep 0.3', 'exit 0']);
    expect(touchLease('s1', 900, wslEnv())).toBeNull();
    expect(await until(() => existsSync(join(leaseDir(), 'failed.json')), 5000)).toBe(true);
    const holder = holderPid();
    expect(await until(() => !alive(holder), 5000)).toBe(true);
  });

  it('starts the inhibitor without WSL_INTEROP: interop is not checked up front, a failed start is recorded instead', async () => {
    const fake = waitingFake();
    expect(touchLease('s1', 900, wslEnv({ WSL_INTEROP: undefined }))).toBeNull();
    expect(await until(() => spawnedPids(fake.spawns).length === 1, 5000)).toBe(true);
    expect(existsSync(join(leaseDir(), 'unavailable.json'))).toBe(false);
  });

  it('says powershell.exe is not on PATH and starts nothing', () => {
    const empty = join(base, 'empty');
    mkdirSync(empty);
    const notice = ensureHolder(wslEnv({ PATH: empty }));
    expect(notice).toMatch(/^\[OMC KEEP AWAKE\] "powershell\.exe" was not found on PATH, so the computer may sleep/);
    expect(notice).toContain('Put powershell.exe on PATH (WSL adds the Windows PATH by default), or unset OMC_KEEP_AWAKE.');
    expect(existsSync(join(leaseDir(), 'holder.json'))).toBe(false);
    expect(touchLease('s1', 900, wslEnv({ PATH: empty }))).toBeNull();
  });

  it('clears the unavailable marker once powershell.exe is reachable, so the holder starts with the next touch', async () => {
    const fake = waitingFake();
    const empty = join(base, 'empty');
    mkdirSync(empty);
    touchLease('s1', 900, wslEnv({ PATH: empty }));
    expect(existsSync(join(leaseDir(), 'unavailable.json'))).toBe(true);
    expect(touchLease('s1', 900, wslEnv())).toBeNull();
    expect(existsSync(join(leaseDir(), 'unavailable.json'))).toBe(false);
    expect(await until(() => spawnedPids(fake.spawns).length === 1, 5000)).toBe(true);
  });

  it('does not report a missing powershell.exe while a live holder of another session keeps the host awake', async () => {
    const fake = waitingFake();
    expect(touchLease('s1', 900, wslEnv())).toBeNull();
    expect(await until(() => spawnedPids(fake.spawns).length === 1, 5000)).toBe(true);
    const holder = holderPid();
    // The holder's record is fresh while it polls; wait until it has been refreshed within the last 200 ms.
    const record = join(leaseDir(), 'holder.json');
    expect(await until(() => alive(holder) && existsSync(record) && statSync(record).mtimeMs > Date.now() - 200, 5000)).toBe(true);

    const empty = join(base, 'empty');
    mkdirSync(empty);
    expect(touchLease('s2', 900, wslEnv({ PATH: empty }))).toBeNull();
    expect(existsSync(join(leaseDir(), 'unavailable.json'))).toBe(false);
  });
});

describe.skipIf(!WINDOWS)('keep-awake on WSL with the real Windows PowerShell (win32)', () => {
  it('stays up while lines keep coming on stdin, then exits 0 at the end of stdin', async () => {
    // 500 ms polls and a 3 s floor: the silence limit is max(3 s, six polls) = 3 s, and a line comes every 500 ms,
    // so the script has to read each line to stay up through the 8 s feed. A script that never reads a line lets the
    // limit run out, exits 0 at 3 s, and fails the expect below.
    const argv = inhibitorCommand('wsl', 0, 500, 3000) ?? [];
    const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    const feed = setInterval(() => child.stdin?.write('\n'), 500);
    // Long enough for Add-Type to compile: a script that failed at once would have exited with 1 by now.
    await sleep(8000);
    expect(child.exitCode, stderr).toBeNull();
    clearInterval(feed);
    child.stdin?.end();
    expect(await exited, stderr).toBe(0);
  }, 60_000);

  it('exits 0 on its own once no line comes for its silence limit, with its stdin still open', async () => {
    // 300 ms polls and a 1 s floor: the limit is six polls, 1.8 s, and the script gives up on a line after that. The floor is
    // passed so the test does not wait the 30 s of the real limit. Its stdin is never closed by this test.
    const argv = inhibitorCommand('wsl', 0, 300, 1000) ?? [];
    const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    try {
      expect(await until(() => child.exitCode !== null, 30_000), stderr).toBe(true);
      expect(child.exitCode, stderr).toBe(0);
    } finally {
      child.stdin?.destroy();
      if (child.exitCode === null) child.kill();
    }
  }, 60_000);
});
