/* global process, setImmediate, setTimeout */
// The effects of an action in the relay of a native Chrome session (scripts/lib/browser-relay.mjs, `effects`). The MCP server is a
// fake child process, and the browser is a fake DevTools WebSocket: new_page opens a page in the session window through it. The
// effects log is either a recording fake, or the real log with its send recorded. HOME and USERPROFILE point into a temporary
// directory, so the real home directory is not read or written. Waits are on answers, not on the clock.
import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { WebSocketServer } from 'ws';
import { createEffectsLog } from '../../scripts/lib/browser-effects.mjs';
import { relayStdio } from '../../scripts/lib/browser-relay.mjs';

// The relay reads the DevTools WebSocket with the global WebSocket, which Node.js 22 and later have.
const NODE_22_OR_NEWER = Number.parseInt(process.versions.node, 10) >= 22;

// The server: list_pages lists pages.json as `N: Page (url)`. A call with `hold` is logged and never answered, a call with `fail` gets an
// error answer, and a call with `text` answers that text. A click answers with a line written by hand, so that a test can see whether the
// relay changed it. After a click it exits FAKE_EXIT_AFTER_MS later, when that variable is set. Every tools/call is logged first.
const SERVER_SCRIPT = String.raw`
const fs = require('fs');
const path = require('path');
const root = process.env.FAKE_ROOT;
const exitAfter = Number(process.env.FAKE_EXIT_AFTER_MS || -1);
const write = (text) => process.stdout.write(text + '\n');
const pages = () => JSON.parse(fs.readFileSync(path.join(root, 'pages.json'), 'utf8'));
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    const message = JSON.parse(line);
    if (message.method !== 'tools/call') continue;
    const name = message.params.name;
    const args = message.params.arguments || {};
    fs.appendFileSync(path.join(root, 'calls.log'), JSON.stringify({ id: message.id, name, arguments: args }) + '\n');
    if (args.hold) continue;
    if (args.fail) {
      write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: name + ' failed' } }));
      continue;
    }
    if (typeof args.text === 'string') {
      write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: args.text }] } }));
      continue;
    }
    if (name === 'list_pages') {
      const text = ['## Pages', ...pages().map((page, at) => (at + 1) + ': Page (' + page.url + ')')].join('\n');
      write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text }] } }));
      continue;
    }
    if (name === 'click') {
      write('{"jsonrpc":"2.0",  "id":' + JSON.stringify(message.id) + ',"result":{"content":[{"type":"text","text":"click  ok"}]}}');
      if (exitAfter >= 0) setTimeout(() => process.exit(0), exitAfter);
      continue;
    }
    write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: name + '  ok' }] } }));
  }
});
process.stdin.on('end', () => process.exit(0));
`;

// The raw line of the server's answer to a click, as the server writes it.
const RAW_CLICK_ANSWER = (id) => `{"jsonrpc":"2.0",  "id":${id},"result":{"content":[{"type":"text","text":"click  ok"}]}}`;

const USER = { targetId: 'U1', url: 'https://user.test/' };

function setPages(root, pages) {
  writeFileSync(join(root, 'pages.json'), JSON.stringify(pages));
}

function readPages(root) {
  return JSON.parse(readFileSync(join(root, 'pages.json'), 'utf8'));
}

function readCalls(root) {
  const file = join(root, 'calls.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
}

// A DevTools WebSocket of the browser: the window W1 and the pages of pages.json. Runtime.evaluate on the window is window.open with
// the tag of a new_page: the page it makes joins pages.json, with the window as its opener, as Chrome would.
async function fakeBrowser(root) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolveListen) => wss.once('listening', () => resolveListen()));
  const port = wss.address().port;
  let opened = 0;
  wss.on('connection', (socket) => {
    socket.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.method === 'Target.getTargets') {
        const targetInfos = [{ targetId: 'W1', type: 'page', url: 'about:blank' }, ...readPages(root).map((page) => ({ type: 'page', ...page }))];
        socket.send(JSON.stringify({ id: message.id, result: { targetInfos } }));
      } else if (message.method === 'Runtime.evaluate') {
        const tag = /#omc-(\w+)/.exec(message.params.expression)[1];
        opened += 1;
        const pages = readPages(root);
        pages.push({ targetId: `N${opened}`, type: 'page', url: `about:blank#omc-${tag}`, openerId: 'W1' });
        setPages(root, pages);
        socket.send(JSON.stringify({ id: message.id, result: { result: { type: 'undefined' } } }));
      }
    });
  });
  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`,
    close: () => {
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}

// Resolves when the check holds; throws when the timeout has passed first.
async function waitFor(check, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  if (!check()) throw new Error('timed out');
}

// An effects log that records what the relay asks of it. Its end() gives `lines`, or fails when `fail` is set.
function recordingEffects(lines = [], { fail = false } = {}) {
  const calls = { own: [], begun: [], ended: [] };
  let seq = 0;
  return {
    calls,
    own: (targetId) => calls.own.push(targetId),
    begin: (targetId) => {
      seq += 1;
      const token = { id: seq, targetId };
      calls.begun.push(token);
      return token;
    },
    end: async (token) => {
      calls.ended.push(token);
      if (fail) throw new Error('log failed');
      return lines;
    },
  };
}

// A session: the relay between a client (the test's input and output) and the fake server, with the fake browser.
async function startSession({ pages, guardPages = false, effects = null, exitAfterMs = null }) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-relay-effects-')));
  writeFileSync(join(root, 'server.cjs'), SERVER_SCRIPT);
  setPages(root, pages);
  const browser = await fakeBrowser(root);
  const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] };
  const server = spawn(process.execPath, [join(root, 'server.cjs')], {
    cwd: root,
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      OMC_HOME: root,
      FAKE_ROOT: root,
      FAKE_EXIT_AFTER_MS: exitAfterMs === null ? '' : String(exitAfterMs),
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const input = new PassThrough();
  const output = new PassThrough();
  output.setEncoding('utf8');
  let received = '';
  output.on('data', (chunk) => {
    received += chunk;
  });
  const relay = relayStdio({ server, input, output, sessionWindow, guardPages, effects });
  const rawLines = () => received.split('\n').filter((line) => line !== '');
  const lines = () => rawLines().map((line) => JSON.parse(line));
  let syncs = 0;
  return {
    call: (id, name, args) => {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
    },
    cancel: (id) => {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'user' } })}\n`);
    },
    answer: async (id) => {
      await waitFor(() => lines().some((line) => line.id === id));
      return lines().find((line) => line.id === id);
    },
    // A read that every earlier message has passed, once it is answered.
    sync: async () => {
      syncs += 1;
      const id = `sync-${syncs}`;
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'take_snapshot', arguments: {} } })}\n`);
      await waitFor(() => lines().some((line) => line.id === id));
    },
    serverCalled: (name) => readCalls(root).some((call) => call.name === name),
    rawLines,
    lines,
    drained: relay.drained,
    close: async () => {
      server.kill();
      browser.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

// The sessions of the Runtime.enable messages that the effects log sent on its connection.
const runtimeEnableSessions = (send) =>
  send.mock.calls.filter(([method]) => method === 'Runtime.enable').map(([, , sessionId]) => sessionId);

const attach = (log, sessionId, targetId, extra = {}) =>
  log.onEvent({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: { targetId, type: 'page', ...extra } } });

describe.runIf(NODE_22_OR_NEWER)('the effects of an action in a native Chrome session', () => {
  it('owns the session window and the page it opened, and never the page of the user', async () => {
    const send = vi.fn();
    const log = createEffectsLog({ listTargets: () => [] });
    log.connect(send);
    const session = await startSession({ pages: [USER], effects: log });
    try {
      session.call(1, 'new_page', { url: 'https://a.test/' });
      await session.answer(1);
      attach(log, 'S-W1', 'W1');
      attach(log, 'S-N1', 'N1', { openerId: 'W1' });
      attach(log, 'S-U1', 'U1');

      expect(runtimeEnableSessions(send)).toEqual(['S-W1', 'S-N1']);
    } finally {
      await session.close();
    }
  });

  it('holds the answer of an action for its effects, and has it out before the drained promise when the server ends 20 ms after the answer', async () => {
    const effects = recordingEffects(['Console error: boom']);
    const session = await startSession({ pages: [USER], effects, exitAfterMs: 20 });
    try {
      session.call(1, 'new_page', { url: 'https://a.test/' });
      await session.answer(1);
      session.call(2, 'click', { pageId: 2 });

      await session.drained;
      await new Promise((resolveTick) => setImmediate(resolveTick));
      const answer = session.lines().find((line) => line.id === 2);
      expect(answer.result.content[0].text).toBe('click  ok\nEffects:\n- Console error: boom');
      expect(effects.calls.begun.map((token) => token.targetId)).toEqual(['N1']);
      expect(effects.calls.ended).toEqual(effects.calls.begun);
    } finally {
      await session.close();
    }
  });

  it('passes the answer on as it came when the effects log fails', async () => {
    const session = await startSession({ pages: [USER], effects: recordingEffects([], { fail: true }) });
    try {
      session.call(1, 'new_page', { url: 'https://a.test/' });
      await session.answer(1);
      session.call(2, 'click', { pageId: 2 });

      await session.answer(2);
      expect(session.rawLines()).toContain(RAW_CLICK_ANSWER(2));
    } finally {
      await session.close();
    }
  });

  it('lists an effect that the answer shows only inside its snapshot, and one that only starts like a word of the answer', async () => {
    const effects = recordingEffects(['Now at https://a.test/', 'Download started: raport.pdf', 'Console error: Success']);
    const answer = [
      'Successfully clicked on the element.',
      '## Latest page snapshot',
      'uid=1_0 RootWebArea "A" url="https://a.test/"',
      '  uid=1_1 link "raport.pdf" url="https://a.test/raport.pdf"',
    ].join('\n');
    const session = await startSession({ pages: [USER], effects });
    try {
      session.call(1, 'new_page', { url: 'https://a.test/' });
      await session.answer(1);
      session.call(2, 'click', { pageId: 2, text: answer });

      const shown = await session.answer(2);
      expect(shown.result.content[0].text).toBe(`${answer}\nEffects:\n- Now at https://a.test/\n- Download started: raport.pdf\n- Console error: Success`);
    } finally {
      await session.close();
    }
  });

  it('leaves out an effect whose address the answer has as a whole word outside its snapshot', async () => {
    const effects = recordingEffects(['Now at https://a.test/']);
    const session = await startSession({ pages: [USER], effects });
    try {
      session.call(1, 'new_page', { url: 'https://a.test/' });
      await session.answer(1);
      session.call(2, 'click', { pageId: 2, text: 'Page is now at https://a.test/ .' });

      const answer = await session.answer(2);
      expect(answer.result.content[0].text).toBe('Page is now at https://a.test/ .');
    } finally {
      await session.close();
    }
  });

  it('keeps an effect whose address the answer only has as the start of a longer word', async () => {
    const effects = recordingEffects(['Now at https://a.test/']);
    const session = await startSession({ pages: [USER], effects });
    try {
      session.call(1, 'new_page', { url: 'https://a.test/' });
      await session.answer(1);
      session.call(2, 'click', { pageId: 2, text: 'Page is https://a.test/done' });

      const answer = await session.answer(2);
      expect(answer.result.content[0].text).toBe('Page is https://a.test/done\nEffects:\n- Now at https://a.test/');
    } finally {
      await session.close();
    }
  });

  it('leaves out an effect whose address the answer has as a whole word followed by a full stop', async () => {
    const effects = recordingEffects(['Now at https://a.test/']);
    const session = await startSession({ pages: [USER], effects });
    try {
      session.call(1, 'new_page', { url: 'https://a.test/' });
      await session.answer(1);
      session.call(2, 'click', { pageId: 2, text: 'Successfully navigated to https://a.test/.' });

      const answer = await session.answer(2);
      expect(answer.result.content[0].text).toBe('Successfully navigated to https://a.test/.');
    } finally {
      await session.close();
    }
  });

  it('adds the effects of an action that failed, to the message of its error', async () => {
    const effects = recordingEffects(['Console error: boom']);
    const session = await startSession({ pages: [USER], effects });
    try {
      session.call(1, 'new_page', { url: 'https://a.test/' });
      await session.answer(1);
      session.call(2, 'click', { pageId: 2, fail: true });

      const answer = await session.answer(2);
      expect(answer.error).toEqual({ code: -32000, message: 'click failed\nEffects:\n- Console error: boom' });
    } finally {
      await session.close();
    }
  });

  it('does not repeat an effect that the answer already has, and with none left passes the answer on as it came', async () => {
    const effects = recordingEffects(['Console error: click  ok']);
    const session = await startSession({ pages: [USER], effects });
    try {
      session.call(1, 'new_page', { url: 'https://a.test/' });
      await session.answer(1);
      session.call(2, 'click', { pageId: 2 });

      await session.answer(2);
      expect(session.rawLines()).toContain(RAW_CLICK_ANSWER(2));
    } finally {
      await session.close();
    }
  });

  it('drops the record of a cancelled action, and sends no answer for it', async () => {
    const effects = recordingEffects(['Console error: boom']);
    const session = await startSession({ pages: [USER], effects });
    try {
      session.call(1, 'new_page', { url: 'https://a.test/' });
      await session.answer(1);
      session.call(2, 'click', { pageId: 2, hold: true });
      await waitFor(() => session.serverCalled('click'));

      session.cancel(2);
      await waitFor(() => effects.calls.ended.length === 1);
      expect(effects.calls.ended).toEqual(effects.calls.begun);
      await session.sync();
      expect(session.lines().some((line) => line.id === 2)).toBe(false);
    } finally {
      await session.close();
    }
  });

  it('without effects, passes the answer to an action on the user page on unchanged, byte for byte', async () => {
    const session = await startSession({ pages: [USER] });
    try {
      session.call(2, 'click', { pageId: 1 });

      await session.answer(2);
      expect(session.rawLines()).toContain(RAW_CLICK_ANSWER(2));
    } finally {
      await session.close();
    }
  });

  it('with the page guard, refuses an action on the user page and gives it no effects, and gives the own page its effects', async () => {
    const effects = recordingEffects(['Console error: boom']);
    const session = await startSession({ pages: [USER], guardPages: true, effects });
    try {
      session.call(1, 'new_page', { url: 'https://a.test/' });
      await session.answer(1);
      session.call(2, 'click', { pageId: 1 });
      const refused = await session.answer(2);
      expect(refused.result.isError).toBe(true);
      expect(effects.calls.begun).toEqual([]);

      session.call(3, 'click', { pageId: 2 });
      const answer = await session.answer(3);
      expect(answer.result.content[0].text).toBe('click  ok\nEffects:\n- Console error: boom');
      expect(effects.calls.begun.map((token) => token.targetId)).toEqual(['N1']);
      expect(effects.calls.own).toContain('N1');
      expect(effects.calls.own).not.toContain('U1');
    } finally {
      await session.close();
    }
  });

  it('gives the effects of the first action on a popup of the session window that no new_page recorded', async () => {
    const effects = recordingEffects(['Console error: boom']);
    const session = await startSession({
      pages: [USER, { targetId: 'P1', url: 'https://popup.test/', openerId: 'W1' }],
      guardPages: true,
      effects,
    });
    try {
      session.call(1, 'click', { pageId: 2 });

      const answer = await session.answer(1);
      expect(answer.result.content[0].text).toBe('click  ok\nEffects:\n- Console error: boom');
      expect(effects.calls.begun.map((token) => token.targetId)).toEqual(['P1']);
      expect(effects.calls.own).toContain('P1');
    } finally {
      await session.close();
    }
  });

  it('without the page guard, gives no effects to an action on a page the session did not open', async () => {
    const effects = recordingEffects(['Console error: boom']);
    const session = await startSession({ pages: [USER], effects });
    try {
      session.call(1, 'click', { pageId: 1 });

      await session.answer(1);
      expect(session.rawLines()).toContain(RAW_CLICK_ANSWER(1));
      expect(effects.calls.begun).toEqual([]);
    } finally {
      await session.close();
    }
  });
});
