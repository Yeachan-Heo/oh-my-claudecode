/* global process */
// The Firefox that the hub drives. It is adopted when a Firefox already runs on the profile, and launched otherwise. Both end in
// one Firefox object: a Marionette connection that stays open for the whole session, and the WebDriver BiDi socket of that session.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { isAlive } from '../lib/browser-session.mjs';
import { FIREFOX_PROFILE_DIR } from '../lib/firefox-hub-protocol.mjs';
import { firefoxRunning } from '../lib/firefox-running.mjs';
import { connectMarionette } from './marionette.mjs';

const MAX_PAYLOAD = 536870912;
const SESSION = { webSocketUrl: true, unhandledPromptBehavior: 'ignore' };
const BUSY = Symbol('busy');
const BUSY_STEP_MS = 250;
const BUSY_WAIT_MS = 5000;
const START_STEP_MS = 250;
const RUNNING_WAIT_MS = 10000;
const QUIT_STEP_MS = 100;
export const SESSION_LIMIT_MS = 10000;
const RESCUE_MS = 60000;
const RESCUE_QUIT_MS = 30000;
const LOST = 'omc-browser: the connection to Firefox was lost';
const USER_PREFS = [
  ['browser.startup.page', 0],
  ['dom.confirm_repost.testing.always_accept', true],
  ['browser.sessionstore.resume_from_crash', false],
  ['browser.warnOnQuit', false],
  ['browser.shell.checkDefaultBrowser', false],
  ['datareporting.policy.dataSubmissionPolicyBypassNotification', true],
];

function coded(code, message) {
  return Object.assign(new Error(message), { code });
}

function profileDir(dataDir) {
  return join(dataDir, FIREFOX_PROFILE_DIR);
}

// The port that the running Firefox wrote, or null when the file is missing or holds no port number.
function readPort(dataDir) {
  let text;
  try {
    text = readFileSync(join(profileDir(dataDir), 'MarionetteActivePort'), 'utf8').trim();
  } catch {
    return null;
  }
  return /^\d+$/.test(text) ? Number(text) : null;
}

// The uids of the listeners on `port`, read from /proc/net/tcp and /proc/net/tcp6 on Linux. State 0A is LISTEN, and the uid is the
// eighth field of a line. Throws when neither file can be read, since then the owner of the port is unknown.
function listenerUids(port) {
  const uids = [];
  let readable = 0;
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let lines;
    try {
      lines = readFileSync(file, 'utf8').split('\n').slice(1);
    } catch {
      continue;
    }
    readable += 1;
    for (const line of lines) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 8 || fields[3] !== '0A') continue;
      if (Number.parseInt(fields[1].slice(fields[1].lastIndexOf(':') + 1), 16) === port) uids.push(Number(fields[7]));
    }
  }
  if (readable === 0) throw new Error('omc-browser: /proc/net/tcp cannot be read, so the owner of the Firefox port is unknown');
  return uids;
}

// On Linux, whether a listener of this user holds the port. A listener of another user throws, because that program is not our
// Firefox. Nothing listening gives false, and the caller decides what that means. Other systems give true without a check.
function portOwnedHere(port, listeners) {
  if (process.platform !== 'linux') return true;
  const uids = listeners(port);
  if (uids.some((uid) => uid !== process.getuid())) {
    throw new Error(`omc-browser: port ${port} is held by another user; Firefox is not taken over`);
  }
  return uids.length > 0;
}

// Whether two paths name one folder. On Windows the case of letters does not count.
function sameFolder(a, b) {
  try {
    const left = realpathSync(a);
    const right = realpathSync(b);
    return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
  } catch {
    return false;
  }
}

/**
 * Runs `work` under the session limit. When it has not settled within `timeoutMs`, the result is the error that Firefox did not
 * answer. The work itself is not cancelled here; the caller closes what it holds.
 */
export function limited(work, timeoutMs = SESSION_LIMIT_MS) {
  let timer = null;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(coded('unknown error', `omc-browser: Firefox did not answer within ${timeoutMs / 1000} s`));
    }, timeoutMs);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

// Starts the session on a Marionette connection and opens the BiDi socket of that session, within one limit. On failure the
// connection and the socket are closed.
async function takeSession(marionette, timeoutMs) {
  let socket = null;
  const take = async () => {
    const session = await marionette.call('WebDriver:NewSession', SESSION);
    socket = new WebSocket(session.capabilities.webSocketUrl, { perMessageDeflate: false, maxPayload: MAX_PAYLOAD });
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    return { session, socket };
  };
  try {
    return await limited(take(), timeoutMs);
  } catch (error) {
    marionette.close();
    socket?.terminate();
    throw error;
  }
}

// Ends the session on a Marionette connection. A failure, or a session that never answers, does not stop the caller.
async function deleteSession(marionette) {
  await limited(marionette.call('WebDriver:DeleteSession', {}).catch(() => {})).catch(() => {});
}

// Whether a child that this process started has not exited. Node sets exitCode or signalCode once it has.
function running(child) {
  return child.exitCode === null && child.signalCode === null;
}

// Sends SIGTERM to a child that this process started, unless it has exited.
function terminate(child) {
  if (running(child)) child.kill('SIGTERM');
}

// Builds the Firefox object over a session. Every send that waits is rejected once the Marionette connection or the socket closes.
function wrapFirefox({ marionette, socket, session, launched }) {
  const capabilities = session.capabilities;
  const pid = capabilities['moz:processID'];
  const pending = new Map();
  const eventHandlers = [];
  const closeHandlers = [];
  let nextId = 1;
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    for (const waiter of pending.values()) waiter.reject(coded('unknown error', LOST));
    pending.clear();
    marionette.close();
    socket.terminate();
    for (const handler of closeHandlers) handler();
  }

  marionette.onClose(close);
  socket.on('error', () => {});
  socket.on('close', close);
  socket.on('message', (data) => {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (message.type === 'event') {
      for (const handler of eventHandlers) handler(message);
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.type === 'success') waiter.resolve(message.result);
    else waiter.reject(coded(message.error, message.message));
  });

  return {
    pid,
    headless: capabilities['moz:headless'],
    sessionId: session.sessionId,
    capabilities,
    launched,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        if (closed) {
          reject(coded('unknown error', LOST));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    onEvent(handler) {
      eventHandlers.push(handler);
    },
    onClose(handler) {
      if (closed) handler();
      else closeHandlers.push(handler);
    },
    async quit({ timeoutMs = 30000 } = {}) {
      marionette.call('Marionette:Quit', { flags: ['eAttemptQuit'] }).catch(() => {});
      const deadline = Date.now() + timeoutMs;
      while (isAlive(pid) && Date.now() < deadline) await sleep(QUIT_STEP_MS);
      return !isAlive(pid);
    },
    // Ends the session and closes its connections. Firefox keeps running.
    async endSession() {
      await deleteSession(marionette);
      close();
    },
    close,
  };
}

// One attempt to take over the running Firefox. Resolves with the Firefox, with null when there is none to take, or with BUSY when
// the port closes before its greeting, which another client holding the port causes. A session that Firefox refuses throws its own error.
async function adoptOnce(port, dataDir, timeoutMs) {
  let marionette;
  try {
    marionette = await connectMarionette(port);
  } catch (error) {
    return error.code === 'BUSY' ? BUSY : null;
  }
  const { session, socket } = await takeSession(marionette, timeoutMs);
  if (!sameFolder(session.capabilities['moz:profile'], profileDir(dataDir))) {
    await deleteSession(marionette);
    socket.terminate();
    marionette.close();
    return null;
  }
  return wrapFirefox({ marionette, socket, session, launched: false });
}

/**
 * Takes over the Firefox that already runs on the profile, through the Marionette port it wrote. Resolves with null when no Firefox
 * runs on the profile, when nothing listens on its port, or when its session belongs to another profile. Throws when a program of
 * another user listens on the port, when another program keeps the port busy, when Firefox refuses the session with its own error,
 * or when Firefox does not answer the session within `timeoutMs`. macOS has no check of the running Firefox here: its lock is not
 * readable from Node.
 */
export async function adoptFirefox({ dataDir, timeoutMs = SESSION_LIMIT_MS, listeners = listenerUids }) {
  if (process.platform !== 'darwin' && !firefoxRunning(dataDir)) return null;
  const port = readPort(dataDir);
  if (port === null) return null;
  const deadline = Date.now() + BUSY_WAIT_MS;
  for (;;) {
    // The owner of the port is checked before every connection, so a port that changes owner while we wait is not connected to.
    if (!portOwnedHere(port, listeners)) return null;
    const result = await adoptOnce(port, dataDir, timeoutMs);
    if (result !== BUSY) return result;
    if (Date.now() >= deadline) {
      throw new Error(`omc-browser: ${dataDir} is controlled by another program; close that Firefox and retry`);
    }
    await sleep(BUSY_STEP_MS);
  }
}

// One attempt to reach the Firefox that was just launched. Resolves with null while it is not ready. A port of another user throws.
async function startOnce(dataDir, timeoutMs, listeners) {
  const port = readPort(dataDir);
  if (port === null || !portOwnedHere(port, listeners)) return null;
  let marionette;
  try {
    marionette = await connectMarionette(port);
  } catch {
    return null;
  }
  try {
    const { session, socket } = await takeSession(marionette, timeoutMs);
    return wrapFirefox({ marionette, socket, session, launched: true });
  } catch {
    return null;
  }
}

// Waits until no Firefox runs on the profile, for at most RUNNING_WAIT_MS.
async function waitForExit(dataDir) {
  const deadline = Date.now() + RUNNING_WAIT_MS;
  while (firefoxRunning(dataDir)) {
    if (Date.now() >= deadline) throw new Error(`omc-browser: ${dataDir} is used by another Firefox; close it and retry`);
    await sleep(START_STEP_MS);
  }
}

// Asks the Firefox on `port` to quit through a session of its own, since Firefox does not act on Marionette:Quit without one.
// Resolves with whether it quit. Throws when the port is not ours to use, or when the session cannot be taken.
async function quitThrough(port, { rescueSessionMs, rescueQuitMs, listeners }) {
  if (!portOwnedHere(port, listeners)) throw new Error('omc-browser: nothing listens on the Firefox port');
  const marionette = await connectMarionette(port);
  const { session, socket } = await takeSession(marionette, rescueSessionMs);
  const firefox = wrapFirefox({ marionette, socket, session, launched: true });
  const quit = await firefox.quit({ timeoutMs: rescueQuitMs });
  firefox.close();
  return quit;
}

// Finishes a launch that did not start in time, in the background. It never rejects. A window is left to the next takeover, since the
// user may already see it. A headless Firefox is quit through a session; when that cannot be done it is ended with SIGTERM, unless the
// session belongs to another client.
async function rescue(child, dataDir, headless, { rescueMs, rescueSessionMs, rescueQuitMs, listeners }) {
  if (!headless) return;
  try {
    const deadline = Date.now() + rescueMs;
    let port = readPort(dataDir);
    while (port === null && running(child) && Date.now() < deadline) {
      await sleep(START_STEP_MS);
      port = readPort(dataDir);
    }
    if (port === null) {
      terminate(child);
      return;
    }
    if (!(await quitThrough(port, { rescueSessionMs, rescueQuitMs, listeners }))) terminate(child);
  } catch (error) {
    if (error.code !== 'session not created') terminate(child);
  }
}

/**
 * Starts a Firefox for the profile and resolves once its session is up. Throws when no executable is given, when another Firefox
 * still runs on the profile, when the spawn fails, when a program of another user listens on the port, or when the session is not up
 * within `timeoutMs`. A Firefox that a failed launch started is ended. The timeout error names the pid and carries `rescue`, a promise
 * that never rejects and settles when the background rescue of that Firefox has ended; the hub waits for it before it leaves.
 */
export async function launchFirefox({
  dataDir,
  firefoxPath,
  headless,
  timeoutMs = 40000,
  rescueMs = RESCUE_MS,
  rescueSessionMs = SESSION_LIMIT_MS,
  rescueQuitMs = RESCUE_QUIT_MS,
  listeners = listenerUids,
}) {
  if (firefoxPath === null) {
    throw new Error('omc-browser: no Firefox executable found; install Firefox or set the executablePath of the profile');
  }
  await waitForExit(dataDir);
  const folder = profileDir(dataDir);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  rmSync(join(folder, 'MarionetteActivePort'), { force: true });
  writeFileSync(
    join(folder, 'user.js'),
    USER_PREFS.map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});\n`).join(''),
  );

  const args = ['--no-remote', '--profile', folder, '--marionette', '--remote-debugging-port=0'];
  if (headless) args.push('--headless');
  args.push('about:blank');
  const child = spawn(firefoxPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: homedir(),
    env: { ...process.env, MOZ_DISABLE_UPDATE_PROCESSING: '1', MOZ_MARIONETTE_PREF_STATE_ACROSS_RESTARTS: '{"marionette.port":0}' },
  });
  child.on('error', () => {});
  child.unref();
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });

  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      const firefox = await startOnce(dataDir, deadline - Date.now(), listeners);
      if (firefox) return firefox;
      if (Date.now() >= deadline) break;
      await sleep(START_STEP_MS);
    }
  } catch (error) {
    // The port is not ours to use, so the Firefox this launch started is ended and the error is passed on.
    terminate(child);
    throw error;
  }
  const rescueOptions = { rescueMs, rescueSessionMs, rescueQuitMs, listeners };
  throw Object.assign(new Error(`omc-browser: Firefox pid ${child.pid} did not start within ${timeoutMs / 1000} s`), {
    rescue: rescue(child, dataDir, headless, rescueOptions),
  });
}
