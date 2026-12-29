/**
 * Ownership of tabs, frames, dialogs and recordings when several agents share one Firefox.
 *
 * Pure logic: every command to Firefox goes through the injected `send(method, params)`, and the
 * timers come from the constructor. The module opens no sockets and starts no processes.
 */
import { randomUUID } from 'node:crypto';

export const EVENTS = [
  'browsingContext.contextCreated',
  'browsingContext.contextDestroyed',
  'browsingContext.userPromptOpened',
  'browsingContext.userPromptClosed',
  'browsingContext.downloadWillBegin',
  'browsingContext.downloadEnd',
];

const CONTEXT_CREATED = 'browsingContext.contextCreated';
const CONTEXT_DESTROYED = 'browsingContext.contextDestroyed';
const PROMPT_OPENED = 'browsingContext.userPromptOpened';
const PROMPT_CLOSED = 'browsingContext.userPromptClosed';
const DOWNLOAD_BEGIN = 'browsingContext.downloadWillBegin';
const DOWNLOAD_END = 'browsingContext.downloadEnd';

// Commands whose `context` must belong to the agent. Their parameters are passed on unchanged.
const OWN_CONTEXT_COMMANDS = new Set([
  'browsingContext.navigate',
  'browsingContext.traverseHistory',
  'browsingContext.setViewport',
  'browsingContext.captureScreenshot',
  'browsingContext.print',
  'browsingContext.handleUserPrompt',
  'input.performActions',
  'input.setFiles',
]);

const COMMANDS = new Set([
  'browsingContext.getTree',
  'browsingContext.create',
  'browsingContext.close',
  'browsingContext.activate',
  'browsingContext.startScreencast',
  'browsingContext.stopScreencast',
  'script.evaluate',
  'script.callFunction',
  'session.subscribe',
  'session.unsubscribe',
  ...OWN_CONTEXT_COMMANDS,
]);

const SUBSCRIBE_PARAMS = new Set(['events', 'contexts']);

class LaneError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const noSuchFrame = () => new LaneError('no such frame', 'omc-browser: this page does not belong to this session');
const invalidArgument = (name) => new LaneError('invalid argument', `omc-browser: ${name} is not available in the shared Firefox`);
const unknownCommand = (name) => new LaneError('unknown command', `omc-browser: ${name} is not available in the shared Firefox`);
const connectionLost = () => new LaneError('unknown error', 'omc-browser: the connection to Firefox was lost');
const sessionClosed = () => new LaneError('unknown error', 'omc-browser: this session is closed');
const timedOut = (method, ms) => new LaneError('unknown error', `omc-browser: Firefox did not finish ${method} within ${Number((ms / 1000).toFixed(3))} s`);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function failure(id, error) {
  return {
    type: 'error',
    id,
    error: typeof error?.code === 'string' ? error.code : 'unknown error',
    message: typeof error?.message === 'string' ? error.message : 'omc-browser: Firefox failed',
  };
}

function wants(sub, method, context) {
  return sub.events.has(method) && (sub.contexts === null || sub.contexts.has(context));
}

export class Lanes {
  #call;
  #queueTimeoutMs;
  #replayDelayMs;
  #agents = new Map(); // agent -> { emit, subs }
  #started = false;
  #headless = true;
  #gen = 0;
  #parent = new Map(); // context -> parent context, or null for a top-level tab
  #owners = new Map(); // top-level context -> agent
  #created = new Map(); // context -> contextCreated params
  #prompts = new Map(); // context -> open userPromptOpened params
  #startup = new Set(); // blank tab that the launch opened
  #screencasts = new Map(); // screencast id -> the agent that started it
  #queue = []; // create and activate jobs waiting for their turn
  #current = null; // the job that Firefox is working on

  constructor({ send, queueTimeoutMs = 8000, replayDelayMs = 50 }) {
    this.#call = async (method, params) => send(method, params);
    this.#queueTimeoutMs = queueTimeoutMs;
    this.#replayDelayMs = replayDelayMs;
  }

  // Called with the first getTree after Firefox starts. `launched` is true when this hub started Firefox.
  start({ contexts = [], headless, launched }) {
    this.#clearState();
    this.#started = true;
    this.#headless = Boolean(headless);
    const walk = (list, parent) => {
      for (const info of list) {
        this.#parent.set(info.context, parent);
        if (parent === null && launched && info.url === 'about:blank') this.#startup.add(info.context);
        walk(info.children ?? [], info.context);
      }
    };
    walk(contexts, null);
  }

  // Firefox is gone: forget every tab, dialog and recording, and fail the waiting jobs.
  reset() {
    this.#gen++;
    this.#started = false;
    const pending = this.#current ? [...this.#queue, this.#current] : [...this.#queue];
    this.#queue = [];
    this.#current = null;
    this.#clearState();
    for (const entry of pending) this.#reject(entry, connectionLost());
  }

  addAgent(agent) {
    if (!this.#agents.has(agent)) this.#agents.set(agent, { emit: null, subs: [] });
  }

  // A new BiDi session of the agent. Subscriptions of the previous session are gone.
  attach(agent, emit) {
    const rec = this.#record(agent);
    rec.emit = emit;
    rec.subs = [];
  }

  // The BiDi session ended. The agent's tabs stay its own.
  detach(agent) {
    const rec = this.#agents.get(agent);
    if (rec) {
      rec.emit = null;
      rec.subs = [];
    }
  }

  // Runs one agent command. Resolves with the BiDi response; never rejects.
  async handle(agent, command) {
    const id = command?.id;
    try {
      return { type: 'success', id, result: await this.#dispatch(agent, command) };
    } catch (error) {
      return failure(id, error);
    }
  }

  // The agent is gone: stop its recordings, dismiss its dialogs, close its tabs and drop its waiting jobs.
  async dropAgent(agent) {
    if (!this.#agents.has(agent)) return;
    const dropped = this.#queue.filter((entry) => entry.agent === agent);
    this.#queue = this.#queue.filter((entry) => entry.agent !== agent);
    for (const entry of dropped) this.#reject(entry, sessionClosed());
    this.#agents.delete(agent);
    for (const [screencast, owner] of [...this.#screencasts]) {
      if (owner !== agent) continue;
      this.#screencasts.delete(screencast);
      await this.#quiet('browsingContext.stopScreencast', { screencast });
    }
    for (const context of [...this.#prompts.keys()]) {
      if (this.#owner(context) === agent) await this.#quiet('browsingContext.handleUserPrompt', { context, accept: false });
    }
    for (const [context, owner] of [...this.#owners]) {
      if (owner === agent) await this.#quiet('browsingContext.close', { context, promptUnload: false });
    }
  }

  // An event from Firefox.
  event(message) {
    const method = message?.method;
    const params = message?.params;
    const context = params?.context;
    if (typeof context !== 'string') return;
    switch (method) {
      case CONTEXT_CREATED:
        this.#onCreated(params);
        return;
      case CONTEXT_DESTROYED:
        this.#onDestroyed(params);
        return;
      case PROMPT_OPENED:
        this.#prompts.set(context, params);
        this.#notify(method, params);
        return;
      case PROMPT_CLOSED:
        this.#prompts.delete(context);
        this.#notify(method, params);
        return;
      case DOWNLOAD_BEGIN:
      case DOWNLOAD_END:
        this.#notify(method, params);
        return;
      default:
        return;
    }
  }

  // Top-level tabs that belong to the user. Empty in headless mode.
  userTabs(contexts = []) {
    if (!this.#started || this.#headless) return [];
    return contexts.filter((info) => {
      if (this.#owner(info.context) !== undefined) return false;
      return !(this.#startup.has(info.context) && info.url === 'about:blank');
    });
  }

  async #dispatch(agent, command) {
    const method = command?.method;
    const params = command?.params ?? {};
    if (!this.#started) throw connectionLost();
    if (!this.#agents.has(agent)) throw sessionClosed();
    if (!COMMANDS.has(method)) throw unknownCommand(String(method));
    if (!isPlainObject(params)) throw invalidArgument('params');
    if (method !== 'browsingContext.create') {
      for (const key of Object.keys(params)) {
        if (key === 'userContexts' || key.startsWith('moz:')) throw invalidArgument(key);
      }
    }
    if (OWN_CONTEXT_COMMANDS.has(method)) {
      this.#requireOwned(agent, params.context);
      return this.#call(method, { ...params });
    }
    switch (method) {
      case 'browsingContext.getTree':
        return this.#getTree(agent, params);
      case 'browsingContext.create':
        return this.#create(agent);
      case 'browsingContext.close':
        this.#requireOwned(agent, params.context);
        return this.#call(method, { context: params.context, promptUnload: false });
      case 'browsingContext.activate':
        this.#requireOwned(agent, params.context);
        return this.#activate(agent, params);
      case 'browsingContext.startScreencast':
        this.#requireOwned(agent, params.context);
        return this.#startScreencast(agent, params);
      case 'browsingContext.stopScreencast':
        return this.#stopScreencast(agent, params);
      case 'script.evaluate':
      case 'script.callFunction':
        return this.#script(agent, method, params);
      case 'session.subscribe':
        return this.#subscribe(agent, params);
      case 'session.unsubscribe':
        return this.#unsubscribe(agent, params);
      default:
        throw unknownCommand(String(method));
    }
  }

  async #getTree(agent, params) {
    if (params.root !== undefined) this.#requireOwned(agent, params.root);
    const result = await this.#call('browsingContext.getTree', { ...params });
    const contexts = (result?.contexts ?? []).filter((info) => this.#owner(info.context) === agent);
    return { ...result, contexts };
  }

  #create(agent) {
    return this.#enqueue(
      agent,
      'browsingContext.create',
      () => this.#call('browsingContext.create', { type: 'window', background: true }),
      (late) => this.#quiet('browsingContext.close', { context: late?.context, promptUnload: false }),
    ).then(async (result) => {
      const context = result?.context;
      if (typeof context !== 'string') return result;
      if (!this.#agents.has(agent)) {
        await this.#quiet('browsingContext.close', { context, promptUnload: false });
        throw sessionClosed();
      }
      this.#owners.set(context, agent);
      const created = this.#created.get(context);
      if (created) this.#deliver(agent, CONTEXT_CREATED, context, created);
      return result;
    });
  }

  #activate(agent, params) {
    return this.#enqueue(agent, 'browsingContext.activate', async (entry) => {
      const tree = await this.#call('browsingContext.getTree', { maxDepth: 0 });
      // The limit may have passed while Firefox answered; the agent already has its error, so nothing is sent.
      if (entry.done) return {};
      const contexts = tree?.contexts ?? [];
      const info = contexts.find((c) => c.context === params.context);
      const window = info?.clientWindow;
      const shared = window === undefined || contexts.filter((c) => c.clientWindow === window).length > 1;
      if (!shared) return {};
      return this.#call('browsingContext.activate', { ...params });
    });
  }

  async #startScreencast(agent, params) {
    const result = await this.#call('browsingContext.startScreencast', { ...params });
    const screencast = result?.screencast;
    if (typeof screencast !== 'string') return result;
    if (!this.#agents.has(agent)) {
      await this.#quiet('browsingContext.stopScreencast', { screencast });
      throw sessionClosed();
    }
    this.#screencasts.set(screencast, agent);
    return result;
  }

  async #stopScreencast(agent, params) {
    if (this.#screencasts.get(params.screencast) !== agent) throw noSuchFrame();
    const result = await this.#call('browsingContext.stopScreencast', { ...params });
    this.#screencasts.delete(params.screencast);
    return result;
  }

  #script(agent, method, params) {
    const target = params.target;
    if (!isPlainObject(target)) throw noSuchFrame();
    if ('realm' in target) throw invalidArgument('target.realm');
    this.#requireOwned(agent, target.context);
    return this.#call(method, { ...params });
  }

  async #subscribe(agent, params) {
    for (const key of Object.keys(params)) {
      if (!SUBSCRIBE_PARAMS.has(key)) throw invalidArgument(key);
    }
    const { events } = params;
    if (!Array.isArray(events) || !events.every((name) => typeof name === 'string')) throw invalidArgument('events');
    for (const name of events) {
      if (!EVENTS.includes(name)) throw invalidArgument(name);
    }
    let contexts = null;
    if (params.contexts !== undefined) {
      if (!Array.isArray(params.contexts)) throw invalidArgument('contexts');
      for (const context of params.contexts) this.#requireOwned(agent, context);
      contexts = new Set(params.contexts);
    }
    const sub = { id: randomUUID(), events: new Set(events), contexts, pending: this.#openFor(agent, events, contexts) };
    this.#record(agent).subs.push(sub);
    setTimeout(() => this.#replay(agent, sub), this.#replayDelayMs);
    return { subscription: sub.id };
  }

  #unsubscribe(agent, params) {
    for (const key of Object.keys(params)) {
      if (key !== 'subscriptions') throw invalidArgument(key);
    }
    const ids = params.subscriptions;
    if (!Array.isArray(ids)) throw invalidArgument('subscriptions');
    const rec = this.#record(agent);
    for (const id of ids) {
      if (!rec.subs.some((sub) => sub.id === id)) throw invalidArgument('subscriptions');
    }
    rec.subs = rec.subs.filter((sub) => !ids.includes(sub.id));
    return {};
  }

  #onCreated(params) {
    const context = params.context;
    const parent = params.parent ?? null;
    this.#created.set(context, params);
    this.#parent.set(context, parent);
    if (parent === null && typeof params.originalOpener === 'string') {
      const opener = this.#owner(params.originalOpener);
      if (opener !== undefined) this.#owners.set(context, opener);
    }
    const owner = this.#owner(context);
    if (owner === undefined) return;
    if (!this.#agents.has(owner)) {
      if (parent === null) void this.#quiet('browsingContext.close', { context, promptUnload: false });
      return;
    }
    this.#deliver(owner, CONTEXT_CREATED, context, params);
  }

  #onDestroyed(params) {
    const context = params.context;
    const owner = this.#owner(context);
    if (owner !== undefined) this.#deliver(owner, CONTEXT_DESTROYED, context, params);
    this.#forget(context);
  }

  #notify(method, params) {
    const owner = this.#owner(params.context);
    if (owner !== undefined) this.#deliver(owner, method, params.context, params);
  }

  #deliver(agent, method, context, params) {
    const rec = this.#agents.get(agent);
    if (!rec?.emit) return;
    const subs = rec.subs.filter((sub) => wants(sub, method, context));
    if (subs.length === 0) return;
    for (const sub of subs) sub.pending.get(method)?.delete(context);
    rec.emit({ type: 'event', method, params });
  }

  // The tabs and dialogs that a new subscription has to receive: the agent's open ones at this moment.
  #openFor(agent, events, contexts) {
    const mine = (context) => this.#owner(context) === agent && (contexts === null || contexts.has(context));
    const pending = new Map();
    if (events.includes(CONTEXT_CREATED)) pending.set(CONTEXT_CREATED, new Set([...this.#created.keys()].filter(mine)));
    if (events.includes(PROMPT_OPENED)) pending.set(PROMPT_OPENED, new Set([...this.#prompts.keys()].filter(mine)));
    return pending;
  }

  // Sends the open tabs and frames that a new subscription has not received live, parents first, then open dialogs.
  #replay(agent, sub) {
    const rec = this.#agents.get(agent);
    if (!rec?.emit || !rec.subs.includes(sub)) return;
    const emit = rec.emit;
    for (const method of [CONTEXT_CREATED, PROMPT_OPENED]) {
      const open = sub.pending.get(method);
      if (!open) continue;
      const contexts = [...open].sort((a, b) => this.#depth(a) - this.#depth(b));
      for (const context of contexts) {
        const params = method === CONTEXT_CREATED ? this.#created.get(context) : this.#prompts.get(context);
        if (params && this.#owner(context) === agent) emit({ type: 'event', method, params });
      }
    }
  }

  // Forgets a context and its frames. Used after contextDestroyed has been sent to the owner.
  // Recordings stay with their agent until stopScreencast or dropAgent.
  #forget(context) {
    const dead = new Set([context]);
    let grew;
    do {
      grew = false;
      for (const [child, parent] of this.#parent) {
        if (dead.has(parent) && !dead.has(child)) {
          dead.add(child);
          grew = true;
        }
      }
    } while (grew);
    for (const id of dead) {
      this.#parent.delete(id);
      this.#owners.delete(id);
      this.#created.delete(id);
      this.#prompts.delete(id);
      this.#startup.delete(id);
    }
  }

  #requireOwned(agent, context) {
    if (this.#owner(context) !== agent) throw noSuchFrame();
  }

  #record(agent) {
    const rec = this.#agents.get(agent);
    if (!rec) throw new Error(`lanes: unknown agent ${agent}`);
    return rec;
  }

  #owner(context) {
    if (typeof context !== 'string') return undefined;
    return this.#owners.get(this.#top(context));
  }

  #top(context) {
    let current = context;
    for (let steps = this.#parent.size; steps > 0; steps--) {
      const parent = this.#parent.get(current);
      if (!parent) return current;
      current = parent;
    }
    return current;
  }

  #depth(context) {
    let depth = 0;
    let parent = this.#parent.get(context);
    for (let steps = this.#parent.size; parent && steps > 0; steps--) {
      depth++;
      parent = this.#parent.get(parent);
    }
    return depth;
  }

  #clearState() {
    this.#parent.clear();
    this.#owners.clear();
    this.#created.clear();
    this.#prompts.clear();
    this.#startup.clear();
    this.#screencasts.clear();
  }

  // One job for Firefox at a time. The limit counts from the moment the job enters the queue; a job
  // whose limit passes before it starts is never sent. A job that is still running at its limit
  // frees the queue; if it answers later, a context it created is closed.
  #enqueue(agent, method, job, onLate = null) {
    return new Promise((resolve, reject) => {
      const entry = {
        agent,
        method,
        job,
        onLate,
        gen: this.#gen,
        deadline: performance.now() + this.#queueTimeoutMs,
        done: false,
        resolve,
        reject,
        timer: null,
      };
      entry.timer = setTimeout(() => this.#expire(entry), this.#queueTimeoutMs);
      this.#queue.push(entry);
      this.#pump();
    });
  }

  #pump() {
    while (this.#current === null && this.#queue.length > 0) {
      const entry = this.#queue.shift();
      if (entry.done) continue;
      if (performance.now() >= entry.deadline) {
        this.#reject(entry, timedOut(entry.method, this.#queueTimeoutMs));
        continue;
      }
      this.#current = entry;
      this.#run(entry);
    }
  }

  #run(entry) {
    let pending;
    try {
      pending = Promise.resolve(entry.job(entry));
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.then(
      (result) => this.#settle(entry, null, result),
      (error) => this.#settle(entry, error, undefined),
    );
  }

  #settle(entry, error, result) {
    if (this.#current === entry) this.#current = null;
    if (entry.done) {
      if (!error && entry.onLate && entry.gen === this.#gen) void entry.onLate(result);
    } else {
      entry.done = true;
      clearTimeout(entry.timer);
      if (error) entry.reject(error);
      else entry.resolve(result);
    }
    this.#pump();
  }

  #expire(entry) {
    if (entry.done) return;
    this.#queue = this.#queue.filter((other) => other !== entry);
    if (this.#current === entry) this.#current = null;
    this.#reject(entry, timedOut(entry.method, this.#queueTimeoutMs));
    this.#pump();
  }

  #reject(entry, error) {
    if (entry.done) return;
    entry.done = true;
    clearTimeout(entry.timer);
    entry.reject(error);
  }

  // A cleanup command with the same limit as the queued jobs. If Firefox does not answer in time, the caller goes on.
  async #quiet(method, params) {
    if (method === 'browsingContext.close' && typeof params?.context !== 'string') return;
    let timer;
    const limit = new Promise((resolve) => {
      timer = setTimeout(resolve, this.#queueTimeoutMs);
    });
    try {
      await Promise.race([this.#call(method, params), limit]);
    } catch {
      // The context or recording is already gone.
    } finally {
      clearTimeout(timer);
    }
  }
}
