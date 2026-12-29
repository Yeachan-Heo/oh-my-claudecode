/* global process, console */
// The launcher's side of the Firefox hub. It opens two loopback ports for one agent, registers the agent with the hub of the profile
// (starting the hub when none runs), and carries the bytes of every launcher connection to the hub. The ports stay the same when the
// hub is restarted: only the registration changes.
import { spawn } from 'node:child_process';
import { closeSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { browserDataDir, refusePersonalProfile } from './browser-profiles.mjs';
import { firefoxRunning } from './firefox-running.mjs';
import { isAlive, lockOwnerLive, ownsPid, startTimeOf, withLock } from './browser-session.mjs';
import { HUB_PROTOCOL, hubPaths, readHubState, readLine, sendLine } from './firefox-hub-protocol.mjs';
import { peerAllowed } from './peer-uid.mjs';

const OWNER_FILE = 'omc-owner.json';
const ATTACH_MS = 20000;
const START_MS = 15000;
const EXIT_MS = 10000;
const RETRY_MS = 100;
const LINE_MS = 5000;
const STABLE_MS = 10000; // a registration that lived this long does not count as a quick drop
const QUICK_DROPS = 3; // this many quick drops in a row: the launcher waits for the next agent connection
const OLD_HUB_BUSY = 'omc-browser: an older Firefox hub still serves other sessions; close those Claude Code sessions and start again';
const STOPPED = 'the Firefox hub stopped and could not be started again';
const NEWER_HUB = 'omc-browser: the Firefox hub of this profile is newer than this session; start this session again';

// The variables that a hub may get. Anything else of the session stays with the session.
const norm = (name) => (process.platform === 'win32' ? name.toUpperCase() : name);
const HUB_ENV_NAMES = new Set(
  [
    'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR',
    'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS',
    'LANG', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
    'CLAUDE_CONFIG_DIR',
  ].map(norm),
);
const HUB_ENV_PREFIXES = ['XDG_', 'LC_', 'OMC_FIREFOX_HUB_'].map(norm);

// The environment of a hub: the names above, and the prefixes above, with the values of the session.
function hubEnv(env) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const key = norm(name);
    if (HUB_ENV_NAMES.has(key) || HUB_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) out[name] = value;
  }
  return out;
}

const closedError = () => new Error('the Firefox hub session is closed');

const PROFILE_LOCK_MS = 30000; // the wait of withLock when no signal is given: browser-session's default

function abortError(signal) {
  return signal.reason instanceof Error ? signal.reason : Object.assign(new Error('the Firefox hub session was aborted'), { name: 'AbortError' });
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

// Runs `fn` under the profile lock. Without a signal this is withLock. With one, the wait is made of short turns, so that an abort
// ends it within one turn; the lock is held only while `fn` runs.
async function lockProfile(lockPath, fn, signal) {
  if (signal === undefined) return withLock(lockPath, fn);
  const deadline = Date.now() + PROFILE_LOCK_MS;
  for (;;) {
    throwIfAborted(signal);
    let entered = false;
    try {
      return await withLock(lockPath, () => {
        entered = true;
        return fn();
      }, 0);
    } catch (error) {
      // withLock throws this text only when the lock stays held; any other failure, or the end of the wait, is passed on.
      if (entered || Date.now() >= deadline || !error.message.startsWith('browser profile lock is held')) throw error;
    }
    // Reading the lock's owner starts a program on macOS and Windows, so withLock gives up before its own pause: pause here, or no signal gets in.
    await sleep(RETRY_MS);
  }
}

// The line of the hub log that names the failure. Node ends every crash with a "Node.js v..." line, and that is not the reason.
function failureText(path) {
  let lines;
  try {
    lines = readFileSync(path, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !/^Node\.js v\d/.test(line));
  } catch {
    return null;
  }
  const named = lines.filter((line) => /omc-browser:|Error\b/.test(line));
  const text = named.length > 0 ? named[named.length - 1] : lines[lines.length - 1];
  if (text === undefined) return null;
  return text.startsWith('omc-browser:') ? text : `omc-browser: ${text}`;
}

// Whether the owner file of a profile copy names a live process.
function ownerLive(dir) {
  let owner;
  try {
    owner = JSON.parse(readFileSync(join(dir, OWNER_FILE), 'utf8'));
  } catch {
    return false;
  }
  return Number.isSafeInteger(owner?.pid) && lockOwnerLive(owner.pid, typeof owner.start === 'string' ? owner.start : '');
}

// Removes the profile copies of sessions that no live process owns, then the sessions folder when that leaves it empty.
function sweepCopies(dataDir) {
  const sessions = `${dataDir}.sessions`;
  let names;
  try {
    names = readdirSync(sessions);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`omc-browser: cannot read the profile copies in ${sessions}: ${error.message}`);
    return;
  }
  for (const name of names) {
    const dir = join(sessions, name);
    // A copy whose owner is gone stays while a Firefox still runs on it.
    if (ownerLive(dir) || firefoxRunning(dir)) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      console.error(`omc-browser: cannot remove the profile copy ${dir}: ${error.message}`);
    }
  }
  try {
    rmdirSync(sessions);
  } catch (error) {
    if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') console.error(`omc-browser: cannot remove ${sessions}: ${error.message}`);
  }
}

// The start of a hub that a launcher spawned: the pid and the start identity of that process. Written under the lock, removed when the
// hub is up or when its process is gone.
function readStarting(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return Number.isSafeInteger(value?.pid) && typeof value?.start === 'string' ? value : null;
  } catch {
    return null;
  }
}

function startingLive(starting) {
  return starting !== null && lockOwnerLive(starting.pid, starting.start);
}

// Ends a hub that another launcher started and did not finish its start. SIGTERM: the hub has no handler for it, so the hub ends at once
// and does not ask Firefox to quit. A Firefox that the hub started is detached and keeps running on the profile. A pid whose identity
// is not proven is left alone: it may belong to any process of the user.
function endStarting(starting) {
  if (!ownsPid(starting.pid, starting.start)) return;
  try {
    process.kill(starting.pid, 'SIGTERM');
  } catch {
    // already gone
  }
}

// Connects to the hub, sends one line and reads the reply line. Resolves with the reply, the socket, which stays open, and the bytes
// that came after the reply line. Rejects when nothing listens or the reply does not come in time. The socket is in `pending` until the
// exchange ends, so that its owner can end it.
async function exchange(port, line, pending = new Set()) {
  const socket = net.connect(port, '127.0.0.1');
  pending.add(socket);
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
      socket.once('close', () => reject(new Error('the connection to the hub closed')));
    });
    socket.on('error', () => socket.destroy());
    sendLine(socket, line);
    const { value, rest } = await readLine(socket, { timeoutMs: LINE_MS });
    return { reply: value, socket, rest };
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    pending.delete(socket);
  }
}

// One agent's link to the hub: the registration that the lanes use, and the one connection that keeps it alive.
class HubLink {
  #options;
  #link = null;
  #pending = null;
  #exchanges = new Set(); // hub connections that are not answered yet; close ends them
  #closed = false;
  #quick = 0; // drops in a row that came soon after a registration
  #retry = null;

  constructor(options) {
    this.#options = options;
  }

  // Connects and registers once, at the start of the session. A failure is thrown to the caller. An aborted signal ends the waiting,
  // which the caller ends with close.
  async open(signal) {
    this.#adopt(await this.#attach(signal));
  }

  // The live registration. When there is none, connects again; concurrent callers share that one attempt. A failed attempt
  // is reported once and rejects. An agent connection asks again, so the quick drops count from zero.
  ensure() {
    this.#quick = 0;
    return this.#connect();
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#retry);
    this.#retry = null;
    for (const socket of this.#exchanges) socket.destroy();
    this.#exchanges.clear();
    const link = this.#link;
    this.#link = null;
    link?.socket.destroy();
  }

  #exchange(port, line) {
    return exchange(port, line, this.#exchanges);
  }

  #connect() {
    if (this.#closed) return Promise.reject(closedError());
    if (this.#link !== null) return Promise.resolve(this.#link);
    if (this.#pending === null) {
      this.#pending = this.#attach()
        .then(
          (link) => {
            this.#adopt(link);
            return link;
          },
          (error) => {
            if (!this.#closed) console.error(`omc-browser: ${STOPPED}; see ${this.#options.logPath}`);
            throw error;
          },
        )
        .finally(() => {
          this.#pending = null;
        });
    }
    return this.#pending;
  }

  #attach(signal) {
    return lockProfile(this.#options.lockPath, () => this.#attachLocked(), signal);
  }

  #adopt(link) {
    if (this.#closed) {
      link.socket.destroy();
      throw closedError();
    }
    this.#link = link;
    link.socket.on('error', () => {});
    link.socket.on('close', () => this.#dropped(link));
  }

  // The registration went away. A drop that comes soon after a registration is retried a few times, with a growing pause; after that
  // the launcher waits for the next agent connection.
  #dropped(link) {
    if (this.#link === link) this.#link = null;
    if (this.#closed) return;
    this.#quick = Date.now() - link.since >= STABLE_MS ? 1 : this.#quick + 1;
    if (this.#quick >= QUICK_DROPS) return;
    clearTimeout(this.#retry);
    this.#retry = setTimeout(
      () => {
        this.#retry = null;
        this.#connect().catch(() => {});
      },
      this.#quick === 1 ? 0 : RETRY_MS * 2 ** (this.#quick - 1),
    );
  }

  // Runs under the profile lock. Uses the hub that is live, waits for a hub that another launcher is starting, and starts one when
  // neither is.
  async #attachLocked() {
    const deadline = Date.now() + ATTACH_MS;
    for (;;) {
      if (this.#closed) throw closedError();
      const state = readHubState(this.#options.statePath);
      if (state !== null && lockOwnerLive(state.pid, state.start)) {
        if (state.protocol < HUB_PROTOCOL) {
          await this.#retire(state);
        } else if (state.protocol > HUB_PROTOCOL) {
          throw new Error(NEWER_HUB);
        } else {
          const link = await this.#register(state);
          if (link !== null) return link;
        }
      } else {
        const starting = readStarting(this.#options.startingPath);
        if (startingLive(starting)) {
          const link = await this.#awaitStarting(starting);
          if (link !== null) return link;
        }
        if (state !== null) rmSync(this.#options.statePath, { force: true });
        rmSync(this.#options.startingPath, { force: true });
        return this.#start();
      }
      if (Date.now() >= deadline) throw new Error(`omc-browser: the Firefox hub did not answer; see ${this.#options.logPath}`);
      await sleep(RETRY_MS);
    }
  }

  // Asks a hub of an older protocol to stop, and waits for it to leave. A hub that still serves sessions refuses, and that is reported.
  async #retire(state) {
    let exchanged;
    try {
      exchanged = await this.#exchange(state.port, { token: state.token, op: 'shutdown' });
    } catch {
      return;
    }
    const { reply, socket } = exchanged;
    socket.destroy();
    if (reply.ok !== true) {
      if (reply.error === 'busy') throw new Error(OLD_HUB_BUSY);
      throw new Error(`omc-browser: the older Firefox hub refused to stop: ${reply.error}`);
    }
    const deadline = Date.now() + EXIT_MS;
    while (isAlive(state.pid) && Date.now() < deadline && !this.#closed) await sleep(RETRY_MS);
  }

  // Registers the agent with the hub of the state. Resolves with null when the hub does not answer.
  async #register(state) {
    let exchanged;
    try {
      exchanged = await this.#exchange(state.port, {
        protocol: HUB_PROTOCOL,
        token: state.token,
        op: 'register',
        wsPort: this.#options.wsPort,
        headless: Boolean(this.#options.profile.headless),
        firefoxPath: this.#options.firefoxPath ?? null,
      });
    } catch {
      return null;
    }
    const { reply, socket } = exchanged;
    if (reply.ok !== true) {
      socket.destroy();
      throw new Error(`omc-browser: the Firefox hub refused the session: ${reply.error}`);
    }
    socket.resume();
    if (reply.warning) console.error(`omc-browser: ${reply.warning}`);
    return { agent: reply.agent, port: state.port, token: state.token, socket, since: Date.now() };
  }

  // Waits, within the start limit, for the hub that another launcher is starting. Resolves with its registration, or with null when
  // that process is gone. A hub that is not up at the limit is ended, and the start fails.
  async #awaitStarting(starting) {
    const deadline = Date.now() + START_MS;
    for (;;) {
      if (this.#closed) throw closedError();
      if (!startingLive(starting)) return null;
      const state = readHubState(this.#options.statePath);
      if (state !== null && state.pid === starting.pid) {
        const link = await this.#register(state);
        if (link !== null) {
          rmSync(this.#options.startingPath, { force: true });
          return link;
        }
      }
      if (Date.now() >= deadline) {
        endStarting(starting);
        rmSync(this.#options.startingPath, { force: true });
        throw new Error(`omc-browser: the Firefox hub did not start; see ${this.#options.logPath}`);
      }
      await sleep(RETRY_MS);
    }
  }

  // Starts a hub for the profile and waits until it has written its state and taken this agent. An exit before that fails with the
  // failure line of the hub log. A hub that is still not up at the limit is ended.
  async #start() {
    if (this.#closed) throw closedError();
    const { profile, env } = this.#options;
    const script = env.OMC_FIREFOX_HUB_SCRIPT || join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bridge', 'firefox-hub.cjs');
    // The log of the previous start moves aside, so that this start does not erase it.
    try {
      renameSync(this.#options.logPath, `${this.#options.logPath}.previous`);
    } catch {
      // there is no earlier log
    }
    const log = openSync(this.#options.logPath, 'w', 0o600);
    let child;
    try {
      child = spawn(process.execPath, [script, '--profile', profile.name], {
        detached: true,
        stdio: ['ignore', log, log],
        windowsHide: true,
        cwd: homedir(),
        env: hubEnv(env),
      });
    } finally {
      closeSync(log);
    }
    let exit = null;
    child.once('exit', (code, signal) => {
      exit = { code, signal };
    });
    child.once('error', (error) => {
      exit = { error };
    });
    child.unref();
    // Written at once, under the lock, with the pid alone: if this launcher is killed from here on, the next one waits for this hub
    // instead of starting another. The start identity follows as soon as it is read.
    const starting = Number.isInteger(child.pid) ? { pid: child.pid, start: '' } : null;
    if (starting !== null) {
      writeFileSync(this.#options.startingPath, JSON.stringify(starting));
      starting.start = startTimeOf(child.pid) ?? '';
      writeFileSync(this.#options.startingPath, JSON.stringify(starting));
    }
    const deadline = Date.now() + START_MS;
    for (;;) {
      if (this.#closed) throw closedError();
      if (exit !== null) {
        rmSync(this.#options.startingPath, { force: true });
        throw new Error(`${failureText(this.#options.logPath) ?? 'omc-browser: the Firefox hub did not start'}; see ${this.#options.logPath}`);
      }
      const state = readHubState(this.#options.statePath);
      if (state !== null && state.pid === child.pid) {
        const link = await this.#register(state);
        if (link !== null) {
          rmSync(this.#options.startingPath, { force: true });
          return link;
        }
      }
      if (Date.now() >= deadline) {
        // This launcher's own child: it is ended by its handle, whatever its identity.
        if (exit === null) child.kill('SIGTERM');
        rmSync(this.#options.startingPath, { force: true });
        throw new Error(`omc-browser: the Firefox hub did not start; see ${this.#options.logPath}`);
      }
      await sleep(RETRY_MS);
    }
  }
}

// Serves one launcher connection: checks the peer, takes the registration of the agent and opens a hub connection of the given kind.
// Bytes that the launcher sends before the hub answers wait in the socket.
async function serveLane(getLink, op, client) {
  client.on('error', () => client.destroy());
  if (!peerAllowed({ remotePort: client.remotePort, localPort: client.localPort })) {
    client.destroy();
    return;
  }
  client.pause();
  const link = getLink();
  if (link === null) {
    client.destroy();
    return;
  }
  let current;
  try {
    current = await link.ensure();
  } catch {
    client.destroy();
    return;
  }
  let exchanged;
  try {
    exchanged = await exchange(current.port, { protocol: HUB_PROTOCOL, token: current.token, op, agent: current.agent });
  } catch {
    client.destroy();
    return;
  }
  const { reply, socket: hub, rest } = exchanged;
  if (reply.ok !== true || client.destroyed) {
    hub.destroy();
    client.destroy();
    return;
  }
  if (rest.length > 0) client.write(rest);
  // pipe keeps the flow control of both sides. When one side closes, the other gets the bytes still queued for it, then closes.
  client.pipe(hub);
  hub.pipe(client);
  client.on('close', () => hub.destroySoon());
  hub.on('close', () => client.destroySoon());
  client.resume();
  hub.resume();
}

// A loopback port for one kind of lane. Its connections are kept so that close can end them.
function listenLane(getLink, op) {
  const connections = new Set();
  const server = net.createServer((client) => {
    connections.add(client);
    client.on('close', () => connections.delete(client));
    void serveLane(getLink, op, client);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, connections }));
  });
}

function closeLane({ server, connections }) {
  for (const socket of connections) socket.destroy();
  return new Promise((resolve) => server.close(() => resolve()));
}

/**
 * Opens the Firefox hub session of one agent for a profile. Resolves with the Marionette port that the agent's firefox-mcp connects
 * to, and `close()`, which ends the registration and the ports. Rejects when the hub cannot be reached or started.
 *
 * An aborted `signal` ends the waiting for the profile lock, for another launcher's start and for the hub's answer within one turn of
 * the wait. The lock is released and the ports are closed, and the call rejects with the abort reason. The signal has no effect once
 * the session is open.
 */
export async function openFirefoxHubSession({ profile, env = process.env, firefoxPath, signal }) {
  refusePersonalProfile(profile, { env });
  throwIfAborted(signal);
  const paths = hubPaths(profile.name);
  const dataDir = browserDataDir(profile.name);
  await lockProfile(paths.lock, async () => sweepCopies(dataDir), signal);

  let link = null;
  const marionette = await listenLane(() => link, 'marionette');
  let bidi;
  try {
    bidi = await listenLane(() => link, 'bidi');
  } catch (error) {
    await closeLane(marionette);
    throw error;
  }
  link = new HubLink({
    profile,
    env,
    firefoxPath,
    wsPort: bidi.port,
    lockPath: paths.lock,
    statePath: paths.state,
    startingPath: join(dirname(paths.state), `${profile.name}.firefox.starting`),
    logPath: paths.log,
  });
  const onAbort = () => link.close();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await link.open(signal);
  } catch (error) {
    link.close();
    await closeLane(marionette);
    await closeLane(bidi);
    throw signal?.aborted ? abortError(signal) : error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  let closed = false;
  return {
    marionettePort: marionette.port,
    close: async () => {
      if (closed) return;
      closed = true;
      link.close();
      await Promise.all([closeLane(marionette), closeLane(bidi)]);
    },
  };
}
