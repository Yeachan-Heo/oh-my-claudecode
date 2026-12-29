/* global setTimeout, clearTimeout */
/**
 * Stdio relay of one native Chrome session. The launcher starts the MCP server with pipes and passes every message between the
 * client and the server, in order, as newline-delimited JSON. Two results change, and nothing else does:
 *   - new_page without isolatedContext opens its page in the session's window (openTabInWindow), then navigate_page moves that
 *     page to the URL. When a step fails, the new_page goes to the server unchanged.
 *   - list_pages names the pages this session opened.
 * Answers to the relay's own requests do not reach the client.
 */
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { openTabInWindow } from './browser-window.mjs';

const OWN_ID_PREFIX = 'omc-relay:';
// How long a new page is looked for in list_pages, polled every PAGE_POLL_MS.
const PAGE_WAIT_MS = 5_000;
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
 * pipes for stdin and stdout). `sessionWindow` is `{ wsUrl, targetId }` of the window the session opened, or null when there is
 * none: then every message is passed on unchanged.
 */
export function relayStdio({ server, input, output, sessionWindow = null }) {
  // Answers to the relay's own requests, and the client's requests whose answer changes, each keyed by the JSON of its id.
  const ownPending = new Map();
  const clientPending = new Map();
  const openedPages = [];
  let ownSeq = 0;
  // Client messages are handled one at a time, so the server gets them in the order the client sent them.
  let queue = Promise.resolve();

  // A write to a server that has exited fails; the exit ends the session, so the failure is not reported here.
  server.stdin.on('error', () => {});

  const toServer = (text) => {
    server.stdin.write(`${text}\n`);
  };
  const toClient = (text) => {
    output.write(`${text}\n`);
  };

  const ownRequest = (params, timeoutMs) => new Promise((resolveRequest, rejectRequest) => {
    ownSeq += 1;
    const id = `${OWN_ID_PREFIX}${ownSeq}`;
    const timer = setTimeout(() => {
      ownPending.delete(keyOf(id));
      rejectRequest(new Error('the server did not answer'));
    }, timeoutMs);
    ownPending.set(keyOf(id), (message) => {
      clearTimeout(timer);
      if (message.error) rejectRequest(new Error(message.error.message ?? 'server error'));
      else resolveRequest(message.result ?? {});
    });
    toServer(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }));
  });

  // Polls list_pages until the page with `tag` shows up. Null when it does not show up within PAGE_WAIT_MS.
  const findPage = async (tag) => {
    const deadline = Date.now() + PAGE_WAIT_MS;
    while (Date.now() < deadline) {
      const result = await ownRequest({ name: 'list_pages', arguments: {} }, deadline - Date.now());
      const pageId = pageWithTag(result, tag);
      if (pageId !== null) return pageId;
      await sleep(PAGE_POLL_MS);
    }
    return null;
  };

  // Opens the new_page in the session's window and moves that page to the URL. Any failure passes the new_page on unchanged.
  const openPage = async (message, line) => {
    const args = message.params.arguments ?? {};
    let pageId;
    try {
      const tag = randomBytes(8).toString('hex');
      await openTabInWindow(sessionWindow.wsUrl, sessionWindow.targetId, tag);
      pageId = await findPage(tag);
    } catch {
      pageId = null;
    }
    if (pageId === null) {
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

  splitLines(server.stdout, fromServer);
  splitLines(
    input,
    (line) => {
      queue = queue.then(() => fromClient(line));
    },
    () => {
      queue = queue.then(() => server.stdin.end());
    },
  );
}
