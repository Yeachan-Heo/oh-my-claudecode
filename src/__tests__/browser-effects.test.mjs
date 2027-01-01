/* global Event, EventTarget */
// Effects of a browser action (scripts/lib/browser-effects.mjs) and the event hook of the dialog guard
// (scripts/lib/browser-dialog-guard.mjs). No browser runs: events are fed in directly, and the clock is injected.
import { describe, expect, it, vi } from 'vitest';
import { createEffectsLog } from '../../scripts/lib/browser-effects.mjs';
import { startDialogGuard } from '../../scripts/lib/browser-dialog-guard.mjs';

const T0 = 1_000_000;
const now = () => T0;
const noTargets = () => [];

// Events as the guard passes them on: a method, an optional session, and params.
const attach = (log, sessionId, targetId, targetInfo = {}) =>
  log.onEvent({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: { targetId, type: 'page', ...targetInfo } } });
const frame = (log, sessionId, frameInfo) => log.onEvent({ method: 'Page.frameNavigated', sessionId, params: { frame: frameInfo } });
const download = (log, frameId, suggestedFilename, { method = 'Browser.downloadWillBegin', sessionId, guid } = {}) =>
  log.onEvent({ method, sessionId, params: { frameId, suggestedFilename, guid } });
const consoleError = (log, sessionId, text, timestamp = T0 + 1) =>
  log.onEvent({
    method: 'Runtime.consoleAPICalled',
    sessionId,
    params: { type: 'error', args: [{ type: 'string', value: text }], timestamp },
  });
const runtimeEnables = (send, sessionId) =>
  send.mock.calls.filter(([method, , session]) => method === 'Runtime.enable' && session === sessionId);

describe('createEffectsLog: lines of one action', () => {
  it('gives navigation, a new page, a download and a console error in event order', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    const send = vi.fn();
    log.connect(send);
    attach(log, 'S1', 'T1');
    log.own('T1');
    const token = log.begin('T1');

    frame(log, 'S1', { id: 'F1', url: 'https://a.test/done' });
    attach(log, 'S2', 'T2', { openerId: 'T1' });
    frame(log, 'S2', { id: 'F2', url: 'https://c.test/' });
    download(log, 'F1', 'r.csv');
    consoleError(log, 'S1', 'boom');

    expect(await log.end(token)).toEqual([
      'Now at https://a.test/done',
      'Opened a new page: https://c.test/ (list_pages shows its number)',
      'Download started: r.csv',
      'Console error: boom',
    ]);
  });

  it('takes the address of a new page from the target list when it has no navigation of its own', async () => {
    const log = createEffectsLog({ listTargets: () => [{ targetId: 'T2', url: 'https://b.test/' }], now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    const token = log.begin('T1');
    attach(log, 'S2', 'T2', { openerId: 'T1' });

    expect(await log.end(token)).toEqual([
      'Opened a new page: https://b.test/ (list_pages shows its number)',
    ]);
  });

  it('gives the variant without an address when the list has none, or only about:blank', async () => {
    for (const url of [undefined, '', 'about:blank']) {
      const log = createEffectsLog({ listTargets: () => [{ targetId: 'T2', url }], now });
      log.connect(vi.fn());
      attach(log, 'S1', 'T1');
      const token = log.begin('T1');
      attach(log, 'S2', 'T2', { openerId: 'T1' });

      expect(await log.end(token)).toEqual(['Opened a new page (list_pages shows its address)']);
    }
  });

  it('does not wait for a target list that never answers', async () => {
    const log = createEffectsLog({ listTargets: () => new Promise(() => {}), now, listTimeoutMs: 5 });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    const token = log.begin('T1');
    attach(log, 'S2', 'T2', { openerId: 'T1' });

    expect(await log.end(token)).toEqual(['Opened a new page (list_pages shows its address)']);
  });

  it('gives the last address of the page, not the first one', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    const token = log.begin('T1');
    frame(log, 'S1', { id: 'F1', url: 'https://a.test/one' });
    frame(log, 'S1', { id: 'F1', url: 'https://a.test/two' });

    expect(await log.end(token)).toEqual(['Now at https://a.test/two']);
  });

  it('counts a same-document navigation of the main frame and ignores one of a subframe', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    frame(log, 'S1', { id: 'F1', url: 'https://a.test/' });
    const token = log.begin('T1');
    log.onEvent({ method: 'Page.navigatedWithinDocument', sessionId: 'S1', params: { frameId: 'SUB', url: 'https://a.test/sub' } });
    log.onEvent({ method: 'Page.navigatedWithinDocument', sessionId: 'S1', params: { frameId: 'F1', url: 'https://a.test/#top' } });

    expect(await log.end(token)).toEqual(['Now at https://a.test/#top']);
  });

  it('gives a load failure for an unreachable frame, without a navigation line', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    const token = log.begin('T1');
    frame(log, 'S1', { id: 'F1', url: 'chrome-error://chromewebdata/', unreachableUrl: 'https://fail.test/' });

    expect(await log.end(token)).toEqual(['Load failed: https://fail.test/']);
  });

  it('skips a download from a frame it does not know', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    const token = log.begin('T1');
    download(log, 'UNKNOWN', 'x.bin');

    expect(await log.end(token)).toEqual([]);
  });

  it('takes a page download by its session when the frame has no event yet', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    const token = log.begin('T1');
    download(log, 'UNKNOWN', 'c.bin', { method: 'Page.downloadWillBegin', sessionId: 'S1' });

    expect(await log.end(token)).toEqual(['Download started: c.bin']);
  });

  it('reports a download of a target=_blank page from the browser event, whose frame id is the new page target', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    const token = log.begin('T1');
    attach(log, 'S2', 'T2', { openerId: 'T1' });
    download(log, 'T2', 'b.csv', { guid: 'G-blank' });

    expect(await log.end(token)).toEqual([
      'Opened a new page (list_pages shows its address)',
      'Download started: b.csv',
    ]);
  });

  it('counts a download that both download events report once', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    frame(log, 'S1', { id: 'F1', url: 'https://a.test/' });
    const token = log.begin('T1');
    download(log, 'F1', 'r.csv', { method: 'Page.downloadWillBegin', sessionId: 'S1', guid: 'G1' });
    download(log, 'F1', 'r.csv', { guid: 'G1' });

    expect(await log.end(token)).toEqual(['Download started: r.csv']);
  });

  it('gives no line when nothing happened, and keeps no event of an action after it ended', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    const token = log.begin('T1');
    expect(await log.end(token)).toEqual([]);

    consoleError(log, 'S1', 'after the action');
    const next = log.begin('T1');
    expect(await log.end(next)).toEqual([]);
  });

  it('gives the address of a frame with its fragment, and the address of a subframe is not a navigation', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    const token = log.begin('T1');
    frame(log, 'S1', { id: 'F1', url: 'https://a.test/app', urlFragment: '#/settings' });
    frame(log, 'S1', { id: 'SUB', parentId: 'F1', url: 'https://ads.test/' });

    expect(await log.end(token)).toEqual(['Now at https://a.test/app#/settings']);
  });

  it('redacts the address of every line that carries one', async () => {
    const log = createEffectsLog({ listTargets: () => [{ targetId: 'T2', url: 'https://b.test/?token=abc' }], now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    const token = log.begin('T1');
    frame(log, 'S1', { id: 'F1', url: 'https://a.test/?token=abc' });
    attach(log, 'S2', 'T2', { openerId: 'T1' });
    frame(log, 'S2', { id: 'F2', url: 'https://c.test/?token=abc' });
    frame(log, 'S1', { id: 'F1', url: 'https://a.test/?token=abc', unreachableUrl: 'https://d.test/?token=abc' });

    const lines = await log.end(token);
    expect(lines).toEqual([
      'Now at https://a.test/?token=***',
      'Opened a new page: https://c.test/?token=*** (list_pages shows its number)',
      'Load failed: https://d.test/?token=***',
    ]);
  });
});

describe('createEffectsLog: console errors', () => {
  it('gives no line for an error from before the action, which Runtime.enable replays', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    const token = log.begin('T1');
    // Runtime.enable replays a message from before the action after it has begun.
    consoleError(log, 'S1', 'old', T0 - 1);

    expect(await log.end(token)).toEqual([]);
  });

  it('lists at most three errors, then counts the rest', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    const token = log.begin('T1');
    for (let index = 1; index <= 5; index += 1) consoleError(log, 'S1', `error ${index}`);

    expect(await log.end(token)).toEqual([
      'Console error: error 1',
      'Console error: error 2',
      'Console error: error 3',
      '2 more console errors: see list_console_messages',
    ]);
  });

  it('cuts an error to 200 characters and redacts the secrets in it', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    const token = log.begin('T1');
    consoleError(log, 'S1', `https://x.test/?token=abc ${'y'.repeat(300)}`);

    const [line] = await log.end(token);
    expect(line.startsWith('Console error: https://x.test/?token=*** ')).toBe(true);
    expect(line.length).toBe('Console error: '.length + 200);
    expect(line).not.toContain('abc');
  });

  it('gives a line for an uncaught exception', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    const token = log.begin('T1');
    log.onEvent({
      method: 'Runtime.exceptionThrown',
      sessionId: 'S1',
      params: { timestamp: T0 + 1, exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: x is null' } } },
    });

    expect(await log.end(token)).toEqual(['Console error: TypeError: x is null']);
  });
});

describe('createEffectsLog: owned pages and foreign pages', () => {
  it('sends Runtime.enable to an owned page once, and never to a foreign page', () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    const send = vi.fn();
    log.connect(send);
    attach(log, 'S9', 'T9');
    consoleError(log, 'S9', 'someone else');
    expect(runtimeEnables(send, 'S9')).toEqual([]);

    log.own('T9');
    log.own('T9');
    expect(runtimeEnables(send, 'S9')).toHaveLength(1);
  });

  it('sends Runtime.enable when an owned page is attached later', () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    const send = vi.fn();
    log.connect(send);
    log.own('T1');
    expect(runtimeEnables(send, 'S1')).toEqual([]);

    attach(log, 'S1', 'T1');
    expect(runtimeEnables(send, 'S1')).toHaveLength(1);
  });

  it('owns a page opened by an owned page', () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    const send = vi.fn();
    log.connect(send);
    log.own('T1');
    attach(log, 'S2', 'T2', { openerId: 'T1' });

    expect(runtimeEnables(send, 'S2')).toHaveLength(1);
  });

  it('gives no line for a foreign page, even inside an action', async () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    log.connect(vi.fn());
    attach(log, 'S1', 'T1');
    attach(log, 'S9', 'T9');
    const token = log.begin('T1');
    consoleError(log, 'S9', 'foreign');
    frame(log, 'S9', { id: 'F9', url: 'https://other.test/' });

    expect(await log.end(token)).toEqual([]);
  });
});

describe('createEffectsLog: browser-level downloads', () => {
  it('connects Browser.setDownloadBehavior with download events on the browser connection', () => {
    const log = createEffectsLog({ listTargets: noTargets, now });
    const send = vi.fn();
    log.connect(send);
    expect(send).toHaveBeenCalledWith('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: true });
  });
});

describe('startDialogGuard: event hook', () => {
  // A WebSocket that the test drives: the guard's listeners receive what the test dispatches.
  class FakeSocket extends EventTarget {
    static CLOSED = 3;
    static instance = null;
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      FakeSocket.instance = this;
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = FakeSocket.CLOSED;
      this.dispatchEvent(new Event('close'));
    }
    deliver(message) {
      const event = new Event('message');
      event.data = JSON.stringify(message);
      this.dispatchEvent(event);
    }
  }

  it('passes events without an id to onEvent, still answers dialogs when onEvent throws, and resolves with send', async () => {
    const onEvent = vi.fn(() => {
      throw new Error('log failure');
    });
    const starting = startDialogGuard({
      wsUrl: 'ws://test/devtools/browser/x',
      WebSocketImpl: FakeSocket,
      policy: 'auto_dismiss',
      schedule: () => () => {},
      onEvent,
    });
    const socket = FakeSocket.instance;
    socket.dispatchEvent(new Event('open'));
    socket.deliver({ id: 1, result: {} });
    const guard = await starting;

    socket.deliver({ method: 'Page.javascriptDialogOpening', sessionId: 'S1', params: { type: 'confirm', message: 'x' } });
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ method: 'Page.javascriptDialogOpening', sessionId: 'S1' }));
    expect(socket.sent).toContainEqual(
      expect.objectContaining({ method: 'Page.handleJavaScriptDialog', params: { accept: false }, sessionId: 'S1' }),
    );

    guard.send('Runtime.enable', {}, 'S1');
    expect(socket.sent.at(-1)).toMatchObject({ method: 'Runtime.enable', sessionId: 'S1' });
    await guard.close();
  });
});
