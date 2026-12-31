/* global process, URL, fetch, AbortSignal, setTimeout */
/**
 * Shared browser sessions for the controlled browser launcher.
 *
 * The first session of a managed profile starts Chrome and records it in <browserStateDir()>/<profile>.json together
 * with its pid and start time. Later sessions attach to that Chrome. Each launcher holds a lease, named after its parent
 * pid and its own pid, and the lease is live while both processes are alive. When the last live lease is gone, the
 * launcher stops Chrome. A recorded pid is signalled only when its start time still matches, so a reused pid is left
 * alone. All state changes run under a lock directory, so two launchers cannot both start Chrome.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  browserDataDir,
  browserStateDir,
  buildChromeArgs,
  findFreePort,
  parseCdpUrl,
  redactUrl,
  profileExecutable,
  refusePersonalProfile,
} from './browser-profiles.mjs';
import { compareStartIdentity, recordedStartIdentity } from './state-lock.mjs';

// The first real Chrome launch on a cold CI runner has taken over 20 s to open its DevTools endpoint; the job's two
// observed failures exited at 21.9 s and 30.2 s (20 s wait plus stopping the still-running Chrome). Wait long enough for
// a cold start before the start is failed and the session's MCP connection closes.
const START_TIMEOUT_MS = 60_000;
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

/** The start identity of a process, which changes when its pid is reused (see recordedStartIdentity). Null when unreadable. */
export function startTimeOf(pid) {
  return recordedStartIdentity(pid);
}

/**
 * How the Chrome recorded for `pid` with start identity `recorded` stands now: 'gone' (no live process), 'same', 'other' (the pid
 * belongs to another process now) or 'unknown' (no identity recorded, or none readable now). Only 'same' is that Chrome.
 */
function chromeIdentity(pid, recorded) {
  if (!isAlive(pid)) return 'gone';
  return compareStartIdentity(pid, recorded);
}

/** Whether `pid` is the process recorded with start identity `recorded`. Only a recorded identity that reads back equal proves it. */
export function ownsPid(pid, recorded) {
  return chromeIdentity(pid, recorded) === 'same';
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

/** What the operator is told about a Chrome whose start identity cannot be read: which file to delete, and when. */
export function unverifiedChromeAdvice(pid, file) {
  return `If pid ${pid} is that Chrome, stop it by hand, then delete ${file}. If pid ${pid} is not that Chrome, delete ${file} and do not stop the process.`;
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
export async function withLock(lockPath, fn, timeoutMs = LOCK_TIMEOUT_MS) {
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
  // The start time can contain spaces (ps lstart), so the pid is the text before the first space only.
  const space = owner.indexOf(' ');
  const pid = Number(space < 0 ? owner : owner.slice(0, space));
  const start = space < 0 ? '' : owner.slice(space + 1);
  return lockOwnerLive(pid, start) ? null : owner;
}

/**
 * Whether a lock owner is alive. A live pid whose identity reads back different from the identity the owner recorded is
 * another process, so the lock is stale. An owner without a recorded identity, or whose identity cannot be read now, counts as
 * live: a lock is never taken from a process that may still hold it.
 */
export function lockOwnerLive(pid, start) {
  const identity = chromeIdentity(pid, start);
  return identity === 'same' || identity === 'unknown';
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

/** The start identity of a Chrome this launcher has just spawned. A read can fail transiently, so it is read a few times. */
async function identityOfNewChild(pid) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const identity = recordedStartIdentity(pid);
    if (identity !== null) return identity;
    await sleep(100);
  }
  return null;
}

/** Starts a managed Chrome. Its endpoint must answer within `timeoutMs`; a Chrome that does not is stopped before the throw. */
async function startChrome(profile, env, stateRoot, timeoutMs) {
  const { path: executable } = profileExecutable(profile, env);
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
  if (child.pid === undefined) throw new Error(`Chrome could not be started from ${executable}`);
  // A record without a start identity could never be told from a reused pid, so a Chrome whose identity cannot be read is stopped.
  const chromeStart = await identityOfNewChild(child.pid);
  if (chromeStart === null) {
    await stopAndWait(child.pid, () => !hasExited(child));
    throw new Error(`cannot read the start identity of the new Chrome ${child.pid}; it was stopped and not recorded`);
  }
  const starting = {
    chromePid: child.pid,
    chromeStart,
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
    const state = { ...starting, webSocketDebuggerUrl };
    writeState(stateRoot, profile.name, state);
    return state;
  } catch (error) {
    // A Chrome that never answered holds the user-data-dir: stop it here and wait. Its record goes only once it is gone.
    if (!hasExited(child)) await stopAndWait(child.pid, () => !hasExited(child));
    if (recorded) rmSync(statePath(stateRoot, profile.name), { force: true });
    throw error;
  }
}

/**
 * A recorded managed Chrome is reusable when its DevTools endpoint answers and it is still the recorded process, or when its
 * identity cannot be read and its endpoint answers. A pid that now belongs to another process is not this Chrome, so its record
 * is replaced by a new start. Resolves to the endpoint of a reusable Chrome, or null when a new one must start.
 */
async function managedReusable(state, stateRoot, profileName) {
  if (!state) return null;
  const identity = chromeIdentity(state.chromePid, state.chromeStart);
  if (identity === 'gone' || identity === 'other') return null;
  // A busy Chrome can miss one probe, so it is probed a few times before it is judged unresponsive.
  for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt++) {
    try {
      return await discoverWebSocket(`http://127.0.0.1:${state.port}`);
    } catch {
      await sleep(PROBE_RETRY_MS);
    }
  }
  if (identity === 'unknown') {
    // Neither signalled nor overwritten: the record stays until the operator decides which process and file to remove.
    const file = statePath(stateRoot, profileName);
    throw new Error(
      `Chrome ${state.chromePid} of browser profile ${profileName} has no readable start identity and does not answer on port ${state.port}; ` +
        `its state file ${file} is kept. ${unverifiedChromeAdvice(state.chromePid, file)}`,
    );
  }
  // Other live sessions may be using this Chrome: it is not stopped under them. Their leases keep it.
  if (liveLeases(stateRoot, profileName).length > 0) {
    throw new Error(
      `browser profile ${profileName} is in use by other sessions and its Chrome does not answer on port ${state.port}; ` +
        'stop those sessions first',
    );
  }
  await stopAndWait(state.chromePid, () => chromeIdentity(state.chromePid, state.chromeStart) === 'same');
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
 * Stops a Chrome and returns once it has exited: SIGTERM, then SIGKILL when it has not left within its timeout. `stillOurs` is
 * asked right before each signal, so a pid that was reused, or whose identity cannot be confirmed now, is never signalled. Throws
 * when the process is still alive after SIGKILL, so no replacement starts on a data directory the old process still holds.
 */
async function stopAndWait(pid, stillOurs) {
  for (const [signal, timeoutMs] of [
    ['SIGTERM', EXIT_TIMEOUT_MS],
    ['SIGKILL', KILL_TIMEOUT_MS],
  ]) {
    if (!isAlive(pid)) return;
    if (!stillOurs()) {
      // The Chrome may have exited while its identity was read: an exit is not a reused pid.
      if (!isAlive(pid)) return;
      throw new Error(`pid ${pid} is not confirmed to be the recorded Chrome; it was not signalled`);
    }
    signalPid(pid, signal);
    if (await waitForExit(pid, timeoutMs)) return;
  }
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
          await stopAndWait(state.chromePid, () => chromeIdentity(state.chromePid, state.chromeStart) === 'same');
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

/**
 * Remove this session's lease. When no live lease remains, stop the managed Chrome and clear its state. Returns { stopped,
 * unstoppedPid, unstoppedFile }: unstoppedPid is set when the Chrome's identity cannot be read; it is not signalled, its record is
 * kept, and unstoppedFile is that record's path.
 */
export async function releaseBrowser({ profile, ownerPid }) {
  const stateRoot = browserStateDir();
  mkdirSync(stateRoot, { recursive: true });
  return withLock(join(stateRoot, `${profile.name}.lock`), async () => {
    removeLease(stateRoot, profile.name, ownerPid);
    if (liveLeases(stateRoot, profile.name).length > 0) return { stopped: false };
    let unstoppedPid = null;
    if (profile.mode === 'managed') {
      const state = readState(stateRoot, profile.name);
      const identity = state ? chromeIdentity(state.chromePid, state.chromeStart) : 'gone';
      if (identity === 'unknown') {
        // The record stays: its pid is the only pointer to a process whose identity cannot be checked.
        unstoppedPid = state.chromePid;
      } else {
        if (identity === 'same') {
          await stopAndWait(state.chromePid, () => chromeIdentity(state.chromePid, state.chromeStart) === 'same');
        }
        rmSync(statePath(stateRoot, profile.name), { force: true });
      }
    }
    rmSync(join(stateRoot, profile.name), { recursive: true, force: true });
    if (unstoppedPid !== null) return { stopped: false, unstoppedPid, unstoppedFile: statePath(stateRoot, profile.name) };
    return { stopped: profile.mode === 'managed' };
  });
}

/**
 * Current managed state for diagnostics: { running, unverified, pid, port, file } or null when no state is recorded. `unverified` is
 * a record whose Chrome has no readable start identity.
 */
export function managedState(profileName) {
  const state = readState(browserStateDir(), profileName);
  if (!state) return null;
  const identity = chromeIdentity(state.chromePid, state.chromeStart);
  return { running: identity === 'same', unverified: identity === 'unknown', pid: state.chromePid, port: state.port, file: statePath(browserStateDir(), profileName) };
}
