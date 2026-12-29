/**
 * Tab, frame, dialog and recording ownership for the shared Firefox (scripts/firefox-hub/lanes.mjs).
 *
 * A fake Firefox records every command that reaches it. Queue limits and replay delays come from the
 * constructor, so no test waits for the real 8 s.
 */
import { describe, expect, it } from 'vitest';
import { EVENTS, Lanes } from '../../scripts/firefox-hub/lanes.mjs';

const CREATED = 'browsingContext.contextCreated';
const DESTROYED = 'browsingContext.contextDestroyed';
const PROMPT = 'browsingContext.userPromptOpened';
const DOWNLOAD = 'browsingContext.downloadWillBegin';

type Info = { context: string; url?: string; clientWindow?: string; children?: Info[] };
type Session = { id: string; events: any[] };

class FakeFirefox {
  sent: { method: string; params: any }[] = [];
  tree: Info[] = [];
  responders: Record<string, (params: any) => any> = {};

  constructor() {
    this.responders['browsingContext.getTree'] = () => ({ contexts: this.tree });
  }

  send = (method: string, params: any): Promise<any> => {
    this.sent.push({ method, params });
    const responder = this.responders[method];
    return Promise.resolve().then(() => (responder ? responder(params) : {}));
  };

  count(method: string): number {
    return this.sent.filter((call) => call.method === method).length;
  }
}

const tick = (ms = 30) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function makeLanes(options: { queueTimeoutMs?: number; headless?: boolean; launched?: boolean; contexts?: Info[] } = {}) {
  const fx = new FakeFirefox();
  fx.tree = options.contexts ?? [];
  const lanes = new Lanes({ send: fx.send, queueTimeoutMs: options.queueTimeoutMs ?? 40, replayDelayMs: 5 });
  lanes.start({ contexts: fx.tree, headless: options.headless ?? false, launched: options.launched ?? false });
  return { fx, lanes };
}

function join(lanes: Lanes, id: string): Session {
  const session: Session = { id, events: [] };
  lanes.addAgent(id);
  lanes.attach(id, (message: any) => session.events.push(message));
  return session;
}

function event(method: string, params: Record<string, unknown>) {
  return { type: 'event', method, params };
}

function created(context: string, extra: Record<string, unknown> = {}) {
  return event(CREATED, { context, parent: null, originalOpener: null, url: 'about:blank', clientWindow: 'w1', ...extra });
}

// Contexts named by the events of one method that the session received, in order.
const received = (session: Session, method: string): string[] =>
  session.events.filter((message) => message.method === method).map((message) => message.params.context);

function subscribe(lanes: Lanes, who: string, events: string[], contexts?: string[]) {
  return lanes.handle(who, { id: 99, method: 'session.subscribe', params: contexts ? { events, contexts } : { events } });
}

// The create answer comes with the contextCreated event: before it when `early` is true, as Firefox usually sends it.
async function openTab(w: ReturnType<typeof makeLanes>, who: string, context: string, early = true) {
  w.fx.responders['browsingContext.create'] = () => {
    w.fx.tree.push({ context, clientWindow: 'w1', url: 'about:blank', children: [] });
    if (early) w.lanes.event(created(context));
    return { context };
  };
  const response = await w.lanes.handle(who, { id: 1, method: 'browsingContext.create', params: {} });
  if (!early) w.lanes.event(created(context));
  return response;
}

function addFrame(w: ReturnType<typeof makeLanes>, parent: string, context: string) {
  const top = w.fx.tree.find((info) => info.context === parent);
  top?.children?.push({ context, url: 'about:blank', children: [] });
  w.lanes.event(created(context, { parent }));
}

function userTab(w: ReturnType<typeof makeLanes>, context: string) {
  w.fx.tree.push({ context, url: 'https://user.test/', clientWindow: 'w2', children: [] });
  w.lanes.event(created(context, { url: 'https://user.test/', clientWindow: 'w2' }));
}

// Agent A owns tabA with frameA and a recording shotA; agent B owns tabB. Both are subscribed to every event.
// The user has one tab, "user".
async function standard() {
  const w = makeLanes({ contexts: [{ context: 'user', url: 'https://user.test/', children: [] }] });
  const a = join(w.lanes, 'A');
  const b = join(w.lanes, 'B');
  await subscribe(w.lanes, 'A', [...EVENTS]);
  await subscribe(w.lanes, 'B', [...EVENTS]);
  await tick(10);
  await openTab(w, 'A', 'tabA');
  addFrame(w, 'tabA', 'frameA');
  w.fx.responders['browsingContext.startScreencast'] = () => ({ screencast: 'shotA' });
  await w.lanes.handle('A', { id: 2, method: 'browsingContext.startScreencast', params: { context: 'tabA' } });
  await openTab(w, 'B', 'tabB');
  return { ...w, a, b };
}

type Row = [string, 'context' | 'screencast', (id: string) => unknown];

// Every command of the table. `context` rows run with the agent's tab and with its frame; `screencast` rows with its recording.
const OWN_ROWS: Row[] = [
  ['browsingContext.getTree', 'context', (id) => ({ root: id })],
  ['browsingContext.close', 'context', (id) => ({ context: id })],
  ['browsingContext.activate', 'context', (id) => ({ context: id })],
  ['browsingContext.navigate', 'context', (id) => ({ context: id, url: 'https://example.test/' })],
  ['browsingContext.traverseHistory', 'context', (id) => ({ context: id, delta: -1 })],
  ['browsingContext.setViewport', 'context', (id) => ({ context: id, viewport: { width: 800, height: 600 } })],
  ['browsingContext.captureScreenshot', 'context', (id) => ({ context: id })],
  ['browsingContext.print', 'context', (id) => ({ context: id })],
  ['browsingContext.handleUserPrompt', 'context', (id) => ({ context: id, accept: true })],
  ['browsingContext.startScreencast', 'context', (id) => ({ context: id })],
  ['browsingContext.stopScreencast', 'screencast', (id) => ({ screencast: id })],
  ['script.evaluate', 'context', (id) => ({ target: { context: id }, expression: '1', awaitPromise: false })],
  ['script.callFunction', 'context', (id) => ({ target: { context: id }, functionDeclaration: '() => 1', awaitPromise: false })],
  ['input.performActions', 'context', (id) => ({ context: id, actions: [] })],
  ['input.setFiles', 'context', (id) => ({ context: id, element: { sharedId: 'el' }, files: [] })],
];

describe('commands on another agent\'s pages', () => {
  it.each(OWN_ROWS)('%s runs on the agent\'s own page and is refused for another agent', async (method, kind, build) => {
    const w = await standard();
    const targets = kind === 'screencast' ? ['shotA'] : ['tabA', 'frameA'];
    for (const target of targets) {
      const sentBefore = w.fx.sent.length;
      const foreign = await w.lanes.handle('B', { id: 2, method, params: build(target) });
      expect(foreign.type).toBe('error');
      expect(foreign.id).toBe(2);
      expect(foreign.error).toBe('no such frame');
      expect(foreign.message).toBe('omc-browser: this page does not belong to this session');
      expect(w.fx.sent.length).toBe(sentBefore);

      const own = await w.lanes.handle('A', { id: 1, method, params: build(target) });
      expect(own.type).toBe('success');
    }
  });

  it('refuses a getTree root that another agent owns, and a root that is unknown', async () => {
    const w = await standard();
    const foreign = await w.lanes.handle('B', { id: 1, method: 'browsingContext.getTree', params: { root: 'frameA' } });
    const unknown = await w.lanes.handle('A', { id: 1, method: 'browsingContext.getTree', params: { root: 'nope' } });
    expect(foreign.error).toBe('no such frame');
    expect(unknown.error).toBe('no such frame');
  });

  it('getTree lists only the agent\'s own tabs and their frames, and echoes the id', async () => {
    const w = await standard();
    const mine = await w.lanes.handle('A', { id: 7, method: 'browsingContext.getTree', params: {} });
    const theirs = await w.lanes.handle('B', { id: 7, method: 'browsingContext.getTree', params: {} });
    expect(mine.id).toBe(7);
    expect(theirs.id).toBe(7);
    expect(mine.result.contexts.map((info: Info) => info.context)).toEqual(['tabA']);
    expect(mine.result.contexts[0].children.map((info: Info) => info.context)).toEqual(['frameA']);
    expect(theirs.result.contexts.map((info: Info) => info.context)).toEqual(['tabB']);
  });

  it.each(['session.status', 'network.addIntercept', 'script.addPreloadScript', 'browsingContext.setBypassCSP'])(
    '%s never reaches Firefox',
    async (method) => {
      const w = await standard();
      const sentBefore = w.fx.sent.length;
      const response = await w.lanes.handle('A', { id: 3, method, params: {} });
      expect(response.type).toBe('error');
      expect(response.error).toBe('unknown command');
      expect(response.message).toBe(`omc-browser: ${method} is not available in the shared Firefox`);
      expect(w.fx.sent.length).toBe(sentBefore);
    },
  );

  it('refuses userContexts and moz: parameters before anything is sent', async () => {
    const w = await standard();
    const sentBefore = w.fx.sent.length;
    const user = await w.lanes.handle('A', { id: 1, method: 'browsingContext.getTree', params: { userContexts: ['default'] } });
    const moz = await w.lanes.handle('A', { id: 2, method: 'browsingContext.navigate', params: { context: 'tabA', 'moz:debug': true } });
    expect(user.error).toBe('invalid argument');
    expect(user.message).toBe('omc-browser: userContexts is not available in the shared Firefox');
    expect(moz.error).toBe('invalid argument');
    expect(moz.message).toBe('omc-browser: moz:debug is not available in the shared Firefox');
    expect(w.fx.sent.length).toBe(sentBefore);
  });

  it('create sends only the window parameters, whatever the agent asks for', async () => {
    const w = makeLanes();
    join(w.lanes, 'A');
    w.fx.responders['browsingContext.create'] = () => ({ context: 'tabX' });
    const response = await w.lanes.handle('A', {
      id: 1,
      method: 'browsingContext.create',
      params: { type: 'tab', userContext: 'work', 'moz:x': 1 },
    });
    expect(response.result.context).toBe('tabX');
    expect(w.fx.sent[w.fx.sent.length - 1].method).toBe('browsingContext.create');
    expect(w.fx.sent[w.fx.sent.length - 1].params).toEqual({ type: 'window', background: true });
  });

  it('session.subscribe accepts only the six events, and the contexts it names must be the agent\'s', async () => {
    const w = await standard();
    const unknownEvent = await subscribe(w.lanes, 'A', [CREATED, 'network.beforeRequestSent']);
    expect(unknownEvent.error).toBe('invalid argument');
    expect(unknownEvent.message).toContain('network.beforeRequestSent');
    const foreignContext = await subscribe(w.lanes, 'A', [PROMPT], ['tabB']);
    expect(foreignContext.error).toBe('no such frame');
    const ok = await subscribe(w.lanes, 'A', [PROMPT], ['frameA']);
    expect(typeof ok.result.subscription).toBe('string');
    expect(EVENTS.length).toBe(6);
  });

  it('session.unsubscribe takes only subscriptions, and only the agent\'s own', async () => {
    const w = await standard();
    const withEvents = await w.lanes.handle('A', { id: 1, method: 'session.unsubscribe', params: { events: [CREATED] } });
    expect(withEvents.error).toBe('invalid argument');
    expect(withEvents.message).toBe('omc-browser: events is not available in the shared Firefox');
    const sub = await subscribe(w.lanes, 'A', [PROMPT]);
    const other = await w.lanes.handle('B', { id: 2, method: 'session.unsubscribe', params: { subscriptions: [sub.result.subscription] } });
    expect(other.error).toBe('invalid argument');
    const mine = await w.lanes.handle('A', { id: 3, method: 'session.unsubscribe', params: { subscriptions: [sub.result.subscription] } });
    expect(mine.type).toBe('success');
  });
});

describe('creating tabs', () => {
  it('an event that comes before the create answer reaches the owner once, before the answer', async () => {
    const w = makeLanes();
    const a = join(w.lanes, 'A');
    await subscribe(w.lanes, 'A', [CREATED]);
    await tick(10);
    const response = await openTab(w, 'A', 'tabA', true);
    expect(response.type).toBe('success');
    expect(received(a, CREATED)).toEqual(['tabA']);
    await tick();
    expect(received(a, CREATED)).toEqual(['tabA']);
  });

  it('an event that comes after the create answer reaches the owner once', async () => {
    const w = makeLanes();
    const a = join(w.lanes, 'A');
    await subscribe(w.lanes, 'A', [CREATED]);
    await tick(10);
    await openTab(w, 'A', 'tabA', false);
    await tick();
    expect(received(a, CREATED)).toEqual(['tabA']);
  });

  it('a popup goes to the owner of its opener; a user tab and an unknown opener stay unseen', async () => {
    const w = await standard();
    w.lanes.event(created('popA', { originalOpener: 'tabA' }));
    w.lanes.event(created('popB', { originalOpener: 'tabB' }));
    w.lanes.event(created('popUser', { originalOpener: 'user' }));
    w.lanes.event(created('popNobody', { originalOpener: 'missing' }));
    userTab(w, 'userNew');
    await tick();
    expect(received(w.a, CREATED)).toEqual(['tabA', 'frameA', 'popA']);
    expect(received(w.b, CREATED)).toEqual(['tabB', 'popB']);
    expect(w.lanes.userTabs(w.fx.tree).map((info) => info.context)).toEqual(['user', 'userNew']);
  });

  it('a frame reaches the owner of its tab only', async () => {
    const w = await standard();
    expect(received(w.a, CREATED)).toEqual(['tabA', 'frameA']);
    expect(received(w.b, CREATED)).toEqual(['tabB']);
  });

  it('activate reaches Firefox only when the window holds more than one tab', async () => {
    const w = makeLanes();
    join(w.lanes, 'A');
    join(w.lanes, 'B');
    await openTab(w, 'A', 'tabA');
    const alone = await w.lanes.handle('A', { id: 1, method: 'browsingContext.activate', params: { context: 'tabA' } });
    expect(alone.type).toBe('success');
    expect(alone.result).toEqual({});
    expect(w.fx.count('browsingContext.activate')).toBe(0);

    await openTab(w, 'A', 'tabA2');
    const shared = await w.lanes.handle('A', { id: 2, method: 'browsingContext.activate', params: { context: 'tabA' } });
    expect(shared.type).toBe('success');
    expect(w.fx.count('browsingContext.activate')).toBe(1);

    const foreign = await w.lanes.handle('B', { id: 3, method: 'browsingContext.activate', params: { context: 'tabA' } });
    expect(foreign.error).toBe('no such frame');
    expect(w.fx.count('browsingContext.activate')).toBe(1);
  });
});

describe('dialogs, downloads and replays', () => {
  it('a dialog goes only to the owner of its page, and the new subscription gets the open ones again', async () => {
    const w = await standard();
    await subscribe(w.lanes, 'A', [CREATED, PROMPT]);
    await subscribe(w.lanes, 'B', [CREATED, PROMPT]);
    await tick(10);

    w.lanes.event(event(PROMPT, { context: 'frameA', type: 'alert', message: 'hi' }));
    w.lanes.event(event(PROMPT, { context: 'user', type: 'alert', message: 'user' }));
    expect(received(w.a, PROMPT)).toEqual(['frameA']);
    expect(received(w.b, PROMPT)).toEqual([]);

    w.lanes.detach('A');
    w.lanes.event(event(PROMPT, { context: 'tabA', type: 'confirm', message: 'while away' }));
    const again: Session = { id: 'A', events: [] };
    w.lanes.attach('A', (message: any) => again.events.push(message));
    await subscribe(w.lanes, 'A', [CREATED, PROMPT]);
    await tick();
    expect(received(again, PROMPT).sort()).toEqual(['frameA', 'tabA']);
    expect(received(again, CREATED)).toEqual(['tabA', 'frameA']);
    expect(received(w.b, PROMPT)).toEqual([]);
  });

  it('a new subscription replays the open tabs and dialogs once, even when new ones arrive live during the replay delay', async () => {
    const w = await standard();
    w.lanes.event(event(PROMPT, { context: 'frameA', type: 'alert', message: 'open before' }));
    w.lanes.detach('A');
    const again: Session = { id: 'A', events: [] };
    w.lanes.attach('A', (message: any) => again.events.push(message));
    await subscribe(w.lanes, 'A', [CREATED, PROMPT]);
    // Live, before the replay timer fires: a new frame and a new dialog of tabA.
    w.lanes.event(created('frameA2', { parent: 'tabA' }));
    w.lanes.event(event(PROMPT, { context: 'tabA', type: 'confirm', message: 'live' }));
    await tick();
    expect(received(again, CREATED).sort()).toEqual(['frameA', 'frameA2', 'tabA']);
    expect(received(again, PROMPT).sort()).toEqual(['frameA', 'tabA']);
  });

  it('download events reach the owner of the page only', async () => {
    const w = await standard();
    w.lanes.event(event(DOWNLOAD, { context: 'tabB', url: 'https://x.test/f' }));
    expect(received(w.b, DOWNLOAD)).toEqual(['tabB']);
    expect(received(w.a, DOWNLOAD)).toEqual([]);
  });

  it('contextDestroyed reaches the owner first; afterwards the card and its frames are gone', async () => {
    const w = await standard();
    w.lanes.event(event(DESTROYED, { context: 'tabA' }));
    expect(received(w.a, DESTROYED)).toEqual(['tabA']);
    expect(received(w.b, DESTROYED)).toEqual([]);
    const tree = await w.lanes.handle('A', { id: 1, method: 'browsingContext.getTree', params: {} });
    expect(tree.result.contexts.length).toBe(0);
    const close = await w.lanes.handle('A', { id: 2, method: 'browsingContext.close', params: { context: 'frameA' } });
    expect(close.error).toBe('no such frame');
  });
});

describe('the queue of create and activate', () => {
  it('a create that never answers ends at its limit; the queue moves on and the late tab is closed', async () => {
    const w = makeLanes({ queueTimeoutMs: 40 });
    join(w.lanes, 'A');
    join(w.lanes, 'B');
    let release: (value: unknown) => void = () => {};
    let calls = 0;
    w.fx.responders['browsingContext.create'] = () => {
      calls++;
      if (calls === 1) return new Promise((resolve) => { release = resolve; });
      return { context: 'tabB' };
    };
    const hanging = await w.lanes.handle('A', { id: 1, method: 'browsingContext.create', params: {} });
    expect(hanging.type).toBe('error');
    expect(hanging.error).toBe('unknown error');
    expect(hanging.message).toBe('omc-browser: Firefox did not finish browsingContext.create within 0.04 s');

    const next = await w.lanes.handle('B', { id: 2, method: 'browsingContext.create', params: {} });
    expect(next.result.context).toBe('tabB');

    release({ context: 'lateTab' });
    await tick();
    expect(w.fx.sent.some((call) => call.method === 'browsingContext.close' && call.params.context === 'lateTab')).toBe(true);
  });

  it('a job whose limit passes while it waits is never sent to Firefox', async () => {
    const w = makeLanes({ queueTimeoutMs: 40 });
    join(w.lanes, 'A');
    join(w.lanes, 'B');
    w.fx.responders['browsingContext.create'] = () => new Promise(() => {});
    const first = w.lanes.handle('A', { id: 1, method: 'browsingContext.create', params: {} });
    const waiting = w.lanes.handle('B', { id: 2, method: 'browsingContext.create', params: {} });
    // Holds the event loop past both limits, so both timers are due at once.
    const end = Date.now() + 60;
    while (Date.now() < end) {
      // busy wait
    }
    const [firstResponse, waitingResponse] = await Promise.all([first, waiting]);
    expect(firstResponse.error).toBe('unknown error');
    expect(waitingResponse.error).toBe('unknown error');
    expect(waitingResponse.message).toBe('omc-browser: Firefox did not finish browsingContext.create within 0.04 s');
    expect(w.fx.count('browsingContext.create')).toBe(1);
  });

  it('a create answered after its agent left closes the new tab', async () => {
    const w = makeLanes();
    join(w.lanes, 'A');
    let release: (value: unknown) => void = () => {};
    w.fx.responders['browsingContext.create'] = () => new Promise((resolve) => { release = resolve; });
    const pending = w.lanes.handle('A', { id: 1, method: 'browsingContext.create', params: {} });
    await tick(5);
    await w.lanes.dropAgent('A');
    release({ context: 'lateTab' });
    const response = await pending;
    expect(response.type).toBe('error');
    expect(w.fx.sent.some((call) => call.method === 'browsingContext.close' && call.params.context === 'lateTab')).toBe(true);
  });

  it('an activate whose limit passes while getTree is still running is never sent', async () => {
    const w = makeLanes({ queueTimeoutMs: 40 });
    join(w.lanes, 'A');
    await openTab(w, 'A', 'tabA');
    await openTab(w, 'A', 'tabA2');
    let release: (value: unknown) => void = () => {};
    w.fx.responders['browsingContext.getTree'] = () => new Promise((resolve) => { release = resolve; });
    const late = await w.lanes.handle('A', { id: 1, method: 'browsingContext.activate', params: { context: 'tabA' } });
    expect(late.error).toBe('unknown error');
    expect(late.message).toBe('omc-browser: Firefox did not finish browsingContext.activate within 0.04 s');
    // The window holds two tabs, so without the limit this answer would lead to an activate.
    release({ contexts: w.fx.tree });
    await tick();
    expect(w.fx.count('browsingContext.activate')).toBe(0);
  });
});

describe('leaving and resetting', () => {
  it('dropping an agent stops its recording, dismisses its dialog, closes its tabs and popups, and keeps the others', async () => {
    const w = await standard();
    w.lanes.event(created('popA', { originalOpener: 'tabA' }));
    w.lanes.event(event(PROMPT, { context: 'frameA', type: 'alert', message: 'x' }));
    const sentBefore = w.fx.sent.length;
    await w.lanes.dropAgent('A');
    expect(w.fx.sent.slice(sentBefore)).toEqual([
      { method: 'browsingContext.stopScreencast', params: { screencast: 'shotA' } },
      { method: 'browsingContext.handleUserPrompt', params: { context: 'frameA', accept: false } },
      { method: 'browsingContext.close', params: { context: 'tabA', promptUnload: false } },
      { method: 'browsingContext.close', params: { context: 'popA', promptUnload: false } },
    ]);

    w.lanes.event(created('popLate', { originalOpener: 'tabA' }));
    expect(w.fx.sent.some((call) => call.params.context === 'popLate')).toBe(true);

    const bTree = await w.lanes.handle('B', { id: 1, method: 'browsingContext.getTree', params: {} });
    expect(bTree.result.contexts.map((info: Info) => info.context)).toEqual(['tabB']);
  });

  it('a cleanup command that never answers does not hold up the agent\'s other tabs', async () => {
    const w = await standard();
    w.lanes.event(created('popA', { originalOpener: 'tabA' }));
    w.lanes.event(event(PROMPT, { context: 'frameA', type: 'alert', message: 'x' }));
    w.fx.responders['browsingContext.stopScreencast'] = () => new Promise(() => {});
    w.fx.responders['browsingContext.handleUserPrompt'] = () => new Promise(() => {});
    w.fx.responders['browsingContext.close'] = (params) => (params.context === 'tabA' ? new Promise(() => {}) : {});
    const sentBefore = w.fx.sent.length;
    await w.lanes.dropAgent('A');
    expect(w.fx.sent.slice(sentBefore).map((call) => call.method)).toEqual([
      'browsingContext.stopScreencast',
      'browsingContext.handleUserPrompt',
      'browsingContext.close',
      'browsingContext.close',
    ]);
    expect(w.fx.sent.slice(sentBefore).map((call) => call.params.context)).toEqual([undefined, 'frameA', 'tabA', 'popA']);
    const bTree = await w.lanes.handle('B', { id: 1, method: 'browsingContext.getTree', params: {} });
    expect(bTree.result.contexts.map((info: Info) => info.context)).toEqual(['tabB']);
  });

  it('a recording outlives its closed tab: only its own agent can stop it, with stopScreencast', async () => {
    const w = await standard();
    w.lanes.event(event(DESTROYED, { context: 'tabA' }));
    const sentBefore = w.fx.sent.length;
    const foreign = await w.lanes.handle('B', { id: 1, method: 'browsingContext.stopScreencast', params: { screencast: 'shotA' } });
    expect(foreign.error).toBe('no such frame');
    expect(w.fx.sent.length).toBe(sentBefore);

    const own = await w.lanes.handle('A', { id: 2, method: 'browsingContext.stopScreencast', params: { screencast: 'shotA' } });
    expect(own.type).toBe('success');
    expect(w.fx.sent.slice(sentBefore)).toEqual([{ method: 'browsingContext.stopScreencast', params: { screencast: 'shotA' } }]);

    const again = await w.lanes.handle('A', { id: 3, method: 'browsingContext.stopScreencast', params: { screencast: 'shotA' } });
    expect(again.error).toBe('no such frame');
  });

  it('dropping an agent stops a recording whose tab is already closed', async () => {
    const w = await standard();
    w.lanes.event(event(DESTROYED, { context: 'tabA' }));
    const sentBefore = w.fx.sent.length;
    await w.lanes.dropAgent('A');
    expect(w.fx.sent.slice(sentBefore)).toEqual([{ method: 'browsingContext.stopScreencast', params: { screencast: 'shotA' } }]);
  });

  it('a dropped agent tab is not a user tab, and the user tab is', async () => {
    const w = await standard();
    expect(w.lanes.userTabs(w.fx.tree).map((info) => info.context)).toEqual(['user']);
    await w.lanes.dropAgent('A');
    expect(w.lanes.userTabs(w.fx.tree).map((info) => info.context)).toEqual(['user']);
  });

  it('the blank tab that the launch opened is not a user tab until it navigates', () => {
    const w = makeLanes({
      launched: true,
      contexts: [
        { context: 'start', url: 'about:blank', children: [] },
        { context: 'newtab', url: 'about:newtab', children: [] },
      ],
    });
    expect(w.lanes.userTabs(w.fx.tree).map((info) => info.context)).toEqual(['newtab']);
    w.fx.tree[0].url = 'https://x.test/';
    expect(w.lanes.userTabs(w.fx.tree).map((info) => info.context)).toEqual(['start', 'newtab']);
    w.fx.tree.push({ context: 'blankNew', url: 'about:blank', children: [] });
    expect(w.lanes.userTabs(w.fx.tree).map((info) => info.context)).toEqual(['start', 'newtab', 'blankNew']);
  });

  it('a profile without a window has no user tabs', () => {
    const w = makeLanes({ headless: true, contexts: [{ context: 'user', url: 'https://user.test/', children: [] }] });
    expect(w.lanes.userTabs(w.fx.tree)).toEqual([]);
  });

  it('when Firefox is gone the waiting job fails, the state is cleared, and a new start begins empty', async () => {
    const w = makeLanes();
    join(w.lanes, 'A');
    await openTab(w, 'A', 'tabA');
    w.fx.responders['browsingContext.create'] = () => new Promise(() => {});
    const pending = w.lanes.handle('A', { id: 1, method: 'browsingContext.create', params: {} });
    await tick(5);
    w.lanes.reset();
    const failed = await pending;
    expect(failed.error).toBe('unknown error');
    expect(failed.message).toBe('omc-browser: the connection to Firefox was lost');
    const offline = await w.lanes.handle('A', { id: 2, method: 'browsingContext.getTree', params: {} });
    expect(offline.message).toBe('omc-browser: the connection to Firefox was lost');

    w.lanes.start({ contexts: [], headless: false, launched: false });
    const fresh = await w.lanes.handle('A', { id: 3, method: 'browsingContext.getTree', params: {} });
    expect(fresh.result.contexts.length).toBe(0);
  });
});
