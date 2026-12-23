// The WSL path of scripts/lib/keep-awake.mjs: the holder runs powershell.exe through WSL interop, so the Windows host stays awake, and
// the inhibitor ends when the holder closes its stdin (also when the holder is killed). The process tests put a fake `powershell.exe`
// on PATH, a shell script that records its argv and its pid and waits for its stdin to close, so nothing touches the real power state;
// they run on Linux only. The one test that runs the real script runs on Windows only. keep-awake.test.ts covers the other platforms.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  ensureHolder,
  inhibitorCommand,
  inhibitorProgram,
  inhibitorStdio,
  keepAwakePlatform,
  releaseLease,
  touchLease,
} from '../../scripts/lib/keep-awake.mjs';

const LINUX = process.platform === 'linux';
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
  } catch {
    return true;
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
 * Writes the fake powershell.exe. It ignores SIGTERM, so it ends only when its stdin closes: a holder that ends by a signal leaves it
 * running unless the end of stdin ends it. The `body` lines run after the shell's setup.
 */
function fakePowershell(body: string[]): void {
  writeFileSync(join(binDir, 'powershell.exe'), ['#!/bin/sh', "trap '' TERM", ...body, ''].join('\n'));
  chmodSync(join(binDir, 'powershell.exe'), 0o755);
}

/** The fake that records its argv and pid into files, then waits for its stdin to close and writes `eof`. */
function waitingFake(): { argv: string; spawns: string; eof: string } {
  const argv = join(base, 'ps-argv.txt');
  const spawns = join(base, 'ps-spawns.txt');
  const eof = join(base, 'ps-eof.txt');
  fakePowershell([`printf '%s\\n' "$@" > "${argv}"`, `echo $$ >> "${spawns}"`, `cat > /dev/null`, `echo eof > "${eof}"`]);
  return { argv, spawns, eof };
}

function spawnedPids(spawns: string): number[] {
  return existsSync(spawns) ? readFileSync(spawns, 'utf8').trim().split('\n').map(Number) : [];
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'keep-awake-wsl-'));
  configDir = join(base, 'config');
  binDir = join(base, 'bin');
  mkdirSync(binDir, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = configDir;
});

afterEach(async () => {
  const pid = holderPid();
  // Removing the leases lets the holder end on its next poll; a holder that does not end is killed.
  rmSync(leaseDir(), { recursive: true, force: true });
  if (!(await until(() => !alive(pid), 5000)) && alive(pid)) process.kill(pid, 'SIGKILL');
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  Object.assign(process.env, ORIGINAL_ENV);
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

  it('builds a PowerShell argv that sets the execution state and waits on stdin, not on the Linux pid', () => {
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
    // The script ends when its stdin reaches end of file; the Linux pid is not waited on.
    expect(script).toContain('[void][Console]::In.ReadToEnd()');
    expect(script).not.toContain('Wait-Process');
    expect(script).not.toContain('4242');
  });

  it.skipIf(!LINUX)('is judged by the WSL rule: WSLENV set, even empty, makes the platform wsl', () => {
    expect(keepAwakePlatform({ WSLENV: 'WT_SESSION' })).toBe('wsl');
    expect(keepAwakePlatform({ WSLENV: '' })).toBe('wsl');
  });
});

describe.skipIf(!LINUX)('keep-awake on WSL with a fake powershell.exe (Linux)', () => {
  it('runs powershell.exe with the WSL argv, and ends it by the end of its stdin once the lease ends', async () => {
    const fake = waitingFake();
    const env = wslEnv();
    expect(touchLease('s1', 900, env)).toBeNull();
    expect(await until(() => spawnedPids(fake.spawns).length === 1, 5000)).toBe(true);
    expect(readFileSync(fake.argv, 'utf8').split('\n').slice(0, 4)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand', expect.any(String)]);
    const holder = holderPid();
    expect(alive(holder)).toBe(true);

    releaseLease('s1');
    expect(await until(() => existsSync(fake.eof), 5000)).toBe(true);
    expect(await until(() => !alive(holder), 5000)).toBe(true);
  });

  it('ends the inhibitor when the holder is killed, because the holder exit closes its stdin', async () => {
    const fake = waitingFake();
    expect(touchLease('s1', 900, wslEnv())).toBeNull();
    expect(await until(() => spawnedPids(fake.spawns).length === 1, 5000)).toBe(true);
    const holder = holderPid();
    process.kill(holder, 'SIGKILL');

    expect(await until(() => existsSync(fake.eof), 5000)).toBe(true);
  });

  it('reports a failing inhibitor once: the call returns non-zero, the holder records it, and the next touch says so', async () => {
    fakePowershell(['exit 1']);
    const env = wslEnv();
    expect(touchLease('s1', 900, env)).toBeNull();
    expect(await until(() => existsSync(join(leaseDir(), 'failed.json')), 5000)).toBe(true);
    const notice = touchLease('s1', 900, env);
    expect(notice).toMatch(/the sleep inhibitor "powershell\.exe" stopped while a session was busy/);
    expect(touchLease('s1', 900, env)).toBeNull();
  });

  it('says WSL interop is off, once, and starts nothing when WSL_INTEROP is not set', () => {
    const fake = waitingFake();
    const env = wslEnv({ WSL_INTEROP: undefined });
    const notice = touchLease('s1', 900, env);
    expect(notice).toMatch(/^\[OMC KEEP AWAKE\] WSL interop is off, so the computer may sleep while the session works\./);
    expect(notice).toContain('Turn on WSL interop and Windows PATH, or unset OMC_KEEP_AWAKE.');
    expect(existsSync(join(leaseDir(), 'unavailable.json'))).toBe(true);
    expect(touchLease('s1', 900, env)).toBeNull();
    expect(existsSync(fake.spawns)).toBe(false);
  });

  it('says powershell.exe is not on PATH when interop is on but the program is missing', () => {
    const empty = join(base, 'empty');
    mkdirSync(empty);
    const notice = ensureHolder(wslEnv({ PATH: empty }));
    expect(notice).toMatch(/^\[OMC KEEP AWAKE\] "powershell\.exe" was not found on PATH, so the computer may sleep/);
    expect(existsSync(join(leaseDir(), 'holder.json'))).toBe(false);
  });

  it('clears the unavailable marker once interop is back, so the holder starts with the next touch', async () => {
    const fake = waitingFake();
    touchLease('s1', 900, wslEnv({ WSL_INTEROP: undefined }));
    expect(existsSync(join(leaseDir(), 'unavailable.json'))).toBe(true);
    expect(touchLease('s1', 900, wslEnv())).toBeNull();
    expect(existsSync(join(leaseDir(), 'unavailable.json'))).toBe(false);
    expect(await until(() => spawnedPids(fake.spawns).length === 1, 5000)).toBe(true);
  });
});

describe.skipIf(process.platform !== 'win32')('keep-awake on WSL with the real Windows PowerShell', () => {
  it('stays up with the execution state until its stdin closes, then exits 0', async () => {
    const argv = inhibitorCommand('wsl', 0) ?? [];
    const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    // Long enough for Add-Type to compile: a script that failed at once would have exited with 1 by now.
    await sleep(8000);
    expect(child.exitCode, stderr).toBeNull();
    child.stdin?.end();
    expect(await exited, stderr).toBe(0);
  }, 60_000);
});
