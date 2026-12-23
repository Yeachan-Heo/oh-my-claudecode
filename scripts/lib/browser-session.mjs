/* global process, URL, fetch, AbortSignal, setTimeout */
/**
 * Shared browser sessions for the controlled browser launcher.
 *
 * The first session of a managed profile starts Chrome and records it in <browserStateDir()>/<profile>.json together
 * with its pid and start time. Later sessions attach to that Chrome. Each launcher holds a lease, named after its parent
 * pid and its own pid, and the lease is live while both processes are alive. When the last live lease is gone, the
 * launcher stops Chrome. A recorded pid is signalled only when its start time was read and still matches, so a reused pid
 * is left alone; a Chrome whose start time cannot be read is neither signalled nor replaced. All state changes run under a
 * lock directory, so two launchers cannot both start Chrome.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  browserDataDir,
  browserStateDir,
  buildChromeArgs,
  findFreePort,
  parseCdpUrl,
  redactUrl,
  refusePersonalProfile,
} from './browser-profiles.mjs';
import { detectBrowser } from './browser-detect.mjs';
import { processStartIdentity } from './state-lock.mjs';

const START_TIMEOUT_MS = 20_000;
const LOCK_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 2_000;
const PROBE_ATTEMPTS = 3;
const PROBE_RETRY_MS = 500;
const EXIT_TIMEOUT_MS = 10_000;
const KILL_TIMEOUT_MS = 3_000;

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
 * The start identity of a process, which changes when its pid is reused: /proc on Linux, `ps lstart` on macOS and
 * Get-Process StartTime on Windows (all from state-lock.mjs). Returns null when it cannot be read.
 */
export function startTimeOf(pid) {
  const identity = processStartIdentity(pid);
  return identity === 'absent' ? null : identity;
}

/**
 * Whether the lock owner `pid` is still the process recorded with start time `recorded`. A record without a start time
 * field is not trusted. Where the start time cannot be read, the live pid is taken as the owner, so its lock is kept.
 */
export function ownsPid(pid, recorded) {
  if (!isAlive(pid)) return false;
  if (recorded === undefined) return false;
  const current = startTimeOf(pid);
  if (recorded === null || current === null) return true;
  return current === recorded;
}

/**
 * What a recorded managed Chrome is now: 'other' (not alive, recorded without a start time field, or alive with another
 * start time, so the pid was recycled), 'same' (alive with the recorded start time) or 'unknown' (alive, but its start time
 * cannot be read now or was not recorded). Only 'same' may be signalled; 'unknown' never starts a second Chrome.
 */
function recordedChromeState(pid, recorded) {
  if (!isAlive(pid) || recorded === undefined) return 'other';
  const current = startTimeOf(pid);
  if (recorded === null || current === null) return 'unknown';
  return current === recorded ? 'same' : 'other';
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** Carry the configured query parameters onto a discovered WebSocket endpoint that does not repeat them. */
function preserveEndpointQuery(discoveredUrl, configuredUrl) {
  const configured = new URL(configuredUrl);
  if (configured.search === '') return discoveredUrl;
  const target = new URL(discoveredUrl);
  const discoveredKeys = new Set(target.searchParams.keys());
  for (const [key, value] of configured.searchParams) {
    if (!discoveredKeys.has(key)) target.searchParams.append(key, value);
  }
  return target.href;
}

/** GET <base>/json/version with the token query kept and the path replaced. Returns webSocketDebuggerUrl. */
async function discoverWebSocket(base) {
  const versionUrl = new URL(base);
  versionUrl.pathname = '/json/version';
  let response;
  try {
    response = await fetch(versionUrl, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`cannot reach ${redactUrl(versionUrl.href)}: ${redactUrl(error.cause?.code ?? error.message)}`);
  }
  if (!response.ok) throw new Error(`${redactUrl(versionUrl.href)} answered HTTP ${response.status}`);
  const body = await response.json();
  if (typeof body.webSocketDebuggerUrl !== 'string') {
    throw new Error(`${redactUrl(versionUrl.href)} has no webSocketDebuggerUrl`);
  }
  return preserveEndpointQuery(body.webSocketDebuggerUrl, base);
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
  try {
    writeFileSync(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Keep the write error; a stray temp file is not the failure to report.
    }
    throw error;
  }
}

function leaseDir(stateRoot, profileName) {
  return join(stateRoot, profileName, 'leases');
}

/** Each launcher has its own lease: two launchers under one parent never share or release each other's file. */
function leaseName(ownerPid) {
  return `${ownerPid}-${process.pid}.json`;
}

function writeLease(stateRoot, profileName, ownerPid) {
  const dir = leaseDir(stateRoot, profileName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, leaseName(ownerPid)),
    JSON.stringify({ ownerPid, runPid: process.pid, createdAt: new Date().toISOString() }),
  );
}

function removeLease(stateRoot, profileName, ownerPid) {
  rmSync(join(leaseDir(stateRoot, profileName), leaseName(ownerPid)), { force: true });
}

/** Drop leases whose launcher or parent is gone and return the live ones. */
function liveLeases(stateRoot, profileName) {
  const dir = leaseDir(stateRoot, profileName);
  if (!existsSync(dir)) return [];
  const live = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    let lease = null;
    try {
      lease = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      lease = null;
    }
    if (lease && isAlive(lease.runPid) && isAlive(lease.ownerPid)) live.push(lease);
    else rmSync(path, { force: true });
  }
  return live;
}

/**
 * Run `fn` holding the lock directory. The owner file holds `pid startTime`, so a live pid that was reused by another
 * process does not keep the lock. A lock with no owner file yet is stale once its directory is older than STALE_LOCK_MS.
 */
async function withLock(lockPath, fn, timeoutMs = LOCK_TIMEOUT_MS) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(lockPath);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const judged = staleOwnerOf(lockPath);
      if (judged !== null && clearStaleLock(lockPath, judged)) continue;
      if (Date.now() > deadline) throw new Error(`browser profile lock is held: ${lockPath}`);
      await sleep(50);
    }
  }
  writeFileSync(join(lockPath, 'owner'), `${process.pid} ${startTimeOf(process.pid) ?? ''}`);
  try {
    return await fn();
  } finally {
    rmSync(lockPath, { recursive: true, force: true });
  }
}

const STALE_LOCK_MS = 10_000;

function readOwner(lockPath) {
  try {
    return readFileSync(join(lockPath, 'owner'), 'utf8').trim();
  } catch {
    return '';
  }
}

function isOlderThan(path, ms) {
  try {
    return statSync(path).mtimeMs < Date.now() - ms;
  } catch {
    return false;
  }
}

/**
 * The owner text of a lock that is stale, or null when the lock is live. A lock is stale when its owner is gone, or when it
 * has no owner file and was created long ago; that lock's owner text is the empty string.
 */
function staleOwnerOf(lockPath) {
  const owner = readOwner(lockPath);
  if (owner === '') return isOlderThan(lockPath, STALE_LOCK_MS) ? '' : null;
  // The pid is the text before the first space; the start time is the rest.
  const space = owner.indexOf(' ');
  const pid = Number(space < 0 ? owner : owner.slice(0, space));
  const start = space < 0 ? '' : owner.slice(space + 1);
  return ownsPid(pid, start === '' ? null : start) ? null : owner;
}

function directoryIdentity(path) {
  try {
    const stats = statSync(path, { bigint: true });
    return stats.isDirectory() ? { dev: stats.dev, ino: stats.ino } : null;
  } catch {
    return null;
  }
}

function sameDirectoryIdentity(left, right) {
  return left !== null && right !== null && left.dev === right.dev && left.ino === right.ino;
}

function tryCreateDirectoryLock(path) {
  try {
    mkdirSync(path);
  } catch {
    return false;
  }
  try {
    writeFileSync(join(path, 'owner'), `${process.pid} ${startTimeOf(process.pid) ?? ''}`);
  } catch {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      // The failed owner write cannot leave a lock this process claims.
    }
    return false;
  }
  return true;
}

/** Moves a stale directory aside after re-checking its exact identity and owner, then removes it. */
function evictStaleDirectory(lockPath, judged) {
  const before = directoryIdentity(lockPath);
  const owner = readOwner(lockPath);
  const after = directoryIdentity(lockPath);
  if (
    before === null ||
    after === null ||
    !sameDirectoryIdentity(before, after) ||
    owner !== judged ||
    staleOwnerOf(lockPath) !== judged
  ) {
    return false;
  }
  const aside = `${lockPath}.stale-${process.pid}-${Date.now()}`;
  try {
    renameSync(lockPath, aside);
  } catch {
    return false;
  }
  const stillJudged =
    sameDirectoryIdentity(directoryIdentity(aside), before) &&
    readOwner(aside) === judged &&
    (judged !== '' || isOlderThan(aside, STALE_LOCK_MS));
  if (!stillJudged) {
    try {
      renameSync(aside, lockPath);
    } catch {
      // The path was taken again; the renamed directory stays aside and is never read as a lock.
    }
    return false;
  }
  rmSync(aside, { recursive: true, force: true });
  return true;
}

/**
 * Removes a lock that `staleOwnerOf` judged stale; `judged` is the owner text it judged. Stale eviction is serialized by
 * an adjacent reaper lock, so another reaper cannot rename a replacement live lock away. While the reaper lock is held,
 * the main lock path exists until it is removed; a waiter can create a new lock only after the removal, and the reaper
 * never touches the path again. The renamed directory is removed only while it is still the judged lock: the same
 * directory identity, owner text, and (for a lock without an owner) stale age. Any other directory goes back.
 */
export function clearStaleLock(lockPath, judged) {
  const reapPath = `${lockPath}.reap`;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (tryCreateDirectoryLock(reapPath)) {
      try {
        return evictStaleDirectory(lockPath, judged);
      } finally {
        rmSync(reapPath, { recursive: true, force: true });
      }
    }
    const reapJudged = staleOwnerOf(reapPath);
    if (reapJudged === null || !evictStaleDirectory(reapPath, reapJudged)) return false;
  }
  return false;
}

/** A child that exited by code or by signal. Node sets exactly one of exitCode and signalCode when it has exited. */
function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

async function waitForVersion(base, child, startErrors, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (startErrors.length > 0) throw startErrors[0];
    if (hasExited(child)) {
      const how = child.signalCode !== null ? `killed by ${child.signalCode}` : `exit code ${child.exitCode}`;
      throw new Error(`Chrome exited before its DevTools endpoint came up (${how})`);
    }
    try {
      return await discoverWebSocket(base);
    } catch (error) {
      if (Date.now() > deadline) throw new Error(`Chrome did not open its DevTools endpoint: ${error.message}`);
      await sleep(100);
    }
  }
}

/** Ports that any profile's state file records: a port another profile's Chrome may hold is not offered again. */
function recordedPorts(stateRoot) {
  const ports = new Set();
  if (!existsSync(stateRoot)) return ports;
  for (const name of readdirSync(stateRoot)) {
    if (!name.endsWith('.json')) continue;
    const state = readState(stateRoot, name.slice(0, -'.json'.length));
    if (typeof state?.port === 'number') ports.add(state.port);
  }
  return ports;
}

/** Starts a managed Chrome. Its endpoint must answer within `timeoutMs`; a Chrome that does not is stopped before the throw. */
async function startChrome(profile, env, stateRoot, timeoutMs) {
  const { path: executable } = detectBrowser({ env });
  const port = await findFreePort({ exclude: recordedPorts(stateRoot) });
  const userDataDir = browserDataDir(profile.name);
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  const startErrors = [];
  const child = spawn(executable, buildChromeArgs({ port, userDataDir, headless: profile.headless }), {
    detached: true,
    stdio: 'ignore',
    env,
  });
  child.on('error', (error) => startErrors.push(error));
  child.unref();
  const starting = {
    chromePid: child.pid,
    chromeStart: startTimeOf(child.pid),
    port,
    webSocketDebuggerUrl: null,
    startedAt: new Date().toISOString(),
  };
  // The record goes down before the endpoint is awaited. A launcher killed during that wait leaves a record of its Chrome,
  // so the next session of this profile finds that Chrome, stops it, and starts its own.
  let recorded = false;
  try {
    writeState(stateRoot, profile.name, starting);
    recorded = true;
    const webSocketDebuggerUrl = await waitForVersion(`http://127.0.0.1:${port}`, child, startErrors, timeoutMs);
    // Without a start time no later run could tell this Chrome from a recycled pid. The child is still the one spawned
    // above, so it is stopped now.
    if (starting.chromeStart === null) {
      throw new Error('cannot read the start time of the Chrome just started; it was stopped, so the next run starts a clean one');
    }
    const state = { ...starting, webSocketDebuggerUrl };
    writeState(stateRoot, profile.name, state);
    return state;
  } catch (error) {
    // A Chrome that never answered holds the user-data-dir: stop it here and wait. Its record goes only once it is gone.
    if (!hasExited(child)) await stopAndWait(child.pid);
    if (recorded) rmSync(statePath(stateRoot, profile.name), { force: true });
    throw error;
  }
}

/**
 * A recorded managed Chrome is reusable when its DevTools endpoint answers and its process is the recorded one or its start
 * time cannot be read right now. A recorded pid that now belongs to another process is not signalled. A confirmed Chrome
 * whose endpoint does not answer is stopped; an unconfirmed one makes the run fail, so no second Chrome starts on the same
 * data directory. Resolves to the endpoint of a reusable Chrome, or null.
 */
async function managedReusable(state, stateRoot, profileName) {
  const status = recordedChromeState(state?.chromePid, state?.chromeStart);
  if (status === 'other') return null;
  // A busy Chrome can miss one probe, so it is probed a few times before it is judged unresponsive.
  for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt++) {
    try {
      return await discoverWebSocket(`http://127.0.0.1:${state.port}`);
    } catch {
      await sleep(PROBE_RETRY_MS);
    }
  }
  if (status === 'unknown') {
    throw new Error(
      `Chrome pid ${state.chromePid} of profile "${profileName}" is alive, but its start identity cannot be read and its ` +
        `DevTools endpoint on port ${state.port} does not answer; not starting a second Chrome on ${browserDataDir(profileName)}`,
    );
  }
  // Other live sessions may be using this Chrome: it is not stopped under them. Their leases keep it.
  if (liveLeases(stateRoot, profileName).length > 0) {
    throw new Error(
      `browser profile ${profileName} is in use by other sessions and its Chrome does not answer on port ${state.port}; ` +
        'stop those sessions first',
    );
  }
  await stopAndWait(state.chromePid);
  return null;
}

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}

/** Waits until `pid` has exited, for up to `timeoutMs`. Returns whether it has. */
async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (isAlive(pid) && Date.now() < deadline) await sleep(50);
  return !isAlive(pid);
}

/**
 * Stops a Chrome and returns once it has exited: SIGTERM, then SIGKILL when it has not left within EXIT_TIMEOUT_MS. Throws when
 * it is still alive after SIGKILL, so no replacement starts on a data directory the old process still holds.
 */
async function stopAndWait(pid) {
  signalPid(pid, 'SIGTERM');
  if (await waitForExit(pid, EXIT_TIMEOUT_MS)) return;
  signalPid(pid, 'SIGKILL');
  if (await waitForExit(pid, KILL_TIMEOUT_MS)) return;
  throw new Error(`Chrome ${pid} did not exit after SIGKILL; stop it by hand before starting this profile again`);
}

/**
 * Register a session with a profile and return the browser WebSocket endpoint to hand to Playwright MCP.
 * Managed profiles reuse a live Chrome or start one; attach profiles resolve cdpUrl.
 */
export async function acquireBrowser({
  profile,
  ownerPid,
  env,
  startTimeoutMs = START_TIMEOUT_MS,
  lockTimeoutMs = LOCK_TIMEOUT_MS,
}) {
  // Refused before anything is created under ~/.omc/browser. This covers the shared-session path as well as a new start.
  if (profile.mode === 'managed') refusePersonalProfile(profile, { env });
  const stateRoot = browserStateDir();
  mkdirSync(stateRoot, { recursive: true });
  return withLock(join(stateRoot, `${profile.name}.lock`), async () => {
    if (profile.mode === 'attach') {
      const wsEndpoint = await resolveAttachEndpoint(profile.cdpUrl);
      writeLease(stateRoot, profile.name, ownerPid);
      return { wsEndpoint, chromePid: null };
    }
    let state = readState(stateRoot, profile.name);
    let wsEndpoint = await managedReusable(state, stateRoot, profile.name);
    const startedChrome = wsEndpoint === null;
    if (startedChrome) {
      // Port choice and the Chrome start share one lock, so two profiles starting at once never pick the same port. The
      // name starts with a dot, which no profile name can, so it never equals a profile's own lock.
      state = await withLock(
        join(stateRoot, '.ports.lock'),
        () => startChrome(profile, env, stateRoot, startTimeoutMs),
        lockTimeoutMs,
      );
      wsEndpoint = state.webSocketDebuggerUrl;
    }
    try {
      // A reused record that a killed launcher left without its endpoint gets the endpoint that answered.
      if (!startedChrome && state.webSocketDebuggerUrl !== wsEndpoint) {
        writeState(stateRoot, profile.name, { ...state, webSocketDebuggerUrl: wsEndpoint });
      }
      writeLease(stateRoot, profile.name, ownerPid);
    } catch (error) {
      if (startedChrome) {
        try {
          await stopAndWait(state.chromePid);
        } catch (cleanupError) {
          const original = error instanceof Error ? error.message : String(error);
          const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          throw new Error(`${original}; failed to stop newly started Chrome ${state.chromePid}: ${detail}`, { cause: error });
        }
        rmSync(statePath(stateRoot, profile.name), { force: true });
      }
      throw error;
    }
    return { wsEndpoint, chromePid: state.chromePid };
  }, lockTimeoutMs);
}

/** Remove this session's lease. When no live lease remains, stop the managed Chrome and clear its state. */
export async function releaseBrowser({ profile, ownerPid }) {
  const stateRoot = browserStateDir();
  mkdirSync(stateRoot, { recursive: true });
  return withLock(join(stateRoot, `${profile.name}.lock`), async () => {
    removeLease(stateRoot, profile.name, ownerPid);
    if (liveLeases(stateRoot, profile.name).length > 0) return { stopped: false };
    if (profile.mode === 'managed') {
      const state = readState(stateRoot, profile.name);
      const status = recordedChromeState(state?.chromePid, state?.chromeStart);
      if (status === 'unknown') {
        // Neither signalled nor forgotten: the next run checks the process again.
        process.stderr.write(
          `browser-session: Chrome pid ${state.chromePid} for profile "${profile.name}" is alive but its start identity ` +
            `cannot be read. It was not signalled and its state is kept at ${statePath(stateRoot, profile.name)}. ` +
            `Profile directory: ${browserDataDir(profile.name)}\n`,
        );
        return { stopped: false };
      }
      // The state record stays when the Chrome cannot be stopped: it is the only pointer to that process.
      if (status === 'same') await stopAndWait(state.chromePid);
      rmSync(statePath(stateRoot, profile.name), { force: true });
    }
    rmSync(join(stateRoot, profile.name), { recursive: true, force: true });
    return { stopped: profile.mode === 'managed' };
  });
}

/** Current managed state for diagnostics: { running, port } or null when no state is recorded. */
export function managedState(profileName) {
  const state = readState(browserStateDir(), profileName);
  if (!state) return null;
  return { running: ownsPid(state.chromePid, state.chromeStart), port: state.port };
}
