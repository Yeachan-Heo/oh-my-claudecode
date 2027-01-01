/**
 * The page list of a fallback new_page in scripts/lib/browser-relay.mjs.
 *
 * The session window cannot open a page (window.open fails), so the relay sends the new_page to the server unchanged. The fake
 * server opens its page and answers with a list line `N: title (url)` plus a trailer such as ` [selected]`; the relay takes the page
 * into the session's tabs by the URL in the brackets that precede the trailer. The fake browser lists the pages the server opened (server-pages.log), like Chrome does.
 * HOME points into the temporary directory, so the real home directory is not read or written.
 */
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { relayStdio } from '../../scripts/lib/browser-relay.mjs';

// The relay reads the DevTools WebSocket with the global WebSocket, which Node.js 22 and later have.
const NODE_22_OR_NEWER = Number.parseInt(process.versions.node, 10) >= 22;

// The fake server answers new_page: it opens the page in server-pages.log and names it in its list, as `N: title (url)` followed by
// FAKE_PAGE_TRAILER (as chrome-devtools-mcp marks the newest page). The title comes from FAKE_PAGE_TITLE. The old page is not marked.
// Other lines are ignored.
const SERVER_SCRIPT = String.raw`
const fs = require('fs');
const path = require('path');
const pagesFile = path.join(process.env.FAKE_ROOT, 'server-pages.log');
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    const message = JSON.parse(line);
    if (message.method !== 'tools/call' || message.params.name !== 'new_page') continue;
    const url = message.params.arguments.url;
    fs.appendFileSync(pagesFile, 'S1 ' + url + '\n');
    const lines = ['new_page ok', '## Pages', '1: https://other.test', '2: ' + process.env.FAKE_PAGE_TITLE + ' (' + url + ')' + process.env.FAKE_PAGE_TRAILER];
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: lines.join('\n') }] } }) + '\n');
  }
});
process.stdin.on('end', () => process.exit(0));
`;

// A DevTools WebSocket of a browser whose window cannot open a page (Runtime.evaluate fails) and whose pages are the window W1
// and the pages the fake server opened.
async function fakeBrowser(root: string): Promise<{ wsUrl: string; close: () => void }> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolveListen) => wss.once('listening', () => resolveListen()));
  const port = (wss.address() as AddressInfo).port;
  wss.on('connection', (socket) => {
    socket.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.method === 'Runtime.evaluate') {
        socket.send(JSON.stringify({ id: message.id, result: { exceptionDetails: { text: 'Uncaught' } } }));
      } else if (message.method === 'Target.getTargets') {
        const file = join(root, 'server-pages.log');
        const served = existsSync(file)
          ? readFileSync(file, 'utf8').split('\n').filter((line) => line !== '').map((line) => {
            const [targetId, url] = line.split(' ');
            return { targetId, type: 'page', url };
          })
          : [];
        socket.send(JSON.stringify({ id: message.id, result: { targetInfos: [{ targetId: 'W1', type: 'page', url: 'about:blank' }, ...served] } }));
      }
    });
  });
  return { wsUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`, close: () => wss.close() };
}

// Resolves when the check holds, or when the timeout has passed; the caller then looks at the state itself.
async function waitUntil(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await new Promise((resolveWait) => setTimeout(resolveWait, 25));
}

describe.runIf(NODE_22_OR_NEWER)('the page list of a fallback new_page', () => {
  it.each([' [selected]', ' [selected] isolatedContext=ctx'])('records the page of a fallback whose list line ends with %j', async (trailer) => {
    const root = mkdtempSync(join(tmpdir(), 'omc-relay-page-list-'));
    const browser = await fakeBrowser(root);
    const sessionWindow = { wsUrl: browser.wsUrl, targetId: 'W1', tabs: [] as string[] };
    writeFileSync(join(root, 'server.cjs'), SERVER_SCRIPT);
    const server = spawn(process.execPath, [join(root, 'server.cjs')], {
      cwd: root,
      env: { ...process.env, HOME: root, FAKE_ROOT: root, FAKE_PAGE_TITLE: 'Raport (wersja 2)', FAKE_PAGE_TRAILER: trailer },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const input = new PassThrough();
    const output = new PassThrough();
    output.setEncoding('utf8');
    let answered = '';
    output.on('data', (chunk: string) => {
      answered += chunk;
    });
    relayStdio({ server, input, output, sessionWindow });
    try {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'new_page', arguments: { url: 'https://example.com/a' } } })}\n`);
      await waitUntil(() => answered.includes('"id":7'), 5_000);
      await waitUntil(() => sessionWindow.tabs.length > 0, 5_000);
      expect(sessionWindow.tabs).toEqual(['S1']);
    } finally {
      server.kill();
      browser.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
