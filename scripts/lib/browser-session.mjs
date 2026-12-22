/* global process, URL, fetch, AbortSignal, setTimeout */
/**
 * Shared browser sessions for the controlled browser launcher.
 *
 * The first session of a managed profile starts Chrome and records it in
 * <omcRoot>/state/browser/<profile>.json, with the process start time so a recycled pid is never signalled.
 * Later sessions attach to that Chrome. Each run holds a lease named after its own pid and recording its
 * parent pid; when the last lease is gone (kill -0 fails), the launcher stops Chrome.
 * All state changes run under a lock directory, so two launchers cannot both start Chrome. Port choice and
 * Chrome startup run under one more lock shared by all profiles, so two profiles cannot pick the same port.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { browserDataDir, buildChromeArgs, findFreePort, parseCdpUrl, redactUrl, resolveExecutable } from './browser-profiles.mjs';
import { processStartIdentity } from './state-lock.mjs';

const START_TIMEOUT_MS = 20_000;
const LOCK_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 2_000;
const OWNERLESS_LOCK_MS = 5_000;

/** A process is alive when kill -0 succeeds and it is not a zombie (Linux reports zombies to kill -0). */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return true;
  }
}

/**
 * Start identity of a process: /proc on Linux, `ps lstart` on macOS, Get-Process StartTime on Windows (all from
 * state-lock.mjs), or null when it cannot be read. It tells a recycled pid apart on every system.
 */
function startIdentity(pid) {
  const identity = processStartIdentity(pid);
  return identity === 'absent' ? null : identity;
}

/**
 * What a recorded managed Chrome is now: 'gone' (not alive), 'same' (alive with the recorded start identity),
 * 'other' (alive with a readable identity that differs, so the pid was recycled) or 'unknown' (alive, but its identity
 * cannot be read now or was not recorded). Only 'same' may be signalled; 'unknown' never starts a second Chrome.
 */
function recordedProcessState(pid, startTime) {
  if (!isAlive(pid)) return 'gone';
  const identity = startIdentity(pid);
  if (!startTime || identity === null) return 'unknown';
  return identity === startTime ? 'same' : 'other';
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** GET <base>/json/version with the token query kept and the path replaced. Returns webSocketDebuggerUrl. */
async function discoverWebSocket(base) {
  const versionUrl = new URL(base);
  versionUrl.pathname = '/json/version';
  let response;
  try {
    response = await fetch(versionUrl, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`cannot reach ${redactUrl(versionUrl.href)}: ${error.cause?.code ?? error.message}`);
  }
  if (!response.ok) throw new Error(`${redactUrl(versionUrl.href)} answered HTTP ${response.status}`);
  const body = await response.json();
  if (typeof body.webSocketDebuggerUrl !== 'string') {
    throw new Error(`${redactUrl(versionUrl.href)} has no webSocketDebuggerUrl`);
  }
  return body.webSocketDebuggerUrl;
}

/**
 * The browser WebSocket for a cdpUrl. An http URL is discovered through /json/version; a bare ws root tries
 * discovery on the same host and falls back to the root itself; a /devtools/ WebSocket is used as is.
 */
export async function resolveAttachEndpoint(cdpUrl) {
  const endpoint = parseCdpUrl(cdpUrl);
  if (endpoint.kind === 'ws-direct') return endpoint.url;
  if (endpoint.kind === 'http') return discoverWebSocket(endpoint.url);
  const httpBase = new URL(endpoint.url);
  httpBase.protocol = httpBase.protocol === 'wss:' ? 'https:' : 'http:';
  try {
    return await discoverWebSocket(httpBase.href);
  } catch {
    return endpoint.url;
  }
}

function statePath(stateRoot, profileName) {
  return join(stateRoot, `${profileName}.json`);
}

function readState(stateRoot, profileName) {
  const path = statePath(stateRoot, profileName);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function writeState(stateRoot, profileName, state) {
  const path = statePath(stateRoot, profileName);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(temp, path);
}

function leaseDir(stateRoot, profileName) {
  return join(stateRoot, profileName, 'leases');
}

function writeLease(stateRoot, profileName, ownerPid) {
  const dir = leaseDir(stateRoot, profileName);
  mkdirSync(dir, { recursive: true });
  // Named after this run's pid, so two runs under one parent keep separate leases.
  writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify({ pid: ownerPid, runPid: process.pid, createdAt: new Date().toISOString() }));
}

function removeLease(stateRoot, profileName) {
  rmSync(join(leaseDir(stateRoot, profileName), `${process.pid}.json`), { force: true });
}

function leaseOwnerPid(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8')).pid;
  } catch {
    return 0;
  }
}

/** Drop leases whose run or parent is gone and return the live run pids. */
function liveLeases(stateRoot, profileName) {
  const dir = leaseDir(stateRoot, profileName);
  if (!existsSync(dir)) return [];
  const live = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const runPid = Number(name.replace(/\.json$/, ''));
    if (isAlive(runPid) && isAlive(leaseOwnerPid(path))) live.push(runPid);
    else unlinkSync(path);
  }
  return live;
}

/**
 * A lock is stale when its owner pid is dead. A lock with no owner file is stale once it is older than
 * OWNERLESS_LOCK_MS: the owner file is written right after mkdir, so a younger one may be starting.
 */
function isStaleLock(lockPath, owner) {
  const pid = Number(owner);
  if (pid) return !isAlive(pid);
  try {
    return Date.now() - statSync(lockPath).mtimeMs > OWNERLESS_LOCK_MS;
  } catch {
    return false;
  }
}

/**
 * Move a stale lock aside under a unique name, so one waiter takes it. When the name held a live lock by then
 * (another waiter had already replaced the stale one), that lock goes back to its path.
 */
function removeStaleLock(lockPath) {
  const parked = `${lockPath}.stale-${process.pid}-${Date.now()}`;
  try {
    renameSync(lockPath, parked);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (isStaleLock(parked, readOwner(parked))) {
    rmSync(parked, { recursive: true, force: true });
    return;
  }
  try {
    renameSync(parked, lockPath);
  } catch {
    // Another lock holds the path again; the parked copy stays where it is.
  }
}

async function withLock(lockPath, fn) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      mkdirSync(lockPath);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (isStaleLock(lockPath, readOwner(lockPath))) {
        removeStaleLock(lockPath);
        continue;
      }
      if (Date.now() > deadline) throw new Error(`browser profile lock is held: ${lockPath}`);
      await sleep(50);
    }
  }
  writeFileSync(join(lockPath, 'owner'), String(process.pid));
  try {
    return await fn();
  } finally {
    rmSync(lockPath, { recursive: true, force: true });
  }
}

function readOwner(lockPath) {
  try {
    return readFileSync(join(lockPath, 'owner'), 'utf8');
  } catch {
    return '';
  }
}

async function waitForVersion(base, child, startErrors) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    if (startErrors.length > 0) throw startErrors[0];
    if (child.exitCode !== null) throw new Error('Chrome exited before its DevTools endpoint came up');
    try {
      return await discoverWebSocket(base);
    } catch (error) {
      if (Date.now() > deadline) throw new Error(`Chrome did not open its DevTools endpoint: ${error.message}`);
      await sleep(100);
    }
  }
}

async function startChrome(profile, env) {
  const executable = resolveExecutable({ env });
  if (!executable) {
    throw new Error('Chrome not found: set CHROME_PATH or install google-chrome, chromium or chromium-browser');
  }
  const port = await findFreePort();
  const userDataDir = browserDataDir(profile.name, homedir());
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  const startErrors = [];
  const child = spawn(executable, buildChromeArgs({ port, userDataDir, headless: profile.headless }), {
    detached: true,
    stdio: 'ignore',
    env,
  });
  child.on('error', (error) => startErrors.push(error));
  child.unref();
  const webSocketDebuggerUrl = await waitForVersion(`http://127.0.0.1:${port}`, child, startErrors);
  const startTime = startIdentity(child.pid);
  if (startTime === null) {
    // Without a start identity no later run could tell this Chrome from a recycled pid. The child is still the one spawned above, so it is stopped now.
    if (child.exitCode === null) stopPid(child.pid);
    throw new Error('cannot read the start time of the Chrome just started; it was stopped, so the next run starts a clean one');
  }
  return { chromePid: child.pid, port, webSocketDebuggerUrl, startedAt: new Date().toISOString(), startTime };
}

/**
 * A recorded managed Chrome is reusable when its DevTools endpoint answers and its process is the recorded one or its
 * identity cannot be read right now. A recycled pid is never reused or signalled. A confirmed Chrome whose endpoint does
 * not answer is stopped. An unconfirmed one makes the run fail, so no second Chrome starts on the same profile.
 */
async function managedReusable(state, profile) {
  const status = recordedProcessState(state?.chromePid, state?.startTime);
  if (status === 'gone' || status === 'other') return false;
  try {
    await discoverWebSocket(`http://127.0.0.1:${state.port}`);
    return true;
  } catch {
    if (status === 'unknown') {
      throw new Error(`Chrome pid ${state.chromePid} of profile "${profile.name}" is alive, but its start identity cannot be read and its DevTools endpoint on port ${state.port} does not answer; not starting a second Chrome on ${browserDataDir(profile.name, homedir())}`);
    }
    stopPid(state.chromePid);
    return false;
  }
}

function stopPid(pid) {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Already gone.
  }
}

/**
 * Register a session with a profile and return the browser WebSocket endpoint to hand to Playwright MCP.
 * Managed profiles reuse a live Chrome or start one; attach profiles resolve cdpUrl.
 */
export async function acquireBrowser({ profile, omcRoot, ownerPid, env }) {
  const stateRoot = join(omcRoot, 'state', 'browser');
  mkdirSync(stateRoot, { recursive: true });
  return withLock(join(stateRoot, `${profile.name}.lock`), async () => {
    if (profile.mode === 'attach') {
      const wsEndpoint = await resolveAttachEndpoint(profile.cdpUrl);
      writeLease(stateRoot, profile.name, ownerPid);
      return { wsEndpoint, chromePid: null };
    }
    let state = readState(stateRoot, profile.name);
    if (!(await managedReusable(state, profile))) {
      // Shared by all profiles: the port probe and the Chrome start cannot interleave with another profile's.
      state = await withLock(join(stateRoot, '-ports.lock'), () => startChrome(profile, env));
      writeState(stateRoot, profile.name, state);
    }
    writeLease(stateRoot, profile.name, ownerPid);
    return { wsEndpoint: state.webSocketDebuggerUrl, chromePid: state.chromePid };
  });
}

/** Remove this session's lease. When no live lease remains, stop the managed Chrome and clear its state. */
export async function releaseBrowser({ profile, omcRoot }) {
  const stateRoot = join(omcRoot, 'state', 'browser');
  mkdirSync(stateRoot, { recursive: true });
  return withLock(join(stateRoot, `${profile.name}.lock`), async () => {
    removeLease(stateRoot, profile.name);
    if (liveLeases(stateRoot, profile.name).length > 0) return { stopped: false };
    if (profile.mode === 'managed') {
      const state = readState(stateRoot, profile.name);
      const status = recordedProcessState(state?.chromePid, state?.startTime);
      if (status === 'unknown') {
        // Neither signalled nor forgotten: the next run checks the process again.
        process.stderr.write(`browser-session: Chrome pid ${state.chromePid} for profile "${profile.name}" is alive but its start identity cannot be read. It was not signalled and its state is kept at ${statePath(stateRoot, profile.name)}. Profile directory: ${browserDataDir(profile.name, homedir())}\n`);
        return { stopped: false };
      }
      if (status === 'same') stopPid(state.chromePid);
      rmSync(statePath(stateRoot, profile.name), { force: true });
    }
    rmSync(join(stateRoot, profile.name), { recursive: true, force: true });
    return { stopped: profile.mode === 'managed' };
  });
}

/** Current managed state for diagnostics: { running, port } or null when no state is recorded. */
export function managedState(omcRoot, profileName) {
  const state = readState(join(omcRoot, 'state', 'browser'), profileName);
  if (!state) return null;
  return { running: isAlive(state.chromePid), port: state.port };
}
