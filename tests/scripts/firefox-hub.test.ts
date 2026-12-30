// Behaviour of the Firefox hub over real sockets. The launcher side is played here: a forwarder on a random port hands bytes
// to the hub with the same handshake the launcher uses, and a Marionette client and a BiDi WebSocket client talk through those
// ports. Firefox itself is a fake that answers the commands the hub and the lanes send. Every socket is closed in afterEach, and every hub is
// shut down there, so no process or state file is left behind.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { isAlive, startTimeOf } from '../../scripts/lib/browser-session.mjs';
import { FIREFOX_PROFILE_DIR, writeHubState } from '../../scripts/lib/firefox-hub-protocol.mjs';
import { adoptFirefox } from '../../scripts/firefox-hub/firefox.mjs';
import { startHub } from '../../scripts/firefox-hub/hub.mjs';
import { connectMarionette } from '../../scripts/firefox-hub/marionette.mjs';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Tab = { context: string; url: string; clientWindow: string };
type Hub = {
  port: number;
  token: string;
  statePath: string;
  exitCode: number | undefined;
  launches: FakeFirefox[];
  launchArgs: Array<{ headless: boolean; firefoxPath: string | null }>;
};
type Agent = {
  id: string;
  wsPort: number;
  marionettePort: number;
  register: net.Socket;
  marionette: Awaited<ReturnType<typeof connectMarionette>> | null;
  wsUrl: string;
  ws: WebSocket | null;
  events: any[];
  waiters: Map<number, (message: any) => void>;
  nextId: number;
};
type BootOptions = {
  idleMs?: number;
  adopt?: FakeFirefox | null;
  adoptError?: Error;
  launchDelayMs?: number;
  holdQuit?: boolean;
  launchError?: Error;
  sessionLimitMs?: number;
  answersQuit?: boolean;
  launchedTabs?: Tab[];
  launchPid?: number;
  failSubscribe?: boolean;
};

class FakeFirefox {
  readonly pid: number;
  readonly sessionId = 'firefox-session';
  readonly capabilities: Record<string, unknown>;
  readonly log: Array<{ method: string; params: any }> = [];
  readonly headless: boolean;
  tabs: Tab[];
  quits = 0;
  alive = true;
  answersQuit: boolean;
  quitGate: Promise<void> = Promise.resolve();
  releaseQuit: () => void = () => {};
  failSubscribe = false;
  failTrees = 0;
  endedSessions = 0;
  closed = 0;
  hangMethods: string[] = [];
  beforeTree: (() => void) | null = null;
  private counter = 0;
  private eventHandlers: Array<(message: any) => void> = [];
  private closeHandlers: Array<() => void> = [];

  constructor(headless: boolean, tabs: Tab[] = [], options: { answersQuit?: boolean; holdQuit?: boolean; pid?: number } = {}) {
    this.pid = options.pid ?? 4242;
    this.headless = headless;
    this.tabs = [...tabs];
    this.answersQuit = options.answersQuit ?? true;
    if (options.holdQuit) this.quitGate = new Promise<void>((resolve) => (this.releaseQuit = resolve));
    this.capabilities = {
      'moz:processID': this.pid,
      'moz:headless': headless,
      'moz:profile': '/fake/profile',
      webSocketUrl: 'ws://127.0.0.1:1/unused',
    };
  }

  onEvent(handler: (message: any) => void) {
    this.eventHandlers.push(handler);
  }

  onClose(handler: () => void) {
    if (this.alive) this.closeHandlers.push(handler);
    else handler();
  }

  emit(method: string, params: Record<string, unknown>) {
    for (const handler of this.eventHandlers) handler({ type: 'event', method, params });
  }

  // The user closes a tab in the window.
  userCloses(context: string) {
    this.tabs = this.tabs.filter((tab) => tab.context !== context);
    this.emit('browsingContext.contextDestroyed', { context });
  }

  kill() {
    if (!this.alive) return;
    this.alive = false;
    for (const handler of this.closeHandlers) handler();
  }

  async send(method: string, params: any = {}): Promise<any> {
    if (!this.alive) throw Object.assign(new Error('omc-browser: the connection to Firefox was lost'), { code: 'unknown error' });
    this.log.push({ method, params });
    if (this.hangMethods.includes(method)) return new Promise(() => {});
    switch (method) {
      case 'session.subscribe':
        if (this.failSubscribe) throw new Error('omc-browser: subscribe refused');
        return { subscription: 'fake' };
      case 'browsingContext.getTree': {
        if (this.failTrees > 0) {
          this.failTrees--;
          throw new Error('omc-browser: tree refused');
        }
        this.beforeTree?.();
        this.beforeTree = null;
        const contexts = this.tabs.map((tab) => ({ ...tab, children: [] }));
        return { contexts };
      }
      case 'browsingContext.create': {
        this.counter++;
        const tab = { context: `fx-${this.counter}`, url: 'about:blank', clientWindow: `win-${this.counter}` };
        this.tabs.push(tab);
        this.emit('browsingContext.contextCreated', { ...tab, parent: null, originalOpener: null, children: [] });
        return { context: tab.context };
      }
      case 'browsingContext.close': {
        const known = this.tabs.some((tab) => tab.context === params.context);
        if (!known) throw Object.assign(new Error('no such frame'), { code: 'no such frame' });
        this.userCloses(params.context);
        return {};
      }
      case 'browsingContext.navigate':
        return { url: params.url };
      case 'browsingContext.startScreencast':
        return { screencast: `sc-${this.log.length}` };
      case 'script.evaluate':
        return { result: { type: 'string', value: 'ok' } };
      default:
        return {};
    }
  }

  async endSession(): Promise<void> {
    this.endedSessions++;
  }

  close() {
    this.closed++;
  }

  async quit(): Promise<boolean> {
    this.quits++;
    await this.quitGate;
    if (!this.answersQuit) return false;
    this.kill();
    return true;
  }
}

let dir: string;
let sockets: net.Socket[];
let servers: net.Server[];
let hubs: Hub[];
let agents: Agent[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'firefox-hub-'));
  sockets = [];
  servers = [];
  hubs = [];
  agents = [];
});

afterEach(async () => {
  for (const agent of agents) {
    agent.ws?.terminate();
    agent.marionette?.close();
    agent.register.destroy();
  }
  for (const socket of sockets) socket.destroy();
  for (const server of servers) server.close();
  for (const hub of hubs) await shutDown(hub);
  const left = hubs.filter((hub) => hub.exitCode === undefined || existsSync(hub.statePath));
  rmSync(dir, { recursive: true, force: true });
  if (left.length > 0) throw new Error(`${left.length} hub(s) did not leave or left a state file`);
});

async function waitFor(check: () => boolean | Promise<boolean>, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(10);
  }
  throw new Error(`condition not met within ${ms} ms`);
}

// Adopted Firefox is set up in the background. The hub takes the tab tree as the last step before it serves the lanes.
async function waitForSetUp(fx: FakeFirefox) {
  await waitFor(() => fx.log.some((entry) => entry.method === 'browsingContext.getTree'));
  await sleep(20);
}

// Sends one JSON line and returns the first reply line. The socket stays open for the caller.
function request(port: number, line: Record<string, unknown>): Promise<{ reply: any; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    sockets.push(socket);
    let buffered = '';
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const end = buffered.indexOf('\n');
      if (end < 0) return;
      socket.off('data', onData);
      resolve({ reply: JSON.parse(buffered.slice(0, end)), socket });
    };
    socket.on('data', onData);
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('connection closed before the reply')));
    socket.once('connect', () => socket.write(`${JSON.stringify(line)}\n`));
  });
}

// Shuts a hub down through the shutdown op. Retries while agents are still leaving.
async function shutDown(hub: Hub) {
  const deadline = Date.now() + 3000;
  while (hub.exitCode === undefined && Date.now() < deadline) {
    const shutdownLine = { token: hub.token, op: 'shutdown' };
    const { reply, socket } = await request(hub.port, shutdownLine).catch(() => ({ reply: null, socket: null }));
    socket?.destroy();
    if (reply?.ok) break;
    await sleep(20);
  }
}

function bootHub(options: BootOptions = {}): Promise<Hub> {
  const statePath = join(dir, `state-${hubs.length}.json`);
  const hub = { port: 0, token: '', statePath, exitCode: undefined, launches: [], launchArgs: [] } as Hub;
  hubs.push(hub);
  return startHub({
    dataDir: join(dir, 'data'),
    statePath,
    idleMs: options.idleMs ?? 60000,
    userTabPollMs: 50,
    sessionLimitMs: options.sessionLimitMs,
    adopt: async () => {
      if (options.adoptError) throw options.adoptError;
      return options.adopt ?? null;
    },
    launch: async ({ headless, firefoxPath }) => {
      hub.launchArgs.push({ headless, firefoxPath });
      if (options.launchError) throw options.launchError;
      await sleep(options.launchDelayMs ?? 0);
      const fx = new FakeFirefox(headless, options.launchedTabs ?? [], {
        answersQuit: options.answersQuit,
        holdQuit: options.holdQuit,
        pid: options.launchPid,
      });
      fx.failSubscribe = options.failSubscribe ?? false;
      hub.launches.push(fx);
      return fx;
    },
    onExit: (code) => {
      hub.exitCode = code;
    },
  }).then((started) => {
    hub.port = started.port;
    hub.token = started.token;
    return hub;
  });
}

// The launcher side: a listener on a random port that opens a hub connection of the given kind for the agent on every client.
function forwarder(hub: Hub, op: 'marionette' | 'bidi', agent: { id: string }): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer((client) => {
      sockets.push(client);
      const up = net.connect(hub.port, '127.0.0.1');
      sockets.push(up);
      let buffered = Buffer.alloc(0);
      let ready = false;
      const early: Buffer[] = [];
      up.on('connect', () => up.write(`${JSON.stringify({ protocol: 1, token: hub.token, op, agent: agent.id })}\n`));
      up.on('data', (chunk: Buffer) => {
        if (ready) {
          client.write(chunk);
          return;
        }
        buffered = Buffer.concat([buffered, chunk]);
        const end = buffered.indexOf(10);
        if (end < 0) return;
        const reply = JSON.parse(buffered.subarray(0, end).toString('utf8'));
        ready = true;
        if (!reply.ok) {
          client.destroy();
          up.destroy();
          return;
        }
        const rest = buffered.subarray(end + 1);
        if (rest.length > 0) client.write(rest);
        for (const piece of early) up.write(piece);
        early.length = 0;
      });
      client.on('data', (chunk: Buffer) => {
        if (ready) up.write(chunk);
        else early.push(chunk);
      });
      client.on('error', () => client.destroy());
      up.on('error', () => client.destroy());
      client.on('close', () => up.destroy());
      up.on('close', () => client.destroy());
    });
    servers.push(server);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
}

async function registerAgent(hub: Hub, { headless = false, firefoxPath = '/fake/firefox' as string | null } = {}): Promise<Agent> {
  const agent: Agent = {
    id: '',
    wsPort: 0,
    marionettePort: 0,
    register: null as unknown as net.Socket,
    marionette: null,
    wsUrl: '',
    ws: null,
    events: [],
    waiters: new Map(),
    nextId: 1,
  };
  agents.push(agent);
  agent.wsPort = await forwarder(hub, 'bidi', agent);
  agent.marionettePort = await forwarder(hub, 'marionette', agent);
  const { reply, socket } = await request(hub.port, {
    protocol: 1,
    token: hub.token,
    op: 'register',
    wsPort: agent.wsPort,
    headless,
    firefoxPath,
  });
  expect(reply.ok).toBe(true);
  agent.id = reply.agent;
  agent.register = socket;
  return agent;
}

// Opens a session the way firefox-mcp does: a Marionette NewSession, then a BiDi WebSocket on the URL it returns.
async function newSession(agent: Agent) {
  agent.marionette = await connectMarionette(agent.marionettePort);
  const session = await agent.marionette.call('WebDriver:NewSession', { webSocketUrl: true, unhandledPromptBehavior: 'ignore' });
  agent.wsUrl = session.capabilities.webSocketUrl;
  return session;
}

// Sends NewSession without waiting for its answer. The hub answers frames in order, so the reply to the unknown command that follows
// comes only after the hub has taken NewSession and is waiting for the Firefox.
async function startSession(agent: Agent): Promise<{ session: Promise<any> }> {
  agent.marionette = await connectMarionette(agent.marionettePort);
  const session = agent.marionette.call('WebDriver:NewSession', { webSocketUrl: true, unhandledPromptBehavior: 'ignore' });
  session.catch(() => {}); // a failure is seen where the caller awaits the session, not as an unhandled rejection
  await agent.marionette.call('test.ordering').catch(() => {});
  return { session };
}

function openSocket(url: string, headers: Record<string, string> = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, perMessageDeflate: false });
    ws.on('message', (data: Buffer) => {
      const message = JSON.parse(data.toString());
      if (message.type === 'event') {
        agents.find((agent) => agent.ws === ws)?.events.push(message);
        return;
      }
      agents.find((agent) => agent.ws === ws)?.waiters.get(message.id)?.(message);
    });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

async function connectBidi(agent: Agent) {
  agent.ws = await openSocket(agent.wsUrl);
}

// Sends one BiDi command and waits for its answer. The id is the agent's own unless given.
function bidi(agent: Agent, method: string, params: Record<string, unknown> = {}, id?: number): Promise<any> {
  const commandId = id ?? agent.nextId++;
  return new Promise((resolve) => {
    agent.waiters.set(commandId, (message) => {
      agent.waiters.delete(commandId);
      resolve(message);
    });
    agent.ws?.send(JSON.stringify({ id: commandId, method, params }));
  });
}

async function startAgent(hub: Hub, options: { headless?: boolean; firefoxPath?: string | null } = {}): Promise<Agent> {
  const agent = await registerAgent(hub, options);
  await newSession(agent);
  await connectBidi(agent);
  return agent;
}

// The URL of the first WebSocket refusal, with the status the hub answered.
function refusedStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, perMessageDeflate: false });
    ws.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
    ws.once('open', () => reject(new Error('the hub accepted the WebSocket')));
    ws.once('error', reject);
  });
}

function registerLine(hub: Hub, fields: Record<string, unknown>) {
  return { protocol: 1, token: hub.token, op: 'register', wsPort: 1, headless: true, firefoxPath: null, ...fields };
}

function sessionError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

describe('refusals', () => {
  it('refuses a wrong token, protocol, op or agent, in that order', async () => {
    const hub = await bootHub();
    const register = { protocol: 1, token: hub.token, op: 'register', wsPort: 1, headless: true, firefoxPath: null };
    expect((await request(hub.port, { ...register, token: 'not-the-token' })).reply).toEqual({ ok: false, error: 'auth' });
    expect((await request(hub.port, { ...register, protocol: 2 })).reply).toEqual({ ok: false, error: 'protocol' });
    expect((await request(hub.port, { ...register, op: 'dance' })).reply).toEqual({ ok: false, error: 'op' });
    const unknownAgent = { protocol: 1, token: hub.token, op: 'bidi', agent: 'missing' };
    expect((await request(hub.port, unknownAgent)).reply).toEqual({ ok: false, error: 'agent' });
    const badEverything = { token: 'not-the-token', protocol: 2, op: 'dance' };
    expect((await request(hub.port, badEverything)).reply).toEqual({ ok: false, error: 'auth' });
  });

  it('refuses a WebSocket on another path, one with an Origin header, and a second connection to the session', async () => {
    const hub = await bootHub({ adopt: null });
    const agent = await registerAgent(hub);
    await newSession(agent);
    const otherPath = agent.wsUrl.replace(/\/session\/[0-9a-f]{32}$/, `/session/${'0'.repeat(32)}`);
    expect(await refusedStatus(otherPath)).toBe(403);
    expect(await refusedStatus(agent.wsUrl, { Origin: 'http://example.invalid' })).toBe(403);
    await connectBidi(agent);
    expect(await refusedStatus(agent.wsUrl)).toBe(403);
    expect((await bidi(agent, 'browsingContext.getTree')).type).toBe('success');
  });

  it('refuses a second session of one agent with the session limit message', async () => {
    const hub = await bootHub();
    const agent = await registerAgent(hub);
    await newSession(agent);
    const second = await connectMarionette(agent.marionettePort);
    let message = '';
    try {
      await second.call('WebDriver:NewSession', { webSocketUrl: true });
    } catch (error) {
      message = sessionError(error);
    }
    second.close();
    expect(message).toBe('Maximum number of active sessions');
  });

  it('reports the warning when Firefox runs with another headless mode', async () => {
    const adopted = new FakeFirefox(false);
    const hub = await bootHub({ adopt: adopted });
    await waitForSetUp(adopted);
    const headful = await request(hub.port, registerLine(hub, { headless: true }));
    const warning = 'Firefox already runs for this profile with headless=false; this session uses it as it is';
    expect(headful.reply.warning).toBe(warning);
    const same = await request(hub.port, registerLine(hub, { headless: false }));
    expect(same.reply.warning).toBe(null);
  });

});

describe('ownership', () => {
  it('gives two agents with the same command ids only their own answers', async () => {
    const hub = await bootHub();
    const a = await startAgent(hub);
    const b = await startAgent(hub);
    await bidi(a, 'browsingContext.create', { type: 'window' }, 1);
    await bidi(b, 'browsingContext.create', { type: 'window' }, 1);
    const treeA = await bidi(a, 'browsingContext.getTree', {}, 1);
    const treeB = await bidi(b, 'browsingContext.getTree', {}, 1);
    expect(treeA.id).toBe(1);
    expect(treeB.id).toBe(1);
    expect(treeA.result.contexts.map((c: any) => c.context)).toEqual(['fx-1']);
    expect(treeB.result.contexts.map((c: any) => c.context)).toEqual(['fx-2']);
  });

  it('delivers a dialog only to the owner of the tab', async () => {
    const hub = await bootHub();
    const a = await startAgent(hub);
    const b = await startAgent(hub);
    const subscribe = { events: ['browsingContext.userPromptOpened'] };
    await bidi(a, 'session.subscribe', subscribe);
    await bidi(b, 'session.subscribe', subscribe);
    const tab = (await bidi(a, 'browsingContext.create', { type: 'window' })).result.context;
    hub.launches[0].emit('browsingContext.userPromptOpened', { context: tab, type: 'alert', message: 'hi' });
    await waitFor(() => a.events.some((event) => event.method === 'browsingContext.userPromptOpened'));
    await sleep(100);
    expect(b.events.length).toBe(0);
  });

  it('closes only the tabs of an agent that leaves', async () => {
    const hub = await bootHub();
    const a = await startAgent(hub);
    const b = await startAgent(hub);
    const tabA = (await bidi(a, 'browsingContext.create', { type: 'window' })).result.context;
    const tabB = (await bidi(b, 'browsingContext.create', { type: 'window' })).result.context;
    a.register.destroy();
    await waitFor(() => !hub.launches[0].tabs.some((tab) => tab.context === tabA));
    expect(hub.launches[0].tabs.map((tab) => tab.context)).toEqual([tabB]);
    expect((await bidi(b, 'browsingContext.getTree', {})).result.contexts.map((c: any) => c.context)).toEqual([tabB]);
  });
});

describe('sessions and Firefox', () => {
  it('starts one Firefox for two first sessions that arrive together', async () => {
    const hub = await bootHub({ launchDelayMs: 100 });
    const a = await registerAgent(hub);
    const b = await registerAgent(hub);
    const [sessionA, sessionB] = await Promise.all([
      (async () => {
        a.marionette = await connectMarionette(a.marionettePort);
        return a.marionette.call('WebDriver:NewSession', { webSocketUrl: true });
      })(),
      (async () => {
        b.marionette = await connectMarionette(b.marionettePort);
        return b.marionette.call('WebDriver:NewSession', { webSocketUrl: true });
      })(),
    ]);
    expect(hub.launches.length).toBe(1);
    expect(sessionA.sessionId).toBe(sessionB.sessionId);
  });

  it('keeps the tabs of an agent when its session starts again', async () => {
    const hub = await bootHub();
    const agent = await startAgent(hub);
    const tab = (await bidi(agent, 'browsingContext.create', { type: 'window' })).result.context;
    agent.ws?.close();
    await agent.marionette?.call('WebDriver:DeleteSession', {});
    await newSession(agent);
    await connectBidi(agent);
    expect((await bidi(agent, 'browsingContext.getTree', {})).result.contexts.map((c: any) => c.context)).toEqual([tab]);
    expect(hub.launches.length).toBe(1);
  });

  it('delivers the event of a new tab only to the agent that opened it', async () => {
    const hub = await bootHub();
    const a = await startAgent(hub);
    const b = await startAgent(hub);
    await bidi(a, 'session.subscribe', { events: ['browsingContext.contextCreated'] });
    await bidi(b, 'session.subscribe', { events: ['browsingContext.contextCreated'] });
    const answer = await bidi(a, 'browsingContext.create', { type: 'window' });
    await waitFor(() => a.events.some((event) => event.params?.context === answer.result.context));
    expect(b.events.filter((event) => event.method === 'browsingContext.contextCreated').length).toBe(0);
  });

  it('keeps a user tab that appears while the hub starts, and holds the hub open until it closes', async () => {
    const adopted = new FakeFirefox(false);
    adopted.beforeTree = () => {
      adopted.tabs.push({ context: 'user-1', url: 'https://example.org/', clientWindow: 'user-win' });
      adopted.emit('browsingContext.contextCreated', {
        context: 'user-1',
        url: 'https://example.org/',
        parent: null,
        originalOpener: null,
        children: [],
      });
    };
    const hub = await bootHub({ idleMs: 50, adopt: adopted });
    await sleep(300);
    expect(hub.exitCode).toBe(undefined);
    adopted.userCloses('user-1');
    await waitFor(() => hub.exitCode !== undefined, 2000);
    expect(hub.exitCode).toBe(0);
    expect(existsSync(hub.statePath)).toBe(false);
  });
});

describe('idle exit', () => {
  it('leaves after the idle time when no Firefox runs', async () => {
    const hub = await bootHub({ idleMs: 50 });
    await waitFor(() => hub.exitCode !== undefined, 2000);
    expect(hub.exitCode).toBe(0);
    expect(hub.launches.length).toBe(0);
    expect(existsSync(hub.statePath)).toBe(false);
  });

  it('quits Firefox after the last agent leaves and removes the state file', async () => {
    const hub = await bootHub({ idleMs: 50 });
    const agent = await startAgent(hub);
    agent.register.destroy();
    await waitFor(() => hub.exitCode !== undefined, 2000);
    expect(hub.exitCode).toBe(0);
    expect(hub.launches[0].quits).toBe(1);
    expect(hub.launches[0].alive).toBe(false);
    expect(existsSync(hub.statePath)).toBe(false);
  });

  it('waits while a user tab is open, then leaves when the tab is gone', async () => {
    const adopted = new FakeFirefox(false, [{ context: 'user-1', url: 'https://example.org/', clientWindow: 'user-win' }]);
    const hub = await bootHub({ idleMs: 50, adopt: adopted });
    await sleep(300);
    expect(hub.exitCode).toBe(undefined);
    adopted.userCloses('user-1');
    await waitFor(() => hub.exitCode !== undefined, 2000);
    expect(hub.exitCode).toBe(0);
    expect(adopted.quits).toBe(1);
  });

  it('gives an agent that arrives during the quit a new Firefox and keeps the hub', async () => {
    const hub = await bootHub({ idleMs: 50, holdQuit: true });
    const a = await startAgent(hub);
    a.register.destroy();
    await waitFor(() => hub.launches[0]?.quits === 1, 2000);
    const b = await registerAgent(hub);
    const { session } = await startSession(b);
    hub.launches[0].releaseQuit();
    await session;
    expect(hub.launches.length).toBe(2);
    expect(hub.exitCode).toBe(undefined);
    expect(hub.launches[0].alive).toBe(false);
  });

  it('rejects the session of an agent that arrives during a quit that does not answer, and keeps the hub', async () => {
    const hub = await bootHub({ idleMs: 50, holdQuit: true, answersQuit: false });
    const a = await startAgent(hub);
    a.register.destroy();
    await waitFor(() => hub.launches[0]?.quits === 1, 2000);
    const b = await registerAgent(hub);
    const { session } = await startSession(b);
    hub.launches[0].releaseQuit();
    let message = '';
    try {
      await session;
    } catch (error) {
      message = sessionError(error);
    }
    expect(message).toBe('omc-browser: Firefox pid 4242 does not answer; close it and retry');
    expect(hub.exitCode).toBe(undefined);
    expect(existsSync(hub.statePath)).toBe(true);
  });
});

describe('adopted Firefox', () => {
  it('gives an adopted headless Firefox one background window and closes its old tabs', async () => {
    const adopted = new FakeFirefox(true, [
      { context: 'old-1', url: 'about:blank', clientWindow: 'old-win' },
      { context: 'old-2', url: 'https://example.org/', clientWindow: 'old-win' },
    ]);
    const hub = await bootHub({ adopt: adopted });
    await startAgent(hub);
    expect(adopted.tabs.map((tab) => tab.context)).toEqual(['fx-1']);
    const create = adopted.log.find((entry) => entry.method === 'browsingContext.create');
    expect(create?.params).toEqual({ type: 'window', background: true });
    expect(hub.launches.length).toBe(0);
  });

  it('warns when the agent asks for another headless mode than the adopted Firefox', async () => {
    const adopted = new FakeFirefox(true);
    const hub = await bootHub({ adopt: adopted });
    await waitForSetUp(adopted);
    const { reply } = await request(hub.port, registerLine(hub, { headless: false }));
    const warning = 'Firefox already runs for this profile with headless=true; this session uses it as it is';
    expect(reply.warning).toBe(warning);
  });

  it('keeps the agents registered when Firefox is lost, and starts Firefox again on the next session', async () => {
    const hub = await bootHub();
    const agent = await startAgent(hub);
    hub.launches[0].kill();
    await waitFor(() => agent.ws?.readyState === WebSocket.CLOSED);
    expect(agent.register.destroyed).toBe(false);
    await newSession(agent);
    await connectBidi(agent);
    expect(hub.launches.length).toBe(2);
    expect((await bidi(agent, 'browsingContext.getTree', {})).type).toBe('success');
  });
});

describe('takeover and failures', () => {
  it('writes the state file and serves agents when the adopt step fails', async () => {
    const statePath = join(dir, 'adopt-failed.json');
    const hub = { port: 0, token: '', statePath, exitCode: undefined, launches: [], launchArgs: [] } as Hub;
    hubs.push(hub);
    const started = await startHub({
      dataDir: join(dir, 'data'),
      statePath,
      idleMs: 60000,
      userTabPollMs: 50,
      adopt: async () => {
        throw new Error('omc-browser: controlled by another program');
      },
      onExit: (code) => {
        hub.exitCode = code;
      },
    });
    hub.port = started.port;
    hub.token = started.token;
    expect(JSON.parse(readFileSync(statePath, 'utf8')).token).toBe(hub.token);
    const { reply, socket } = await request(hub.port, registerLine(hub, { headless: true }));
    socket.destroy();
    expect(reply.ok).toBe(true);
  });

  // macOS holds the profile lock where Node cannot read it, so the hub never sees that a Firefox runs.
  it('takes over a Firefox that runs without the hub on macOS instead of starting another one', async () => {
    const platform = process.platform;
    const options: BootOptions = {};
    const hub = await bootHub(options);
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      options.adopt = new FakeFirefox(false);
      await newSession(await registerAgent(hub));
      expect(hub.launches.length).toBe(0);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it('starts Firefox on macOS when the takeover fails', async () => {
    const platform = process.platform;
    const options: BootOptions = {};
    const hub = await bootHub(options);
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      options.adoptError = new Error('omc-browser: another user listens on the port');
      await newSession(await registerAgent(hub));
      expect(hub.launches.length).toBe(1);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it('ends a takeover that Firefox does not answer within the limit, and serves agents', async () => {
    const dataDir = join(dir, 'stalled');
    const profile = join(dataDir, FIREFOX_PROFILE_DIR);
    mkdirSync(profile, { recursive: true });
    symlinkSync(`host:+${process.pid}`, join(profile, 'lock'));
    let closed = 0;
    const stub = net.createServer((socket) => {
      const greeting = JSON.stringify({ applicationType: 'gecko', marionetteProtocol: 3 });
      socket.on('error', () => {});
      socket.on('close', () => {
        closed += 1;
      });
      socket.write(`${Buffer.byteLength(greeting)}:${greeting}`);
      socket.resume();
    });
    servers.push(stub);
    await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
    writeFileSync(join(profile, 'MarionetteActivePort'), String((stub.address() as net.AddressInfo).port));
    const statePath = join(dir, 'stalled.json');
    const hub = { port: 0, token: '', statePath, exitCode: undefined, launches: [], launchArgs: [] } as Hub;
    hubs.push(hub);
    const started = await startHub({
      dataDir,
      statePath,
      idleMs: 60000,
      userTabPollMs: 50,
      adopt: (options: { dataDir: string }) => adoptFirefox({ ...options, timeoutMs: 300 }),
      onExit: (code) => {
        hub.exitCode = code;
      },
    });
    hub.port = started.port;
    hub.token = started.token;
    await waitFor(() => closed === 1, 3000);
    const agent = await registerAgent(hub);
    expect(agent.id).not.toBe('');
  });

  it('refuses to start over the state file of a hub that still runs', async () => {
    const statePath = join(dir, 'live.json');
    writeHubState(statePath, { protocol: 1, pid: process.pid, start: startTimeOf(process.pid) ?? '', port: 1, token: 'other' });
    let message = '';
    try {
      await startHub({ dataDir: join(dir, 'data'), statePath, adopt: async () => null, onExit: () => {} });
    } catch (error) {
      message = sessionError(error);
    }
    expect(message).toBe(`omc-browser: another Firefox hub (pid ${process.pid}) serves ${join(dir, 'data')}`);
    expect(readFileSync(statePath, 'utf8')).toContain('"token":"other"');
  });

  it('keeps the user tabs of an adopted Firefox when one tab check fails, and checks again', async () => {
    const adopted = new FakeFirefox(false, [{ context: 'user-1', url: 'https://example.org/', clientWindow: 'user-win' }]);
    const hub = await bootHub({ idleMs: 50, adopt: adopted });
    await waitForSetUp(adopted);
    adopted.failTrees = 1;
    await sleep(300);
    expect(adopted.failTrees).toBe(0);
    expect(adopted.quits).toBe(0);
    expect(hub.exitCode).toBe(undefined);
    adopted.userCloses('user-1');
    await waitFor(() => hub.exitCode !== undefined, 2000);
    expect(adopted.quits).toBe(1);
  });

  it('closes the connections of an adopted Firefox whose set up misses the limit, and keeps serving agents', async () => {
    const adopted = new FakeFirefox(false);
    adopted.hangMethods.push('session.subscribe');
    const hub = await bootHub({ adopt: adopted, sessionLimitMs: 100 });
    await waitFor(() => adopted.endedSessions === 1, 2000);
    expect(adopted.closed).toBe(1);
    expect(adopted.quits).toBe(0);
    expect(adopted.alive).toBe(true);
    expect(hub.exitCode).toBe(undefined);
    const agent = await startAgent(hub);
    expect(agent.id).not.toBe('');
    expect(hub.launches.length).toBe(1);
  });

  it('ends only the session of an adopted Firefox with a window when its set up fails', async () => {
    const adopted = new FakeFirefox(false);
    adopted.failSubscribe = true;
    const hub = await bootHub({ adopt: adopted });
    await waitFor(() => adopted.endedSessions === 1);
    expect(adopted.quits).toBe(0);
    expect(adopted.alive).toBe(true);
    expect(hub.exitCode).toBe(undefined);
  });

  it('quits an adopted headless Firefox when its set up fails', async () => {
    const adopted = new FakeFirefox(true);
    adopted.failSubscribe = true;
    await bootHub({ adopt: adopted });
    await waitFor(() => adopted.quits === 1);
    expect(adopted.alive).toBe(false);
  });

  it('warns an agent that asks for another headless mode than the Firefox being started', async () => {
    const hub = await bootHub({ launchDelayMs: 2000 });
    const a = await registerAgent(hub, { headless: true });
    const { session } = await startSession(a);
    const { reply, socket } = await request(hub.port, registerLine(hub, { headless: false }));
    socket.destroy();
    expect(reply.warning).toBe('Firefox already runs for this profile with headless=true; this session uses it as it is');
    await session;
  });
});

describe('background rescue and takeover before a start', () => {
  it('leaves only after the background rescue of a Firefox that did not start has ended', async () => {
    let rescued = false;
    const rescue = sleep(300).then(() => {
      rescued = true;
    });
    const hub = await bootHub({
      idleMs: 50,
      launchError: Object.assign(new Error('omc-browser: Firefox pid 1 did not start within 1 s'), { rescue }),
    });
    const agent = await registerAgent(hub);
    let message = '';
    try {
      await newSession(agent);
    } catch (error) {
      message = sessionError(error);
    }
    expect(message).toBe('omc-browser: Firefox pid 1 did not start within 1 s');
    agent.register.destroy();
    await waitFor(() => hub.exitCode !== undefined, 2000);
    expect(rescued).toBe(true);
  });

  it('takes over a Firefox that still runs on the profile before it starts another', async () => {
    const dataDir = join(dir, 'data');
    const profile = join(dataDir, FIREFOX_PROFILE_DIR);
    mkdirSync(profile, { recursive: true });
    symlinkSync(`host:+${process.pid}`, join(profile, 'lock'));
    const adopted = new FakeFirefox(true);
    let adoptCalls = 0;
    const statePath = join(dir, 'lost-state.json');
    const hub = { port: 0, token: '', statePath, exitCode: undefined, launches: [], launchArgs: [] } as Hub;
    hubs.push(hub);
    const started = await startHub({
      dataDir,
      statePath,
      idleMs: 60000,
      userTabPollMs: 50,
      adopt: async () => {
        adoptCalls += 1;
        return adoptCalls === 1 ? null : adopted;
      },
      launch: async () => {
        throw new Error('omc-browser: launch is not expected while a Firefox runs on the profile');
      },
      onExit: (code) => {
        hub.exitCode = code;
      },
    });
    hub.port = started.port;
    hub.token = started.token;
    await startAgent(hub);
    expect(adoptCalls).toBe(2);
    expect(adopted.tabs.map((tab) => tab.context)).toEqual(['fx-1']);
  });
});

describe('the idle check and a failed set up', () => {
  it('a Firefox whose tab tree does not come in time is left with its tabs, and the hub leaves', async () => {
    const adopted = new FakeFirefox(false, [{ context: 'user-1', url: 'https://example.org/', clientWindow: 'user-win' }]);
    const hub = await bootHub({ idleMs: 50, adopt: adopted, sessionLimitMs: 100 });
    await waitForSetUp(adopted);
    adopted.hangMethods.push('browsingContext.getTree');
    await waitFor(() => hub.exitCode !== undefined, 3000);
    expect(hub.exitCode).toBe(0);
    expect(adopted.quits).toBe(0);
    expect(adopted.alive).toBe(true);
    expect(adopted.closed).toBe(1);
  });

  it('a headless Firefox that this hub started and that does not quit when its set up fails is ended with SIGTERM', async () => {
    const child = spawn('sleep', ['600'], { stdio: 'ignore' });
    try {
      const hub = await bootHub({ launchPid: child.pid, failSubscribe: true, answersQuit: false });
      const agent = await registerAgent(hub, { headless: true });
      const { session } = await startSession(agent);
      await session.catch(() => {});
      await waitFor(() => child.signalCode !== null, 3000);
      expect(child.signalCode).toBe('SIGTERM');
      expect(hub.launches[0].quits).toBe(1);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('a Firefox with a window that this hub started and that does not quit when its set up fails is left running', async () => {
    const child = spawn('sleep', ['600'], { stdio: 'ignore' });
    try {
      const hub = await bootHub({ launchPid: child.pid, failSubscribe: true, answersQuit: false });
      const agent = await registerAgent(hub, { headless: false });
      const { session } = await startSession(agent);
      await session.catch(() => {});
      await waitFor(() => hub.launches.length === 1 && hub.launches[0].quits === 1, 3000);
      await sleep(100);
      expect(child.signalCode).toBe(null);
      expect(isAlive(child.pid as number)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('an adopted headless Firefox that does not quit when its set up fails is left running', async () => {
    const child = spawn('sleep', ['600'], { stdio: 'ignore' });
    try {
      const adopted = new FakeFirefox(true, [], { answersQuit: false, pid: child.pid });
      adopted.failSubscribe = true;
      await bootHub({ adopt: adopted });
      await waitFor(() => adopted.quits === 1, 3000);
      await sleep(100);
      expect(child.signalCode).toBe(null);
      expect(isAlive(child.pid as number)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('shutdown and the state file', () => {
  it('answers busy while an agent is registered', async () => {
    const hub = await bootHub();
    await startAgent(hub);
    const { reply, socket } = await request(hub.port, { token: hub.token, op: 'shutdown' });
    socket.destroy();
    expect(reply).toEqual({ ok: false, error: 'busy' });
    expect(hub.exitCode).toBe(undefined);
  });

  it('answers ok without agents, removes the state file and leaves Firefox running', async () => {
    const hub = await bootHub();
    const agent = await startAgent(hub);
    agent.register.destroy();
    let reply: any = null;
    await waitFor(async () => {
      const answer = await request(hub.port, { token: hub.token, op: 'shutdown' });
      answer.socket.destroy();
      reply = answer.reply;
      return reply.ok === true;
    });
    expect(reply).toEqual({ ok: true });
    await waitFor(() => hub.exitCode !== undefined);
    expect(hub.exitCode).toBe(0);
    expect(hub.launches[0].quits).toBe(0);
    expect(hub.launches[0].alive).toBe(true);
    expect(existsSync(hub.statePath)).toBe(false);
  });

  it('writes the state file with the token, and writes it again when it goes missing', async () => {
    const hub = await bootHub();
    const state = JSON.parse(readFileSync(hub.statePath, 'utf8'));
    expect(state.token).toBe(hub.token);
    expect(state.port).toBe(hub.port);
    expect(state.protocol).toBe(1);
    expect(statSync(hub.statePath).mode & 0o777).toBe(0o600);
    rmSync(hub.statePath);
    await waitFor(() => existsSync(hub.statePath), 6000);
  });
});

describe('broken connections', () => {
  it('a reset connection of an agent does not take the hub down', async () => {
    const hub = await bootHub();
    const agent = await startAgent(hub);
    agent.register.resetAndDestroy();
    agent.ws?.terminate();
    agent.marionette?.close();
    await sleep(50);
    const { reply, socket } = await request(hub.port, {
      protocol: 1,
      token: hub.token,
      op: 'register',
      wsPort: 1,
      headless: true,
      firefoxPath: null,
    });
    socket.destroy();
    expect(reply.ok).toBe(true);
  });

  it('a request that is cut before its line is complete does not take the hub down', async () => {
    const hub = await bootHub();
    const socket = net.connect(hub.port, '127.0.0.1');
    sockets.push(socket);
    await new Promise((resolve) => socket.once('connect', resolve));
    socket.write('{"token":');
    socket.resetAndDestroy();
    await sleep(50);
    const { reply, socket: next } = await request(hub.port, { token: 'x', op: 'shutdown' });
    next.destroy();
    expect(reply).toEqual({ ok: false, error: 'auth' });
  });
});

