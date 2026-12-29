// The Firefox hub: one process per profile. It keeps the single Marionette session that drives the shared Firefox and gives every
// launcher its own Marionette port and BiDi socket. It leaves once no agent is left and no user tab holds the Firefox open.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { startTimeOf } from '../lib/browser-session.mjs';
import { HUB_PROTOCOL, readHubState, readLine, sendLine, writeHubState } from '../lib/firefox-hub-protocol.mjs';
import { adoptFirefox, launchFirefox } from './firefox.mjs';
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
const MAX_PAYLOAD = 536870912;
const LOST = 'omc-browser: the connection to Firefox was lost';
const SESSION_BUSY = 'Maximum number of active sessions';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const settled = (promise) => (promise ? promise.then(() => {}, () => {}) : undefined);

function lostError() {
  return Object.assign(new Error(LOST), { code: 'unknown error' });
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
    const warning =
      firefox && Boolean(firefox.headless) !== agent.headless
        ? `Firefox already runs for this profile with headless=${Boolean(firefox.headless)}; this session uses it as it is`
        : null;
    sendLine(socket, { ok: true, agent: agent.id, warning });
    socket.on('close', () => dropAgent(agent));
  }

  function shutdown(socket) {
    if (agents.size > 0 || closing) return reject(socket, 'busy');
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

  async function bringUp(agent) {
    const fx = await launch({ dataDir, firefoxPath: agent.firefoxPath, headless: agent.headless });
    await setUp(fx, true);
    return fx;
  }

  // Subscribes to the Firefox events, takes the tab tree and only then starts the lanes. Events that arrive before the tree is
  // taken are kept and replayed after the start, so none is lost and no tab is left without an owner.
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
      live = true;
      firefox = fx;
      lanes.start({ contexts: tree.contexts, headless: fx.headless, launched });
      for (const message of queued) lanes.event(message);
    } catch (error) {
      await fx.quit();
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
    await Promise.all([...drops]);
    const stale = () => epoch !== idleEpoch || agents.size > 0 || closing !== null || stopped;
    if (stale()) return;
    const fx = firefox;
    if (fx) {
      const tree = await fx.send('browsingContext.getTree', {}).catch(() => null);
      if (stale()) return;
      if (lanes.userTabs(tree?.contexts ?? []).length > 0) {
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
  await listen(server);
  state.port = server.address().port;

  let adopted = null;
  try {
    adopted = await adopt({ dataDir });
  } catch (error) {
    server.close();
    throw error;
  }
  writeHubState(statePath, state);
  stateTimer = setInterval(() => {
    if (!existsSync(statePath)) writeHubState(statePath, state);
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
