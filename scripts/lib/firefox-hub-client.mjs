/* global process, console */
// The launcher's side of the Firefox hub. It opens two loopback ports for one agent, registers the agent with the hub of the profile
// (starting the hub when none runs), and carries the bytes of every launcher connection to the hub. The ports stay the same when the
// hub is restarted: only the registration changes.
import { spawn } from 'node:child_process';
import { closeSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { browserDataDir, refusePersonalProfile } from './browser-profiles.mjs';
import { isAlive, lockOwnerLive, withLock } from './browser-session.mjs';
import { HUB_PROTOCOL, hubPaths, readHubState, readLine, sendLine } from './firefox-hub-protocol.mjs';
import { peerAllowed } from './peer-uid.mjs';

const OWNER_FILE = 'omc-owner.json';
const ATTACH_MS = 20000;
const START_MS = 15000;
const EXIT_MS = 10000;
const RETRY_MS = 100;
const LINE_MS = 5000;
const OLD_HUB_BUSY = 'omc-browser: an older Firefox hub still serves other sessions; close those Claude Code sessions and start again';
const STOPPED = 'the Firefox hub stopped and could not be started again';

// The last non-empty line of the hub log, or null when there is none.
function lastLogLine(path) {
  try {
    const lines = readFileSync(path, 'utf8').split('\n').map((line) => line.trim()).filter((line) => line !== '');
    return lines.length > 0 ? lines[lines.length - 1] : null;
  } catch {
    return null;
  }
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
    if (ownerLive(dir)) continue;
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

// Connects to the hub, sends one line and reads the reply line. Resolves with the reply, the socket, which stays open, and the bytes
// that came after the reply line. Rejects when nothing listens or the reply does not come in time.
async function exchange(port, line) {
  const socket = await new Promise((resolve, reject) => {
    const candidate = net.connect(port, '127.0.0.1');
    candidate.once('connect', () => resolve(candidate));
    candidate.once('error', reject);
  });
  socket.on('error', () => socket.destroy());
  sendLine(socket, line);
  const { value, rest } = await readLine(socket, { timeoutMs: LINE_MS });
  return { reply: value, socket, rest };
}

// One agent's link to the hub: the registration that the lanes use, and the one connection that keeps it alive.
class HubLink {
  #options;
  #link = null;
  #pending = null;
  #closed = false;

  constructor(options) {
    this.#options = options;
  }

  // Connects and registers once, at the start of the session. A failure is thrown to the caller.
  async open() {
    this.#adopt(await this.#attach());
  }

  // The live registration. When there is none, connects again; concurrent callers share that one attempt. A failed attempt
  // is reported once and rejects.
  ensure() {
    if (this.#closed) return Promise.reject(new Error('the Firefox hub session is closed'));
    if (this.#link !== null) return Promise.resolve(this.#link);
    if (this.#pending === null) {
      const attempt = this.#attach()
        .then(
          (link) => {
            this.#adopt(link);
            return link;
          },
          (error) => {
            console.error(`omc-browser: ${STOPPED}; see ${this.#options.logPath}`);
            throw error;
          },
        )
        .finally(() => {
          this.#pending = null;
        });
      this.#pending = attempt;
    }
    return this.#pending;
  }

  close() {
    this.#closed = true;
    const link = this.#link;
    this.#link = null;
    link?.socket.destroy();
  }

  #attach() {
    return withLock(this.#options.lockPath, () => this.#attachLocked());
  }

  #adopt(link) {
    this.#link = link;
    link.socket.on('error', () => {});
    link.socket.on('close', () => {
      if (this.#link === link) this.#link = null;
      if (!this.#closed) this.ensure().catch(() => {});
    });
  }

  // Runs under the profile lock. Uses the hub that is live, starts one when none is, and removes a state of a dead hub.
  async #attachLocked() {
    const deadline = Date.now() + ATTACH_MS;
    for (;;) {
      const state = readHubState(this.#options.statePath);
      if (state !== null && lockOwnerLive(state.pid, state.start)) {
        if (state.protocol !== HUB_PROTOCOL) {
          await this.#retire(state);
        } else {
          const link = await this.#register(state);
          if (link !== null) return link;
        }
      } else {
        if (state !== null) rmSync(this.#options.statePath, { force: true });
        return this.#start();
      }
      if (Date.now() >= deadline) throw new Error(`omc-browser: the Firefox hub did not answer; see ${this.#options.logPath}`);
      await sleep(RETRY_MS);
    }
  }

  // Asks a hub of another protocol to stop, and waits for it to leave. A hub that still serves sessions refuses, and that is reported.
  async #retire(state) {
    let exchanged;
    try {
      exchanged = await exchange(state.port, { token: state.token, op: 'shutdown' });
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
    while (isAlive(state.pid) && Date.now() < deadline) await sleep(RETRY_MS);
  }

  // Registers the agent with the hub of the state. Resolves with null when the hub does not answer.
  async #register(state) {
    let exchanged;
    try {
      exchanged = await exchange(state.port, {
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
    return { agent: reply.agent, port: state.port, token: state.token, socket };
  }

  // Starts a hub for the profile and waits until it has written its state and taken this agent. An exit before that fails with the
  // last line of the hub log.
  async #start() {
    const { profile, env } = this.#options;
    const script = env.OMC_FIREFOX_HUB_SCRIPT || join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bridge', 'firefox-hub.cjs');
    const log = openSync(this.#options.logPath, 'w', 0o600);
    let child;
    try {
      child = spawn(process.execPath, [script, '--profile', profile.name], {
        detached: true,
        stdio: ['ignore', log, log],
        windowsHide: true,
        cwd: homedir(),
        env,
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
    const deadline = Date.now() + START_MS;
    for (;;) {
      if (exit !== null) {
        throw new Error(lastLogLine(this.#options.logPath) ?? `omc-browser: the Firefox hub did not start; see ${this.#options.logPath}`);
      }
      const state = readHubState(this.#options.statePath);
      if (state !== null && state.pid === child.pid) {
        const link = await this.#register(state);
        if (link !== null) return link;
      }
      if (Date.now() >= deadline) throw new Error(`omc-browser: the Firefox hub did not start; see ${this.#options.logPath}`);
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
  client.on('close', () => hub.destroy());
  hub.on('close', () => client.destroy());
  client.on('data', (chunk) => hub.write(chunk));
  hub.on('data', (chunk) => client.write(chunk));
  if (rest.length > 0) client.write(rest);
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
 */
export async function openFirefoxHubSession({ profile, env = process.env, firefoxPath }) {
  refusePersonalProfile(profile, { env });
  const paths = hubPaths(profile.name);
  const dataDir = browserDataDir(profile.name);
  await withLock(paths.lock, async () => sweepCopies(dataDir));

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
    logPath: paths.log,
  });
  try {
    await link.open();
  } catch (error) {
    link.close();
    await closeLane(marionette);
    await closeLane(bidi);
    throw error;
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
