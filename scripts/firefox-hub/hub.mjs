// The Firefox hub: one process per profile. It keeps the single Marionette session that drives the shared Firefox and gives every
// launcher its own Marionette port and BiDi socket. It leaves once no agent is left and no user tab holds the Firefox open.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { isAlive, startTimeOf } from '../lib/browser-session.mjs';
import { HUB_PROTOCOL, readHubState, readLine, sendLine, writeHubState } from '../lib/firefox-hub-protocol.mjs';
import { firefoxRunning } from '../lib/firefox-running.mjs';
import { compareStartIdentity } from '../lib/state-lock.mjs';
import { adoptFirefox, launchFirefox, limited, SESSION_LIMIT_MS } from './firefox.mjs';
import { Lanes } from './lanes.mjs';
import { serveMarionette } from './marionette.mjs';

const OPS = new Set(['register', 'marionette', 'bidi', 'shutdown']);
const LANE_EVENTS = [
  'browsingContext.contextCreated',
  'browsingContext.contextDestroyed',
  'browsingContext.userPromptOpened',
  'browsingContext.userPromptClosed',
];
const DOWNLOAD_EVENTS = ['browsingContext.downloadWillBegin', 'browsingContext.downloadEnd'];
const STATE_CHECK_MS = 5000;
const CLOSE_MS = 2000;
const MAX_PAYLOAD = 536870912;
const LOST = 'omc-browser: the connection to Firefox was lost';
const SESSION_BUSY = 'Maximum number of active sessions';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const settled = (promise) => (promise ? promise.then(() => {}, () => {}) : undefined);

function lostError() {
  return Object.assign(new Error(LOST), { code: 'unknown error' });
}

// Whether the state file of another hub names a hub that still runs. A pid that now belongs to another process is not that hub.
function liveHub(state) {
  return isAlive(state.pid) && compareStartIdentity(state.pid, state.start) !== 'other';
}

// Sends SIGTERM to a Firefox that this hub started and that is still running.
function terminateFirefox(pid) {
  if (!isAlive(pid)) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // already gone
  }
}

function notAnswering(pid) {
  return new Error(`omc-browser: Firefox pid ${pid} does not answer; close it and retry`);
}

function tokenMatches(given, token) {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function validRegister(line) {
  return (
    Number.isInteger(line.wsPort) &&
    typeof line.headless === 'boolean' &&
    (line.firefoxPath === null || typeof line.firefoxPath === 'string')
  );
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/**
 * Starts the hub for one profile. Resolves with the hub port and token once the state file is written; the state file is the
 * only way a launcher finds the hub. `onExit(code)` runs once the hub has left: no agent, no user tab, state file removed.
 */
export async function startHub({
  dataDir,
  statePath,
  idleMs = 60000,
  userTabPollMs = 5000,
  sessionLimitMs = SESSION_LIMIT_MS,
  adopt = adoptFirefox,
  launch = launchFirefox,
  onExit,
}) {
  const token = randomBytes(32).toString('hex');
  const agents = new Map(); // agent id -> { id, wsPort, headless, firefoxPath, session, bidi, sockets }
  const connections = new Set(); // every accepted socket until it closes
  const drops = new Set(); // dropAgent calls that have not finished
  const bidiAgents = new WeakMap(); // socket handed to the WebSocket server -> its agent
  let firefox = null; // the Firefox that serves the agents
  const lanes = new Lanes({
    send: (method, params) => (firefox ? firefox.send(method, params) : Promise.reject(lostError())),
  });
  let starting = null; // promise of the Firefox that is being started or set up; resolves to it
  let startingHeadless = null; // headless mode that the start in progress asks for; null when no start is in progress
  const rescues = new Set(); // background rescues of Firefox processes whose start timed out; the hub waits for them
  let closing = null; // promise of the quit of Firefox; resolves to whether Firefox answered
  let closingPid = null;
  let idleTimer = null;
  let idleEpoch = 0; // bumped on every idle change, so a stale idle check does nothing
  let stateTimer = null;
  let stopped = false;

  const httpServer = http.createServer();
  httpServer.on('request', (request, response) => {
    response.writeHead(403, { Connection: 'close' });
    response.end();
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
  httpServer.on('upgrade', (request, socket, head) => {
    const agent = bidiAgents.get(socket);
    const path = agent?.session?.path;
    if (!agent || !path || request.url !== path || agent.bidi || request.headers.origin !== undefined) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => bidiConnection(agent, ws));
  });

  const server = net.createServer((socket) => {
    connections.add(socket);
    socket.on('close', () => connections.delete(socket));
    void accept(socket);
  });

  async function accept(socket) {
    let read;
    try {
      read = await readLine(socket);
    } catch {
      return; // readLine has destroyed the socket
    }
    socket.on('error', () => socket.destroy());
    route(socket, read.value, read.rest);
  }

  function reject(socket, error) {
    sendLine(socket, { ok: false, error });
    socket.end();
    closeAfterReply(socket);
  }

  // The line reader left bytes in the socket. Resuming drains them so that its end arrives, and a peer that never closes is cut.
  function closeAfterReply(socket) {
    socket.resume();
    const timer = setTimeout(() => socket.destroy(), CLOSE_MS);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
  }

  function route(socket, line, rest) {
    if (!isObject(line) || !tokenMatches(line.token, token)) return reject(socket, 'auth');
    if (line.op !== 'shutdown' && line.protocol !== HUB_PROTOCOL) return reject(socket, 'protocol');
    if (!OPS.has(line.op)) return reject(socket, 'op');
    if (line.op === 'shutdown') return shutdown(socket);
    if (line.op === 'register') {
      if (!validRegister(line)) return reject(socket, 'op');
      return register(socket, line);
    }
    const agent = agents.get(line.agent);
    if (!agent) return reject(socket, 'agent');
    sendLine(socket, { ok: true });
    if (rest.length > 0) socket.unshift(rest);
    if (line.op === 'marionette') {
      agent.sockets.add(socket);
      serveAgentSocket(agent, socket);
    } else {
      bidiAgents.set(socket, agent);
      httpServer.emit('connection', socket);
    }
    socket.resume();
  }

  function register(socket, line) {
    cancelIdle();
    const agent = {
      id: randomBytes(16).toString('hex'),
      wsPort: line.wsPort,
      headless: line.headless,
      firefoxPath: line.firefoxPath,
      session: null,
      bidi: null,
      sockets: new Set(),
    };
    agents.set(agent.id, agent);
    lanes.addAgent(agent.id);
    // The mode of the Firefox that runs or is being started. A Firefox that is being quit is not compared: it is going away.
    const known = closing ? null : firefox ? Boolean(firefox.headless) : startingHeadless;
    const warning =
      known !== null && known !== agent.headless
        ? `Firefox already runs for this profile with headless=${known}; this session uses it as it is`
        : null;
    sendLine(socket, { ok: true, agent: agent.id, warning });
    socket.on('close', () => dropAgent(agent));
    socket.resume();
  }

  function shutdown(socket) {
    if (agents.size > 0 || closing || starting || rescues.size > 0) return reject(socket, 'busy');
    stop(socket);
    socket.end(`${JSON.stringify({ ok: true })}\n`, () => onExit(0));
  }

  function dropAgent(agent) {
    if (agents.get(agent.id) !== agent) return;
    agents.delete(agent.id);
    dropSession(agent);
    for (const socket of agent.sockets) socket.destroy();
    const drop = lanes.dropAgent(agent.id).catch(() => {});
    drops.add(drop);
    void drop.then(() => drops.delete(drop));
    if (agents.size === 0) scheduleIdle(idleMs);
  }

  // Ends the agent's session: its BiDi socket closes and its events stop. Its tabs stay its own. Returns the session that ended.
  function dropSession(agent) {
    const session = agent.session;
    const ws = agent.bidi;
    agent.session = null;
    agent.bidi = null;
    lanes.detach(agent.id);
    ws?.close();
    return session;
  }

  function serveAgentSocket(agent, socket) {
    serveMarionette(socket, {
      onNewSession: () => newSession(agent, socket),
      onDeleteSession: () => {
        if (agent.session?.marionette === socket) dropSession(agent);
      },
      onClose: () => {
        agent.sockets.delete(socket);
        if (agent.session?.marionette === socket) dropSession(agent);
      },
    });
  }

  async function newSession(agent, socket) {
    if (agent.session) throw new Error(SESSION_BUSY);
    const pending = { marionette: socket, path: null };
    agent.session = pending;
    let fx;
    try {
      fx = await ensureFirefox(agent);
    } catch (error) {
      if (agent.session === pending) agent.session = null;
      throw error;
    }
    if (agent.session !== pending) throw new Error('the session was closed before Firefox was ready');
    pending.path = `/session/${randomBytes(16).toString('hex')}`;
    return {
      sessionId: fx.sessionId,
      capabilities: { ...fx.capabilities, webSocketUrl: `ws://127.0.0.1:${agent.wsPort}${pending.path}` },
    };
  }

  function bidiConnection(agent, ws) {
    agent.bidi = ws;
    lanes.attach(agent.id, (event) => {
      if (agent.bidi === ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
    });
    ws.on('message', (data) => {
      let command;
      try {
        command = JSON.parse(data.toString());
      } catch {
        ws.close();
        return;
      }
      void lanes.handle(agent.id, command).then((reply) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reply));
      });
    });
    ws.on('close', () => {
      if (agent.bidi !== ws) return;
      agent.bidi = null;
      lanes.detach(agent.id);
    });
    ws.on('error', () => {});
  }

  // Returns a running Firefox. Concurrent callers share one start, and callers that arrive during a quit wait for it to finish.
  async function ensureFirefox(agent) {
    for (;;) {
      if (closing) {
        const pid = closingPid;
        if (!(await closing)) throw notAnswering(pid);
        continue;
      }
      if (firefox) return firefox;
      if (!starting) begin(() => bringUp(agent));
      await starting;
    }
  }

  function begin(task) {
    const run = task().finally(() => {
      if (starting === run) starting = null;
    });
    starting = run;
    return run;
  }

  // A launch that timed out leaves its rescue running in the background; the hub waits for the rescue before it leaves.
  function track(task) {
    rescues.add(task);
    void task.then(() => rescues.delete(task));
  }

  async function bringUp(agent) {
    // A Firefox that runs on the profile without this hub is taken over before a new one is started.
    // The lock cannot be read on macOS, so a takeover is tried there anyway. Its failure is then no proof of a running Firefox.
    const running = firefoxRunning(dataDir);
    if (running || process.platform === 'darwin') {
      let taken = null;
      try {
        taken = await adopt({ dataDir });
      } catch (error) {
        if (running) throw error;
        console.error(`omc-browser: no Firefox was taken over: ${error.message}`);
      }
      if (taken) {
        await setUp(taken, false);
        return taken;
      }
    }
    startingHeadless = agent.headless;
    let fx;
    try {
      fx = await launch({ dataDir, firefoxPath: agent.firefoxPath, headless: agent.headless });
    } catch (error) {
      if (error.rescue) track(error.rescue);
      throw error;
    } finally {
      startingHeadless = null;
    }
    await setUp(fx, true);
    return fx;
  }

  // The steps that take the tab tree of a Firefox before the lanes start on it.
  async function prepare(fx, launched) {
    await fx.send('session.subscribe', { events: LANE_EVENTS });
    try {
      await fx.send('session.subscribe', { events: DOWNLOAD_EVENTS });
    } catch (error) {
      console.error(`omc-browser: download events are not reported: ${error.message}`);
    }
    let tree = await fx.send('browsingContext.getTree', {});
    if (!launched && fx.headless) {
      // An adopted headless Firefox has no window of its own. Open one in the background and close the old tabs.
      await fx.send('browsingContext.create', { type: 'window', background: true });
      for (const info of tree.contexts) {
        await fx.send('browsingContext.close', { context: info.context, promptUnload: false }).catch((error) => {
          console.error(`omc-browser: could not close an old tab: ${error.message}`);
        });
      }
      tree = await fx.send('browsingContext.getTree', {});
    }
    return tree;
  }

  // Subscribes to the Firefox events, takes the tab tree and only then starts the lanes. Events that arrive before the tree is
  // taken are kept and replayed after the start, so none is lost and no tab is left without an owner. The steps share one limit;
  // when they miss it, the connections of this Firefox are closed and the error reaches the agent that waits for it.
  async function setUp(fx, launched) {
    const queued = [];
    let live = false;
    fx.onEvent((message) => {
      if (!live) queued.push(message);
      else if (firefox === fx) lanes.event(message);
    });
    fx.onClose(() => {
      if (firefox === fx) lost();
    });
    try {
      const tree = await limited(prepare(fx, launched), sessionLimitMs);
      live = true;
      firefox = fx;
      lanes.start({ contexts: tree.contexts, headless: fx.headless, launched });
      for (const message of queued) lanes.event(message);
    } catch (error) {
      // A Firefox that this hub started, or one without a window, is quit. A Firefox with a window that this hub only took over keeps
      // its window and loses this session. A headless Firefox that this hub started and that does not quit is ended with SIGTERM.
      if (launched || fx.headless) {
        const quit = await fx.quit();
        if (!quit && launched && fx.headless) terminateFirefox(fx.pid);
      } else {
        await fx.endSession();
      }
      fx.close();
      throw error;
    }
  }

  // Firefox is gone. Active sessions belonged to it and end here; a session that waits for a new Firefox keeps waiting.
  function lost() {
    firefox = null;
    lanes.reset();
    for (const agent of agents.values()) {
      if (agent.session?.path) dropSession(agent).marionette.destroy();
    }
  }

  function cancelIdle() {
    clearTimeout(idleTimer);
    idleTimer = null;
    idleEpoch++;
  }

  function scheduleIdle(ms) {
    if (stopped) return;
    clearTimeout(idleTimer);
    const epoch = ++idleEpoch;
    idleTimer = setTimeout(() => void checkIdle(epoch), ms);
  }

  async function checkIdle(epoch) {
    await settled(starting);
    await Promise.all([...drops, ...rescues]);
    const stale = () => epoch !== idleEpoch || agents.size > 0 || closing !== null || stopped;
    if (stale()) return;
    const fx = firefox;
    if (fx) {
      let answered = true;
      const tree = await limited(
        fx.send('browsingContext.getTree', {}).catch(() => null),
        sessionLimitMs,
      ).catch(() => {
        answered = false;
        return null;
      });
      if (stale()) return;
      // A Firefox that does not answer is left with its tabs: this hub closes its connection to it and leaves.
      if (!answered) {
        fx.close();
        exitNow();
        return;
      }
      // A failed read says nothing about the user's tabs, so nothing is closed; a Firefox that is no longer this one is checked again too.
      if (firefox !== fx || tree === null || lanes.userTabs(tree.contexts).length > 0) {
        scheduleIdle(userTabPollMs);
        return;
      }
      stopFirefox(fx);
      return;
    }
    exitNow();
  }

  function stopFirefox(fx) {
    closingPid = fx.pid;
    closing = fx.quit().then((answered) => {
      closing = null;
      if (answered) {
        if (firefox === fx) {
          firefox = null;
          lanes.reset();
        }
        if (agents.size === 0) exitNow();
      } else {
        console.error(notAnswering(fx.pid).message);
        if (agents.size === 0) scheduleIdle(idleMs);
      }
      return answered;
    });
  }

  function exitNow() {
    if (stopped) return;
    stop();
    onExit(0);
  }

  // Removes the state file and the listener and drops every connection but `keep`. Only called when no agent is left.
  function stop(keep = null) {
    stopped = true;
    cancelIdle();
    clearInterval(stateTimer);
    if (readHubState(statePath)?.pid === process.pid) rmSync(statePath, { force: true });
    server.close();
    for (const socket of connections) if (socket !== keep) socket.destroy();
  }

  const state = {
    protocol: HUB_PROTOCOL,
    pid: process.pid,
    start: startTimeOf(process.pid) ?? '',
    port: 0,
    token,
  };
  const previous = readHubState(statePath);
  if (previous && liveHub(previous)) {
    throw new Error(`omc-browser: another Firefox hub (pid ${previous.pid}) serves ${dataDir}`);
  }
  await listen(server);
  state.port = server.address().port;
  server.on('error', (error) => console.error(`omc-browser: the Firefox hub listener failed: ${error.message}`));

  // A Firefox that cannot be taken over does not stop the hub. The hub serves the agents, which start a Firefox of their own.
  let adopted = null;
  try {
    adopted = await adopt({ dataDir });
  } catch (error) {
    console.error(`omc-browser: the running Firefox was not taken over: ${error.message}`);
  }
  writeHubState(statePath, state);
  stateTimer = setInterval(() => {
    if (existsSync(statePath)) return;
    try {
      writeHubState(statePath, state);
    } catch (error) {
      console.error(`omc-browser: could not write the Firefox hub state: ${error.message}`);
    }
  }, STATE_CHECK_MS);
  if (adopted) {
    begin(() =>
      setUp(adopted, false).catch((error) => {
        console.error(`omc-browser: the adopted Firefox could not be set up: ${error.message}`);
      }),
    );
  }
  scheduleIdle(idleMs);
  return { port: state.port, token };
}
