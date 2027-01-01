import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { identity } from '../../../scripts/lib/cache-occupancy.mjs';
import {
  checkOwner,
  claimSession,
  ownershipMode,
  releaseSession,
  resolveHostPid,
  sessionOwnerProbeMs,
} from '../../../scripts/lib/session-owner.mjs';

/** When set, replaces hostProcess for the test; otherwise the real chain walk runs. */
const hostMock = vi.hoisted(() => ({ override: null as null | ((startPid: number) => unknown) }));

vi.mock('../../../scripts/lib/session-recover.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../scripts/lib/session-recover.mjs')>();
  return {
    ...actual,
    hostProcess: (startPid: number) => (hostMock.override ? hostMock.override(startPid) : actual.hostProcess(startPid)),
  };
});

describe('sessionOwnerProbeMs', () => {
  it('gives the identity probe more time on Windows, where PowerShell starts slowly', () => {
    expect(sessionOwnerProbeMs('win32')).toBe(3000);
    expect(sessionOwnerProbeMs('linux')).toBe(500);
    expect(sessionOwnerProbeMs('darwin')).toBe(500);
  });
});

const OWNER_MODULE = fileURLToPath(new URL('../../../scripts/lib/session-owner.mjs', import.meta.url));
const OCCUPANCY_MODULE = fileURLToPath(new URL('../../../scripts/lib/cache-occupancy.mjs', import.meta.url));
const SESSION = 'session-owner-test';

let sandbox: string;
let project: string;
let ownerFile: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'session-owner-'));
  vi.stubEnv('OMC_HOME', join(sandbox, 'omc-home'));
  vi.stubEnv('OMC_SESSION_OWNER_PID', '');
  vi.stubEnv('OMC_TEAM_WORKER', '');
  ownerFile = join(sandbox, 'omc-home', 'state', 'session-owners', `${SESSION}.json`);
  // The hooks refuse a working directory that is not a git repository, and the home directory itself.
  project = join(sandbox, 'project');
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
});

// Processes whose environment names this test's OMC_HOME (Linux only: read from /proc), each with its start identity.
// The test process itself is excluded.
function sandboxProcesses(): { pid: number; start: string | null }[] {
  const needle = `OMC_HOME=${join(sandbox, 'omc-home')}\0`;
  return readdirSync('/proc').map(Number).filter((pid) => {
    if (!Number.isInteger(pid) || pid === process.pid) return false;
    try {
      return readFileSync(`/proc/${pid}/environ`, 'utf8').includes(needle);
    } catch {
      return false;
    }
  }).map((pid) => ({ pid, start: identity(pid) }));
}

// Stops the sandbox processes still alive, each by PID and start identity: a PID whose start identity changed after it was
// listed now belongs to another process and is left alone.
function killSandboxProcesses(): void {
  for (const { pid, start } of sandboxProcesses()) {
    if (start !== null && identity(pid) === start) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Exited between the identity check and the kill.
      }
    }
  }
}

// One hook, so the order of hooks does not matter: the hosts go first, then the sandbox processes, then the sandbox is removed.
// A SessionStart host leaves a rescan child running: absorbedRescan and absorbedWikiIndex disconnect the rescan and wiki children instead of killing
// them, and the rescan writes into OMC_HOME until its 1000 ms budget ends. A SessionEnd hook leaves a detached session-end worker
// (src/hooks/session-end/worker.ts) that waits out its producer grace (30 s by default, cleanup-manifest.ts PRODUCER_GRACE_MS) and
// then writes into OMC_HOME, so it outlives the test by design. Its own limit is longer than this hook, so it is stopped here by
// identity instead of waited for. On Linux the sandbox processes are stopped first. Elsewhere there is no process listing, so the
// removal retries instead.
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const child of hosts) child.kill();
  hosts = [];
  const linux = process.platform === 'linux';
  try {
    if (linux) {
      killSandboxProcesses();
      // SIGKILL ends a process at once; this bounded wait only covers /proc dropping its environment. Well below the default
      // 10000 ms hookTimeout (vitest.config.ts sets none), so a surviving process fails this expect instead of timing out the hook.
      const deadline = Date.now() + 2_000;
      while (sandboxProcesses().length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(sandboxProcesses()).toEqual([]);
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true, maxRetries: linux ? 0 : 10, retryDelay: 100 });
  }
});

function writeOwner(pid: number, pidStartedAt: string | null) {
  mkdirSync(join(ownerFile, '..'), { recursive: true });
  writeFileSync(ownerFile, `${JSON.stringify({ pid, pidStartedAt, claimedAt: new Date().toISOString() })}\n`);
}

function readOwner(): { pid: number; pidStartedAt: string | null; claimedAt: string } {
  return JSON.parse(readFileSync(ownerFile, 'utf8'));
}

function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid as number;
}

describe('resolveHostPid', () => {
  // The ancestor search is remembered per module instance, so each test imports a fresh copy.
  async function freshResolveHostPid(): Promise<typeof resolveHostPid> {
    vi.resetModules();
    return (await import('../../../scripts/lib/session-owner.mjs')).resolveHostPid;
  }

  beforeEach(() => {
    hostMock.override = null;
  });

  it.skipIf(process.platform === 'win32')('a claude host among the ancestors wins over OMC_SESSION_OWNER_PID', async () => {
    const resolve = await freshResolveHostPid();
    hostMock.override = () => ({ pid: 777, start: 'Tue Dec 22 09:00:00 2026' });
    expect(resolve({ OMC_SESSION_OWNER_PID: '4321' })).toBe(777);
  });

  it('uses a valid OMC_SESSION_OWNER_PID when no claude host is among the ancestors', async () => {
    const resolve = await freshResolveHostPid();
    hostMock.override = () => null;
    expect(resolve({ OMC_SESSION_OWNER_PID: '4321' })).toBe(4321);
  });

  it('uses OMC_SESSION_OWNER_PID when the ancestor chain cannot be read', async () => {
    const resolve = await freshResolveHostPid();
    hostMock.override = () => {
      throw new Error('chain unreadable');
    };
    expect(resolve({ OMC_SESSION_OWNER_PID: '4321' })).toBe(4321);
  });

  it.each(['', 'x', '1', '-5', '0'])('falls back to the parent PID for %j when no claude host is among the ancestors', async (value) => {
    const resolve = await freshResolveHostPid();
    hostMock.override = () => null;
    expect(resolve({ OMC_SESSION_OWNER_PID: value })).toBe(process.ppid);
  });

  it('falls back to the parent PID when the variable is absent and no claude host is among the ancestors', async () => {
    const resolve = await freshResolveHostPid();
    hostMock.override = () => null;
    expect(resolve({})).toBe(process.ppid);
  });

  it('on Windows an inherited pid wins without reading the ancestor chain', async () => {
    const resolve = await freshResolveHostPid();
    let chainRead = false;
    hostMock.override = () => {
      chainRead = true;
      return null;
    };
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(resolve({ OMC_SESSION_OWNER_PID: '4321' })).toBe(4321);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    expect(chainRead).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('finds a claude-named ancestor in the real process table before OMC_SESSION_OWNER_PID', async () => {
    // The middle process is named claude (argv0), so the chain from the grandchild holds a claude host at its first link.
    const grandchild = `import(${JSON.stringify(pathToFileURL(OWNER_MODULE).href)}).then((m) => process.stdout.write(String(m.resolveHostPid({ OMC_SESSION_OWNER_PID: '4321' }))));`;
    const middle = `process.stdout.write(process.pid + ' ' + require('node:child_process').spawnSync(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { encoding: 'utf8' }).stdout);`;
    const out = spawnSync(process.execPath, ['-e', middle], { encoding: 'utf8', argv0: 'claude' }).stdout;
    const [middlePid, host] = out.split(' ');
    expect(Number(host)).toBe(Number(middlePid));
  });
});

describe('ownershipMode', () => {
  it('is off unless the switch names observe or enforce', () => {
    expect(ownershipMode({})).toBe('off');
    expect(ownershipMode({ OMC_SESSION_OWNERSHIP: 'on' })).toBe('off');
    expect(ownershipMode({ OMC_SESSION_OWNERSHIP: 'off' })).toBe('off');
  });

  it('reads observe and enforce ignoring case and surrounding spaces', () => {
    expect(ownershipMode({ OMC_SESSION_OWNERSHIP: ' Observe ' })).toBe('observe');
    expect(ownershipMode({ OMC_SESSION_OWNERSHIP: 'ENFORCE' })).toBe('enforce');
  });

  it('is off inside a team worker whatever the switch says', () => {
    expect(ownershipMode({ OMC_SESSION_OWNERSHIP: 'enforce', OMC_TEAM_WORKER: 'team/worker-1' })).toBe('off');
  });
});

describe('claimSession', () => {
  it('writes the owner file under the global state root when the session has no owner', () => {
    expect(claimSession(SESSION, 4001, 'start-4001')).toBe('claimed');
    const owner = readOwner();
    expect(owner.pid).toBe(4001);
    expect(owner.pidStartedAt).toBe('start-4001');
    expect(Number.isNaN(Date.parse(owner.claimedAt))).toBe(false);
  });

  it('rewrites the record of its own PID', () => {
    writeOwner(process.pid, 'old-start');
    expect(claimSession(SESSION, process.pid, 'new-start')).toBe('claimed');
    expect(readOwner().pidStartedAt).toBe('new-start');
  });

  it('is held by a live owner with the same start identity and leaves the file unchanged', () => {
    const parentStart = identity(process.ppid);
    expect(parentStart).toBeTruthy();
    writeOwner(process.ppid, parentStart);
    expect(claimSession(SESSION, process.pid, identity(process.pid))).toBe('held');
    expect(readOwner().pid).toBe(process.ppid);
  });

  it('takes over a dead owner', () => {
    writeOwner(deadPid(), 'start');
    expect(claimSession(SESSION, process.pid, identity(process.pid))).toBe('claimed');
    expect(readOwner().pid).toBe(process.pid);
  });

  it('takes over when the owner PID now has another start identity', () => {
    writeOwner(process.ppid, 'an-older-start');
    expect(claimSession(SESSION, process.pid, identity(process.pid))).toBe('claimed');
    expect(readOwner().pid).toBe(process.pid);
  });

  it('writes nothing when the probe does not answer for a live owner', () => {
    writeOwner(process.ppid, 'some-start');
    expect(claimSession(SESSION, process.pid, 'start-self', { probe: () => null })).toBe('unknown');
    expect(readOwner().pid).toBe(process.ppid);
  });

  it('refuses a session id that is not a safe file name', () => {
    expect(claimSession('../escape', 4001, 'start')).toBe('invalid');
    expect(claimSession('', 4001, 'start')).toBe('invalid');
    expect(existsSync(join(sandbox, 'omc-home', 'state', 'escape.json'))).toBe(false);
  });

  it('lets exactly one of two concurrent claims win', async () => {
    const script = join(sandbox, 'claim-child.mjs');
    writeFileSync(script, `
      const { claimSession } = await import(${JSON.stringify(pathToFileURL(OWNER_MODULE).href)});
      const { identity } = await import(${JSON.stringify(pathToFileURL(OCCUPANCY_MODULE).href)});
      console.log(claimSession(${JSON.stringify(SESSION)}, process.pid, identity(process.pid)));
      setTimeout(() => process.exit(0), 1500);
    `);
    const runChild = () => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [script], {
        env: { ...process.env, OMC_HOME: join(sandbox, 'omc-home') },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('error', reject);
      child.on('close', () => resolve(out.trim()));
    });
    const results = await Promise.all([runChild(), runChild()]);
    expect(results.filter((result) => result === 'claimed')).toHaveLength(1);
    expect(results.filter((result) => result === 'held')).toHaveLength(1);
  }, 20_000);
});

describe('checkOwner', () => {
  it('answers own for the owner PID without calling the probe', () => {
    writeOwner(process.pid, 'self');
    const probe = vi.fn(() => 'never');
    expect(checkOwner(SESSION, process.pid, { probe })).toBe('own');
    expect(probe).not.toHaveBeenCalled();
  });

  it('answers own and claims the session when there is no file', () => {
    expect(checkOwner(SESSION, process.pid)).toBe('own');
    expect(readOwner().pid).toBe(process.pid);
  });

  it('answers foreign for a live owner whose identity still matches', () => {
    writeOwner(process.ppid, identity(process.ppid));
    expect(checkOwner(SESSION, process.pid)).toBe('foreign');
  });

  it('answers unknown when the probe gives no identity, within the 500 ms limit', () => {
    writeOwner(process.ppid, 'some-start');
    // The host's own identity is known; only the owner gives no answer.
    const probe = vi.fn((pid: number) => (pid === process.pid ? 'own-start' : null));
    expect(checkOwner(SESSION, process.pid, { probe })).toBe('unknown');
    expect(probe).toHaveBeenCalledWith(process.ppid, 500);
    expect(probe).toHaveBeenCalledWith(process.pid, 500);
  });

  it('takes over a dead owner and answers own', () => {
    writeOwner(deadPid(), 'start');
    expect(checkOwner(SESSION, process.pid)).toBe('own');
    expect(readOwner().pid).toBe(process.pid);
  });
});

describe('releaseSession', () => {
  it('removes the file that names the own PID', () => {
    writeOwner(process.pid, 'self');
    expect(releaseSession(SESSION, process.pid)).toBe(true);
    expect(existsSync(ownerFile)).toBe(false);
  });

  it('keeps the file that names another PID', () => {
    writeOwner(process.ppid, 'other');
    expect(releaseSession(SESSION, process.pid)).toBe(false);
    expect(readOwner().pid).toBe(process.ppid);
  });

  it('does nothing when there is no file', () => {
    expect(releaseSession(SESSION, process.pid)).toBe(false);
  });
});

const SESSION_START = fileURLToPath(new URL('../../../scripts/session-start.mjs', import.meta.url));
const KEYWORD_DETECTOR = fileURLToPath(new URL('../../../scripts/keyword-detector.mjs', import.meta.url));

// A process that stays alive until the test ends: a host PID that is live and has its own start identity.
let hosts: ReturnType<typeof spawn>[] = [];

function liveHost(): number {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  hosts.push(child);
  return child.pid as number;
}

function runHook(script: string, input: Record<string, unknown>, env: Record<string, string>): Record<string, unknown> {
  const stdout = execFileSync(process.execPath, [script], {
    input: JSON.stringify(input),
    encoding: 'utf-8',
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      HOME: sandbox,
      XDG_STATE_HOME: join(sandbox, 'state'),
      CLAUDE_CONFIG_DIR: join(sandbox, '.claude'),
      OMC_HOME: join(sandbox, 'omc-home'),
      OMC_NOTIFY: '0',
      OMC_SESSION_OWNERSHIP: '',
      OMC_SESSION_OWNER_PID: '',
      ...env,
    },
    cwd: project,
    timeout: 30_000,
  }).trim();
  return stdout ? JSON.parse(stdout) : {};
}

describe('session owner at SessionStart (scripts/session-start.mjs)', () => {
  it('records the host PID as owner when the switch is enforce', () => {
    const host = liveHost();
    runHook(SESSION_START, { hook_event_name: 'SessionStart', session_id: SESSION, cwd: project, source: 'startup' }, {
      OMC_SESSION_OWNERSHIP: 'enforce',
      OMC_SESSION_OWNER_PID: String(host),
    });
    expect(readOwner().pid).toBe(host);
  });

  it('leaves a file of a live other host unchanged and prints no ownership warning', () => {
    const first = liveHost();
    const second = liveHost();
    const env = { OMC_SESSION_OWNERSHIP: 'enforce' };
    runHook(SESSION_START, { hook_event_name: 'SessionStart', session_id: SESSION, cwd: project, source: 'startup' }, { ...env, OMC_SESSION_OWNER_PID: String(first) });
    const out = runHook(SESSION_START, { hook_event_name: 'SessionStart', session_id: SESSION, cwd: project, source: 'resume' }, { ...env, OMC_SESSION_OWNER_PID: String(second) });
    expect(readOwner().pid).toBe(first);
    expect(JSON.stringify(out)).not.toContain('fork-session');
  });

  it('claims the session for a clear with a new session id', () => {
    const host = liveHost();
    runHook(SESSION_START, { hook_event_name: 'SessionStart', session_id: 'session-owner-clear', cwd: project, source: 'clear' }, {
      OMC_SESSION_OWNERSHIP: 'enforce',
      OMC_SESSION_OWNER_PID: String(host),
    });
    const owner = JSON.parse(readFileSync(join(sandbox, 'omc-home', 'state', 'session-owners', 'session-owner-clear.json'), 'utf8'));
    expect(owner.pid).toBe(host);
  });

  it('writes no owner file with the switch off', () => {
    runHook(SESSION_START, { hook_event_name: 'SessionStart', session_id: SESSION, cwd: project, source: 'startup' }, {
      OMC_SESSION_OWNER_PID: String(liveHost()),
    });
    expect(existsSync(ownerFile)).toBe(false);
  });
});

describe('session owner at UserPromptSubmit (scripts/keyword-detector.mjs)', () => {
  const prompt = { hook_event_name: 'UserPromptSubmit', session_id: SESSION, cwd: project, prompt: 'hello there' };

  it('blocks a prompt of a second live host under enforce, naming the fork command', () => {
    const first = liveHost();
    const second = liveHost();
    runHook(SESSION_START, { hook_event_name: 'SessionStart', session_id: SESSION, cwd: project, source: 'startup' }, {
      OMC_SESSION_OWNERSHIP: 'enforce',
      OMC_SESSION_OWNER_PID: String(first),
    });
    const out = runHook(KEYWORD_DETECTOR, prompt, { OMC_SESSION_OWNERSHIP: 'enforce', OMC_SESSION_OWNER_PID: String(second) });
    expect(out.decision).toBe('block');
    expect(String(out.reason)).toContain(`claude --resume ${SESSION} --fork-session`);
  });

  it('passes the prompt and adds the same text as a system message under observe', () => {
    const first = liveHost();
    const second = liveHost();
    runHook(SESSION_START, { hook_event_name: 'SessionStart', session_id: SESSION, cwd: project, source: 'startup' }, {
      OMC_SESSION_OWNERSHIP: 'observe',
      OMC_SESSION_OWNER_PID: String(first),
    });
    const out = runHook(KEYWORD_DETECTOR, prompt, { OMC_SESSION_OWNERSHIP: 'observe', OMC_SESSION_OWNER_PID: String(second) });
    expect(out.continue).toBe(true);
    expect(String(out.systemMessage)).toContain('--fork-session');
  });

  it('takes the session over when the owner has exited', () => {
    const dead = deadPid();
    writeOwner(dead, 'start');
    const host = liveHost();
    const out = runHook(KEYWORD_DETECTOR, prompt, { OMC_SESSION_OWNERSHIP: 'enforce', OMC_SESSION_OWNER_PID: String(host) });
    expect(out.decision).toBeUndefined();
    expect(readOwner().pid).toBe(host);
  });
});

describe('session owner at SessionEnd (scripts/session-end.mjs)', () => {
  const SESSION_END = fileURLToPath(new URL('../../../scripts/session-end.mjs', import.meta.url));
  const end = { hook_event_name: 'SessionEnd', session_id: SESSION, cwd: project, reason: 'other' };

  it('removes the owner file that names this host', () => {
    const host = liveHost();
    writeOwner(host, identity(host));
    runHook(SESSION_END, end, { OMC_SESSION_OWNERSHIP: 'enforce', OMC_SESSION_OWNER_PID: String(host) });
    expect(existsSync(ownerFile)).toBe(false);
  });

  it('keeps the owner file that names another host', () => {
    const owner = liveHost();
    const other = liveHost();
    writeOwner(owner, identity(owner));
    runHook(SESSION_END, end, { OMC_SESSION_OWNERSHIP: 'enforce', OMC_SESSION_OWNER_PID: String(other) });
    expect(readOwner().pid).toBe(owner);
  });
});

describe('session owner through the runner (scripts/run.cjs, no PID set by hand)', () => {
  const RUN_CJS = fileURLToPath(new URL('../../../scripts/run.cjs', import.meta.url));
  const runnerEnv = () => ({
    PATH: process.env.PATH ?? '',
    NODE_ENV: 'test',
    HOME: sandbox,
    XDG_STATE_HOME: join(sandbox, 'state'),
    CLAUDE_CONFIG_DIR: join(sandbox, '.claude'),
    OMC_HOME: join(sandbox, 'omc-home'),
    OMC_NOTIFY: '0',
    OMC_SESSION_OWNERSHIP: 'enforce',
    OMC_SESSION_OWNER_PID: '',
  });

  // An intermediate host: a node process that runs the runner as its child, so the runner's parent PID is this process.
  function hostCode(script: string, input: object, keepAliveMarker?: string): string {
    return `
      const { spawnSync } = require('node:child_process');
      const result = spawnSync(process.execPath, [${JSON.stringify(RUN_CJS)}, ${JSON.stringify(script)}], {
        input: ${JSON.stringify(JSON.stringify(input))}, encoding: 'utf8', env: ${JSON.stringify(runnerEnv())}, cwd: ${JSON.stringify(project)},
      });
      process.stdout.write(result.stdout);
      ${keepAliveMarker ? `require('node:fs').writeFileSync(${JSON.stringify(keepAliveMarker)}, ''); setTimeout(() => {}, 60000);` : ''}
    `;
  }

  async function waitFor(condition: () => boolean): Promise<void> {
    const deadline = Date.now() + 20_000;
    while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(condition()).toBe(true);
  }

  it('blocks the prompt of a second host while the first host lives, and lets it through after the first exits', async () => {
    const start = { hook_event_name: 'SessionStart', session_id: SESSION, cwd: project, source: 'startup' };
    const prompt = { hook_event_name: 'UserPromptSubmit', session_id: SESSION, cwd: project, prompt: 'hello there' };

    const hookDone = join(sandbox, 'first-hook-done');
    const first = spawn(process.execPath, ['-e', hostCode(SESSION_START, start, hookDone)], { stdio: 'ignore' });
    hosts.push(first);
    await waitFor(() => existsSync(ownerFile));
    // The owner file is written early in session-start. Killing the host before the hook returns would orphan the runner,
    // which then keeps writing into the sandbox.
    await waitFor(() => existsSync(hookDone));
    expect(readOwner().pid).toBe(first.pid);

    const blocked = spawnSync(process.execPath, ['-e', hostCode(KEYWORD_DETECTOR, prompt)], { encoding: 'utf8' });
    expect(JSON.parse(blocked.stdout).decision).toBe('block');

    const exited = new Promise((resolve) => first.once('exit', resolve));
    first.kill();
    await exited;
    const passed = spawnSync(process.execPath, ['-e', hostCode(KEYWORD_DETECTOR, prompt)], { encoding: 'utf8' });
    expect(JSON.parse(passed.stdout).decision).toBeUndefined();
    expect(readOwner().pid).toBe(passed.pid);
  }, 60_000);
});
