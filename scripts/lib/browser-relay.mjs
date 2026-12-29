/* global setTimeout */
/**
 * Stdio relay of one native Chrome session. The launcher starts the MCP server with pipes and passes every message between the
 * client and the server, in order, as newline-delimited JSON. Two results change, and nothing else does:
 *   - new_page without isolatedContext opens its page in the session's window (openTabInWindow). The page is found in
 *     Target.getTargets by its tag and recorded in `sessionWindow.tabs`, then navigate_page moves it to the URL. When a step
 *     fails, the marked page is closed and the new_page goes to the server unchanged.
 *   - list_pages names the pages this session opened.
 * Answers to the relay's own requests never reach the client.
 */
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { closeTarget, listTargets, openTabInWindow, targetWithTag } from './browser-window.mjs';

const OWN_ID_PREFIX = 'omc-relay:';
// How long the page of window.open is looked for in Target.getTargets. Polled every PAGE_POLL_MS, which also paces list_pages.
const TARGET_WAIT_MS = 5_000;
const PAGE_POLL_MS = 250;

const keyOf = (id) => JSON.stringify(id);

function parse(line) {
  try {
    const message = JSON.parse(line);
    return message !== null && typeof message === 'object' && !Array.isArray(message) ? message : null;
  } catch {
    return null;
  }
}

// Calls onLine for each non-empty line of a stream, and onEnd when the stream ends. A message split over chunks is joined first.
function splitLines(stream, onLine, onEnd = () => {}) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line.trim() !== '') onLine(line);
    }
  });
  stream.on('end', () => {
    if (buffer.trim() !== '') onLine(buffer);
    buffer = '';
    onEnd();
  });
}

// The text of a tool result, with `text` added at its end.
function appendText(result, text) {
  const content = Array.isArray(result.content) ? [...result.content] : [];
  const last = content.at(-1);
  if (last?.type === 'text') content[content.length - 1] = { ...last, text: `${last.text}\n${text}` };
  else content.push({ type: 'text', text });
  return { ...result, content };
}

// The page number of the line of list_pages that carries the fragment `tag`, or null.
function pageWithTag(result, tag) {
  const text = (result.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+):/.exec(line);
    if (match && line.includes(`#omc-${tag}`)) return Number(match[1]);
  }
  return null;
}

/**
 * Relays the messages of one session between its client (`input`, `output`) and its server (`server`: a child process with
 * pipes for stdin and stdout). `sessionWindow` is `{ wsUrl, targetId, tabs }`: the window the session opened, and the array of
 * the pages it opened in it, which this relay fills and the launcher closes. With `sessionWindow` null every message is passed
 * on unchanged.
 *
 * Returns `{ drained }`, a promise that resolves once the server has exited and the new_page work already queued has ended.
 */
export function relayStdio({ server, input, output, sessionWindow = null }) {
  // Answers to the relay's own requests, keyed by the JSON of their id. Each one takes the answer, or an error when the server exits.
  const ownPending = new Map();
  // The client's requests whose answer changes, keyed the same way.
  const clientPending = new Map();
  const openedPages = [];
  let ownSeq = 0;
  let serverClosed = false;
  let clientGone = false;
  // Client messages are handled one at a time, so the server gets them in the order the client sent them.
  let queue = Promise.resolve();

  // A write to a server that has exited fails; the exit ends the session, so the failure is not reported here.
  server.stdin.on('error', () => {});

  // The client closed its end of stdout: the server gets no more messages, and it is ended, so the session cleans up as usual.
  output.on('error', (error) => {
    clientGone = true;
    console.error(`omc-browser: cannot write to the client (${error.message}); the server is ended`);
    server.stdin.end();
  });

  const toServer = (text) => {
    if (!serverClosed) server.stdin.write(`${text}\n`);
  };
  const toClient = (text) => {
    if (!clientGone) output.write(`${text}\n`);
  };

  // The server's answer to a tools/call of the relay: a result, or an error when the server exits before it answers.
  const ownRequest = (name, args) => new Promise((resolveRequest, rejectRequest) => {
    if (serverClosed) {
      rejectRequest(new Error('the server exited'));
      return;
    }
    ownSeq += 1;
    const id = `${OWN_ID_PREFIX}${ownSeq}`;
    ownPending.set(keyOf(id), (message) => {
      if (message.error) rejectRequest(new Error(message.error.message ?? 'server error'));
      else resolveRequest(message.result ?? {});
    });
    toServer(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }));
  });

  const removeTab = (targetId) => {
    const index = sessionWindow.tabs.indexOf(targetId);
    if (index !== -1) sessionWindow.tabs.splice(index, 1);
  };

  // The target of the page that window.open made, or null when no target with the tag shows within TARGET_WAIT_MS.
  const waitForTab = async (tag) => {
    const deadline = Date.now() + TARGET_WAIT_MS;
    for (;;) {
      const targetId = targetWithTag(await listTargets(sessionWindow.wsUrl), tag);
      if (targetId !== null) return targetId;
      if (Date.now() >= deadline) return null;
      await sleep(PAGE_POLL_MS);
    }
  };

  // The page number of the tagged page in list_pages. Waits as long as the server runs, and gives up (null) when the page closes
  // or the server fails. The check of the page comes first, so a page closed by someone else is not waited for.
  const findPage = async (tag, targetId) => {
    for (;;) {
      const targets = await listTargets(sessionWindow.wsUrl);
      if (!targets.some((target) => target.targetId === targetId)) return null;
      const pageId = pageWithTag(await ownRequest('list_pages', {}), tag);
      if (pageId !== null) return pageId;
      await sleep(PAGE_POLL_MS);
    }
  };

  // Opens the new_page in the session's window and moves that page to the URL. Any failure passes the new_page on unchanged,
  // and the page it opened is closed.
  const openPage = async (message, line) => {
    const args = message.params.arguments ?? {};
    const tag = randomBytes(8).toString('hex');
    let targetId = null;
    try {
      await openTabInWindow(sessionWindow.wsUrl, sessionWindow.targetId, tag);
      targetId = await waitForTab(tag);
    } catch {
      targetId = null;
    }
    if (targetId === null) {
      toServer(line);
      return;
    }
    sessionWindow.tabs.push(targetId);
    let pageId = null;
    try {
      pageId = await findPage(tag, targetId);
    } catch {
      pageId = null;
    }
    if (pageId === null) {
      removeTab(targetId);
      try {
        await closeTarget(sessionWindow.wsUrl, targetId);
      } catch (error) {
        console.error(`omc-browser: cannot close a page of this session: ${error.message}`);
      }
      toServer(line);
      return;
    }
    openedPages.push(pageId);
    clientPending.set(keyOf(message.id), { opened: pageId });
    toServer(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      method: 'tools/call',
      params: { name: 'navigate_page', arguments: { type: 'url', url: args.url, pageId, timeout: args.timeout } },
    }));
  };

  const fromClient = async (line) => {
    // Once the server has exited, nothing more is opened for it.
    if (serverClosed) return;
    const message = sessionWindow === null ? null : parse(line);
    if (message === null || message.method !== 'tools/call' || message.id === undefined) {
      toServer(line);
      return;
    }
    const name = message.params?.name;
    const args = message.params?.arguments ?? {};
    if (name === 'list_pages') {
      clientPending.set(keyOf(message.id), {});
      toServer(line);
    } else if (name === 'new_page' && !args.isolatedContext && typeof args.url === 'string') {
      await openPage(message, line);
    } else {
      toServer(line);
    }
  };

  const fromServer = (line) => {
    const message = parse(line);
    if (message === null || message.method !== undefined || (!('result' in message) && !('error' in message))) {
      toClient(line);
      return;
    }
    const id = keyOf(message.id);
    const own = ownPending.get(id);
    if (own !== undefined) {
      ownPending.delete(id);
      own(message);
      return;
    }
    // An answer to a relay request that is no longer waited for (its request gave up) never reaches the client.
    if (typeof message.id === 'string' && message.id.startsWith(OWN_ID_PREFIX)) return;
    const pending = clientPending.get(id);
    if (pending === undefined) {
      toClient(line);
      return;
    }
    clientPending.delete(id);
    if (message.result === undefined || message.result.isError) {
      toClient(line);
      return;
    }
    const text = 'opened' in pending
      ? `Opened page ${pending.opened} in this session's window.`
      : `Pages opened by this session: ${openedPages.join(', ') || 'none'}`;
    toClient(JSON.stringify({ ...message, result: appendText(message.result, text) }));
  };

  const handle = (line) => {
    queue = queue
      .then(() => fromClient(line))
      .catch((error) => console.error(`omc-browser: relay: ${error.message}`));
  };

  const drained = new Promise((resolveDrained) => {
    server.on('close', () => {
      serverClosed = true;
      for (const settle of ownPending.values()) settle({ error: { message: 'the server exited' } });
      ownPending.clear();
      queue.then(resolveDrained, resolveDrained);
    });
  });

  splitLines(server.stdout, fromServer);
  splitLines(input, handle, () => {
    queue = queue.then(() => server.stdin.end());
  });
  return { drained };
}
