/**
 * The page guard of the relay of a native Chrome session (scripts/lib/browser-relay.mjs, guardPages).
 *
 * The session window is W1. The server lists the pages of the browser in the order of its list_pages. A page opened by the session
 * has W1 as its opener; a page of the user, or of another session, has no opener of this session. Each test writes the page list
 * (pages.json) that the fake server and the fake browser both read, so a test can change the pages between two calls.
 * The fake server logs every tools/call it gets (calls.log) and answers each one with its name; list_pages lists the pages.
 * HOME points into the temporary directory, so the real home directory is not read or written.
 */
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { PAGELESS_TOOLS, READ_TOOLS, UNCHECKED_TOOLS, relayStdio } from '../../scripts/lib/browser-relay.mjs';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const FIXTURE = join(REPO, 'src', '__tests__', 'fixtures', 'chrome-devtools-mcp-1.17.0.json');

// The relay reads the DevTools WebSocket with the global WebSocket, which Node.js 22 and later have.
const NODE_22_OR_NEWER = Number.parseInt(process.versions.node, 10) >= 22;

interface Page {
  targetId: string;
  url: string;
  openerId?: string;
}

interface Call {
  id: number | string;
  name: string;
  arguments: Record<string, unknown>;
}

// The server: list_pages lists pages.json as `N: title (url)`, every other tool answers `<name> ok`. Each tools/call is logged first.
// FAKE_LIST_DELAY_MS delays the answer to list_pages.
const SERVER_SCRIPT = String.raw`
const fs = require('fs');
const path = require('path');
const root = process.env.FAKE_ROOT;
const delay = Number(process.env.FAKE_LIST_DELAY_MS || 0);
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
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
    const answer = () => {
      const text = name === 'list_pages'
        ? ['## Pages', ...pages().map((page, at) => (at + 1) + ': Page (' + page.url + ')')].join('\n')
        : name + ' ok';
      send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text }] } });
    };
    if (name === 'list_pages' && delay > 0) setTimeout(answer, delay);
    else answer();
  }
});
process.stdin.on('end', () => process.exit(0));
`;

// The saved answers of chrome-devtools-mcp 1.17.0: each phase is one request and its full response.
interface Fixture {
  phases: Array<{
    request: { method?: string };
    response: { result: { tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> } };
  }>;
}

const USER: Page = { targetId: 'U1', url: 'https://user.test/' };
const OWN_POPUP: Page = { targetId: 'P1', url: 'https://popup.test/', openerId: 'W1' };
// The pages of most tests: number 1 is the user's page, number 2 a popup of the session window.
const BASE: Page[] = [USER, OWN_POPUP];

function setPages(root: string, pages: Page[]): void {
  writeFileSync(join(root, 'pages.json'), JSON.stringify(pages));
}

function readPages(root: string): Page[] {
  return JSON.parse(readFileSync(join(root, 'pages.json'), 'utf8')) as Page[];
}

// A DevTools WebSocket of the browser: the window W1 and the pages of pages.json, as Target.getTargets lists them.
async function fakeBrowser(root: string): Promise<{ wsUrl: string; close: () => void }> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolveListen) => wss.once('listening', () => resolveListen()));
  const port = (wss.address() as AddressInfo).port;
  wss.on('connection', (socket) => {
    socket.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.method !== 'Target.getTargets') return;
      const targetInfos = [{ targetId: 'W1', type: 'page', url: 'about:blank' }, ...readPages(root).map((page) => ({ type: 'page', ...page }))];
      socket.send(JSON.stringify({ id: message.id, result: { targetInfos } }));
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
async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  if (!check()) throw new Error('timed out');
}

function readCalls(root: string): Call[] {
  const file = join(root, 'calls.log');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Call);
}

// The text of an answer of the relay.
const textOf = (answer: Record<string, any>): string => answer.result.content[0].text;

interface Session {
  call: (id: number, name: string, args: Record<string, unknown>) => void;
  cancel: (id: number) => void;
  answer: (id: number) => Promise<Record<string, any>>;
  // Sends a read of page 1, which the guard never holds, and waits for its answer: every message sent before it has reached the server.
  sync: () => Promise<void>;
  calls: (name: string) => Call[];
  serverCalls: () => Call[];
  clientLines: () => Array<Record<string, any>>;
  setPages: (pages: Page[]) => void;
  close: () => Promise<void>;
}

// guardPages is passed to relayStdio as given, and is on unless a test says otherwise. 'default' leaves the option out, so the relay's default applies.
async function startSession(pages: Page[], options: { targetId?: string | null; guardPages?: boolean | 'default'; listDelayMs?: number } = {}): Promise<Session> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-relay-tab-guard-')));
  writeFileSync(join(root, 'server.cjs'), SERVER_SCRIPT);
  setPages(root, pages);
  const browser = await fakeBrowser(root);
  const sessionWindow = { wsUrl: browser.wsUrl, targetId: options.targetId === undefined ? 'W1' : options.targetId, tabs: [] as string[] };
  const server = spawn(process.execPath, [join(root, 'server.cjs')], {
    cwd: root,
    env: { ...process.env, HOME: root, USERPROFILE: root, FAKE_ROOT: root, FAKE_LIST_DELAY_MS: String(options.listDelayMs ?? 0) },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const input = new PassThrough();
  const output = new PassThrough();
  output.setEncoding('utf8');
  let received = '';
  output.on('data', (chunk: string) => {
    received += chunk;
  });
  const guard = options.guardPages ?? true;
  relayStdio({ server, input, output, sessionWindow, ...(guard === 'default' ? {} : { guardPages: guard }) });
  const clientLines = (): Array<Record<string, any>> => received.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
  let syncs = 0;
  return {
    call: (id, name, args) => {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
    },
    cancel: (id) => {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'user' } })}\n`);
    },
    answer: async (id) => {
      await waitFor(() => clientLines().some((line) => line.id === id));
      return clientLines().find((line) => line.id === id) as Record<string, any>;
    },
    sync: async () => {
      syncs += 1;
      const id = `sync-${syncs}`;
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'take_snapshot', arguments: { pageId: 1 } } })}\n`);
      await waitFor(() => clientLines().some((line) => line.id === id));
    },
    calls: (name) => readCalls(root).filter((call) => call.name === name),
    serverCalls: () => readCalls(root),
    clientLines,
    setPages: (next) => setPages(root, next),
    close: async () => {
      server.kill();
      browser.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe.runIf(NODE_22_OR_NEWER)('the tab guard of a native Chrome session', () => {
  it('refuses a click on page 1, which this session did not open, and the server gets no click', async () => {
    const session = await startSession(BASE);
    try {
      session.call(1, 'click', { pageId: 1, uid: '1_1' });
      const answer = await session.answer(1);
      expect(answer.result.isError).toBe(true);
      expect(textOf(answer)).toContain('Page 1 was not opened by this session');
      await session.sync();
      expect(session.calls('click')).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it('refuses a click without a pageId, and the server gets no click', async () => {
    const session = await startSession(BASE);
    try {
      session.call(1, 'click', { uid: '1_1' });
      const answer = await session.answer(1);
      expect(answer.result.isError).toBe(true);
      expect(textOf(answer)).toContain('needs the pageId');
      await session.sync();
      expect(session.calls('click')).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it('refuses a select_page of page 1 and then a click without a pageId, and the server gets neither', async () => {
    const session = await startSession(BASE);
    try {
      session.call(1, 'select_page', { pageId: 1 });
      const selected = await session.answer(1);
      expect(selected.result.isError).toBe(true);
      expect(textOf(selected)).toContain('Page 1 was not opened by this session');
      session.call(2, 'click', { uid: '1_1' });
      const clicked = await session.answer(2);
      expect(clicked.result.isError).toBe(true);
      expect(textOf(clicked)).toContain('needs the pageId');
      await session.sync();
      expect(session.calls('select_page')).toEqual([]);
      expect(session.calls('click')).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it('passes a click on page 2, a popup of the session window, and the server gets it once', async () => {
    const session = await startSession(BASE);
    try {
      session.call(1, 'click', { pageId: 2, uid: '1_1' });
      const answer = await session.answer(1);
      expect(answer.result.isError).not.toBe(true);
      await session.sync();
      expect(session.calls('click')).toEqual([{ id: 1, name: 'click', arguments: { pageId: 2, uid: '1_1' } }]);
    } finally {
      await session.close();
    }
  });

  it('passes a take_snapshot of page 1 to the server', async () => {
    const session = await startSession(BASE);
    try {
      session.call(1, 'take_snapshot', { pageId: 1 });
      await session.answer(1);
      expect(session.calls('take_snapshot')).toEqual([{ id: 1, name: 'take_snapshot', arguments: { pageId: 1 } }]);
    } finally {
      await session.close();
    }
  });

  it('refuses a click on either of two pages with the address of a popup when one of them is not the session\'s', async () => {
    const session = await startSession([USER, OWN_POPUP, { targetId: 'P2', url: 'https://popup.test/' }]);
    try {
      session.call(1, 'click', { pageId: 2, uid: '1_1' });
      expect(textOf(await session.answer(1))).toContain('Page 2 was not opened by this session');
      session.call(2, 'click', { pageId: 3, uid: '1_1' });
      expect(textOf(await session.answer(2))).toContain('Page 3 was not opened by this session');
      await session.sync();
      expect(session.calls('click')).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it('refuses a click on page 2 after close_page of it, when page 2 is now a page of the user', async () => {
    const session = await startSession(BASE);
    try {
      session.call(1, 'close_page', { pageId: 2 });
      expect((await session.answer(1)).result.isError).not.toBe(true);
      session.setPages([{ targetId: 'X1', url: 'https://other.test/' }, USER]);
      session.call(2, 'click', { pageId: 2, uid: '1_1' });
      const answer = await session.answer(2);
      expect(answer.result.isError).toBe(true);
      expect(textOf(answer)).toContain('Page 2 was not opened by this session');
      await session.sync();
      expect(session.calls('click')).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it('refuses a click on page 2 when list_pages has shown the list without page 2 and page 2 is back as another page', async () => {
    const session = await startSession(BASE);
    try {
      session.call(1, 'click', { pageId: 2, uid: '1_1' });
      expect((await session.answer(1)).result.isError).not.toBe(true);
      session.setPages([USER]);
      session.call(2, 'list_pages', {});
      await session.answer(2);
      session.setPages([USER, { targetId: 'P2', url: 'https://popup.test/' }]);
      session.call(3, 'click', { pageId: 2, uid: '1_1' });
      const answer = await session.answer(3);
      expect(answer.result.isError).toBe(true);
      expect(textOf(answer)).toContain('Page 2 was not opened by this session');
      await session.sync();
      expect(session.calls('click').map((call) => call.id)).toEqual([1]);
    } finally {
      await session.close();
    }
  });

  it('refuses a click on page 1 when the session has no window, and still passes a take_snapshot of page 1', async () => {
    const session = await startSession(BASE, { targetId: null });
    try {
      session.call(1, 'click', { pageId: 1, uid: '1_1' });
      expect(textOf(await session.answer(1))).toContain('Page 1 was not opened by this session');
      session.call(2, 'take_snapshot', { pageId: 1 });
      await session.answer(2);
      expect(session.calls('click')).toEqual([]);
      expect(session.calls('take_snapshot')).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  it('passes a click on page 1 to the server when the guard is off', async () => {
    const session = await startSession(BASE, { guardPages: false });
    try {
      session.call(1, 'click', { pageId: 1, uid: '1_1' });
      const answer = await session.answer(1);
      expect(answer.result.isError).not.toBe(true);
      await session.sync();
      expect(session.calls('click')).toEqual([{ id: 1, name: 'click', arguments: { pageId: 1, uid: '1_1' } }]);
    } finally {
      await session.close();
    }
  });

  it('passes a click on page 1 to the server when relayStdio is given no guardPages option', async () => {
    const session = await startSession(BASE, { guardPages: 'default' });
    try {
      session.call(1, 'click', { pageId: 1, uid: '1_1' });
      const answer = await session.answer(1);
      expect(answer.result.isError).not.toBe(true);
      await session.sync();
      expect(session.calls('click')).toEqual([{ id: 1, name: 'click', arguments: { pageId: 1, uid: '1_1' } }]);
    } finally {
      await session.close();
    }
  });

  it('refuses a click on a page number that the server gave to a foreign page after the session\'s own page closed without close_page', async () => {
    const session = await startSession(BASE);
    try {
      session.call(1, 'click', { pageId: 2, uid: '1_1' });
      expect((await session.answer(1)).result.isError).not.toBe(true);
      // The session's popup is gone, and the server numbers a page of another session as 2, with the same address.
      session.setPages([USER, { targetId: 'F1', url: 'https://popup.test/' }]);
      session.call(2, 'click', { pageId: 2, uid: '1_1' });
      const answer = await session.answer(2);
      expect(answer.result.isError).toBe(true);
      expect(textOf(answer)).toContain('Page 2 was not opened by this session');
      await session.sync();
      expect(session.calls('click').map((call) => call.id)).toEqual([1]);
    } finally {
      await session.close();
    }
  });

  it('sends a click on page 2 and a press_key on page 2 to the server in that order', async () => {
    const session = await startSession(BASE);
    try {
      session.call(1, 'click', { pageId: 2, uid: '1_1' });
      session.call(2, 'press_key', { pageId: 2, key: 'Enter' });
      await session.answer(1);
      await session.answer(2);
      expect(session.serverCalls().filter((call) => call.name === 'click' || call.name === 'press_key').map((call) => call.name)).toEqual(['click', 'press_key']);
    } finally {
      await session.close();
    }
  });

  it('drops a click that is cancelled while its page is being checked: the server gets no click and the client no answer', async () => {
    const session = await startSession(BASE, { listDelayMs: 500 });
    try {
      session.call(1, 'click', { pageId: 2, uid: '1_1' });
      await waitFor(() => session.serverCalls().some((call) => call.name === 'list_pages'));
      session.cancel(1);
      await session.sync();
      expect(session.calls('click')).toEqual([]);
      expect(session.clientLines().some((line) => line.id === 1)).toBe(false);
    } finally {
      await session.close();
    }
  });

  it('refuses every tool of UNCHECKED_TOOLS with the message about the selected page, and the server gets none of them', async () => {
    expect(UNCHECKED_TOOLS).toBeInstanceOf(Set);
    const session = await startSession(BASE);
    try {
      let id = 0;
      for (const name of UNCHECKED_TOOLS) {
        id += 1;
        session.call(id, name, {});
        const answer = await session.answer(id);
        expect(answer.result.isError).toBe(true);
        expect(textOf(answer)).toContain('acts on the page selected in the server');
      }
      await session.sync();
      expect(session.serverCalls().filter((call) => UNCHECKED_TOOLS.has(call.name))).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it('has a guard decision for every tool in the saved tools/list: a read, a page-less tool, an unchecked tool, or a tool with a pageId', () => {
    expect(READ_TOOLS).toBeInstanceOf(Set);
    expect(PAGELESS_TOOLS).toBeInstanceOf(Set);
    expect(UNCHECKED_TOOLS).toBeInstanceOf(Set);
    const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Fixture;
    const list = fixture.phases.find((phase) => phase.request.method === 'tools/list');
    expect(list).toBeDefined();
    const tools = list?.response.result.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);
    // The names of the tools that no set covers and that take no pageId: the test fails and prints them.
    const uncovered = tools
      .filter((tool) => !READ_TOOLS.has(tool.name) && !PAGELESS_TOOLS.has(tool.name) && !UNCHECKED_TOOLS.has(tool.name))
      .filter((tool) => tool.inputSchema?.properties?.pageId === undefined)
      .map((tool) => tool.name);
    expect(uncovered).toEqual([]);
  });
});
