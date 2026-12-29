/* global setTimeout */
/**
 * Stdio relay of one native Chrome session. The launcher starts the MCP server with pipes and passes every message between the
 * client and the server, in order, as newline-delimited JSON. Two results change, and nothing else does:
 *   - new_page without isolatedContext opens its page in the session's window (openTabInWindow). The page is found in
 *     Target.getTargets by its tag and recorded in `sessionWindow.tabs`, then its number is read from list_pages and
 *     navigate_page moves it to the URL, keeping the request's _meta. When the number is not found, or the new_page is cancelled
 *     before its answer reaches the client, the marked page is closed and no answer is sent.
 *   - When the window cannot be used, the new_page goes to the server unchanged. The page the server opens is recorded in
 *     `sessionWindow.tabs` only when it is the one new page of that call (recordFallbackPage).
 *   - A window that was closed by someone else is opened again, and that is reported on stderr.
 *   - list_pages names the pages this session opened.
 * While a new_page is being opened, tools/call messages from the client wait behind it. A waiting call the client cancelled is
 * dropped, and so is a waiting new_page once the client's input has ended. Everything else passes at once.
 * Answers to the relay's own requests never reach the client.
 */
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { closeTarget, listTargets, openSessionWindow, openTabInWindow, targetWithTag } from './browser-window.mjs';

const OWN_ID_PREFIX = 'omc-relay:';
// A wait for the browser (the target of window.open, or the tag in list_pages) ends only after LIST_MISS_LIMIT answers and
// TARGET_WAIT_MS, both: see patienceOver.
const TARGET_WAIT_MS = 5_000;
const PAGE_POLL_MS = 250;
const LIST_MISS_LIMIT = 5;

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

// A pause that ends early when the signal aborts; the caller looks at the signal itself.
const pause = (ms, signal) => sleep(ms, undefined, { signal }).catch(() => {});

// A wait ends when `answers` answers have come and TARGET_WAIT_MS has passed since `startedAt`, both.
const patienceOver = (answers, startedAt) => answers >= LIST_MISS_LIMIT && Date.now() - startedAt >= TARGET_WAIT_MS;

// A tools/call that asks for a new page in this session's window.
function isOpenable(message) {
  const args = message.params?.arguments ?? {};
  return message.params?.name === 'new_page' && !args.isolatedContext && typeof args.url === 'string';
}

/**
 * Relays the messages of one session between its client (`input`, `output`) and its server (`server`: a child process with
 * pipes for stdin and stdout). `sessionWindow` is `{ wsUrl, targetId, tabs }`: the window the session opened, and the array of
 * the pages it opened in it, which this relay fills and the launcher closes. With `sessionWindow` null every message is passed
 * on unchanged.
 *
 * Returns `{ drained }`, a promise that resolves once the server has exited and no new_page is being opened.
 */
export function relayStdio({ server, input, output, sessionWindow = null }) {
  // Answers to the relay's own requests, keyed by the JSON of their id. Each one takes the answer, or an error when it ends.
  const ownPending = new Map();
  // The client's requests whose answer changes, keyed the same way.
  const clientPending = new Map();
  const openedPages = [];
  // tools/call messages that arrived while a new_page was being opened: { line, message } in arrival order.
  const waiting = [];
  // Ids of waiting new_page calls that the client cancelled. They are dropped when their turn comes.
  const cancelled = new Set();
  // The new_page being opened: { key, controller }, or null. Its controller aborts on a cancel or on the end of the client's input.
  let opening = null;
  const idleWaiters = [];
  let ownSeq = 0;
  let serverClosed = false;
  let inputEnded = false;
  let serverInputEnded = false;
  let clientGone = false;
  // Work that settles after the answers (recordFallbackPage); the drain waits for it.
  const background = new Set();

  // A write to a server that has exited fails; the exit ends the session, so the failure is not reported here.
  server.stdin.on('error', () => {});

  const toServer = (text) => {
    if (!serverClosed && !serverInputEnded) server.stdin.write(`${text}\n`);
  };
  const toClient = (text) => {
    if (!clientGone) output.write(`${text}\n`);
  };

  // The server's answer to a tools/call of the relay: a result, or an error when the search ends or the server exits first.
  const ownRequest = (name, args, signal) => new Promise((resolveRequest, rejectRequest) => {
    if (serverClosed || signal.aborted) {
      rejectRequest(new Error('the search ended'));
      return;
    }
    ownSeq += 1;
    const id = `${OWN_ID_PREFIX}${ownSeq}`;
    const key = keyOf(id);
    const onAbort = () => {
      ownPending.delete(key);
      rejectRequest(new Error('the search ended'));
    };
    ownPending.set(key, (message) => {
      signal.removeEventListener('abort', onAbort);
      if (message.error) rejectRequest(new Error(message.error.message ?? 'server error'));
      else resolveRequest(message.result ?? {});
    });
    signal.addEventListener('abort', onAbort, { once: true });
    toServer(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }));
  });

  // Closes one page of this session. It stays in `tabs` until it is closed, so the launcher closes it at the end if this fails.
  const closeTab = async (targetId) => {
    if (!sessionWindow.tabs.includes(targetId)) sessionWindow.tabs.push(targetId);
    try {
      await closeTarget(sessionWindow.wsUrl, targetId);
      sessionWindow.tabs.splice(sessionWindow.tabs.indexOf(targetId), 1);
    } catch (error) {
      console.error(`omc-browser: cannot close a page of this session: ${error.message}`);
    }
  };

  // Closes the page that window.open made with `tag`, when it is there. Used when the open was stopped before its page was recorded.
  const closeTagged = async (tag) => {
    try {
      const targetId = targetWithTag(await listTargets(sessionWindow.wsUrl), tag);
      if (targetId !== null) await closeTab(targetId);
    } catch (error) {
      console.error(`omc-browser: cannot look for a page of this session to close: ${error.message}`);
    }
  };

  // The ids of the page targets of the browser now, or null when they cannot be listed.
  const pageIds = async () => {
    try {
      return new Set((await listTargets(sessionWindow.wsUrl)).filter((target) => target.type === 'page').map((target) => target.targetId));
    } catch {
      return null;
    }
  };

  // The session window is opened again when its page is gone, as when the user closed it. The new window is reported on stderr.
  const ensureWindow = async () => {
    const targets = await listTargets(sessionWindow.wsUrl);
    if (targets.some((target) => target.targetId === sessionWindow.targetId)) return;
    console.error('omc-browser: the window of this session was closed; opening a new window for this session');
    sessionWindow.targetId = await openSessionWindow(sessionWindow.wsUrl);
  };

  // The target of the page that window.open made, or null when no target with the tag shows in time (see patienceOver).
  const waitForTab = async (tag, signal) => {
    const startedAt = Date.now();
    let answers = 0;
    while (!signal.aborted) {
      const targetId = targetWithTag(await listTargets(sessionWindow.wsUrl), tag);
      answers += 1;
      if (targetId !== null) return targetId;
      if (patienceOver(answers, startedAt)) break;
      await pause(PAGE_POLL_MS, signal);
    }
    return null;
  };

  // The page number of the tagged page in list_pages, or null. The search ends with null when the page closes, when list_pages
  // fails (an error answer or an isError result, which throws), when the tag is missing from LIST_MISS_LIMIT answers and
  // TARGET_WAIT_MS has passed (see patienceOver), or when the signal aborts. A long answer of the server is waited for.
  const findPage = async (tag, targetId, signal) => {
    const startedAt = Date.now();
    let misses = 0;
    while (!signal.aborted) {
      const targets = await listTargets(sessionWindow.wsUrl);
      if (!targets.some((target) => target.targetId === targetId)) return null;
      const result = await ownRequest('list_pages', {}, signal);
      if (result.isError) throw new Error('list_pages failed');
      const pageId = pageWithTag(result, tag);
      if (pageId !== null) return pageId;
      misses += 1;
      if (patienceOver(misses, startedAt)) return null;
      await pause(PAGE_POLL_MS, signal);
    }
    return null;
  };

  // The new_page goes to the server unchanged. Its answer is recorded by fromServer, which then calls recordFallbackPage.
  const passOn = async (line, message, signal) => {
    const before = await pageIds();
    if (signal.aborted) return;
    clientPending.set(keyOf(message.id), { fallback: before });
    toServer(line);
  };

  // Opens the new_page in the session's window and moves that page to the URL. A new_page that cannot use the window goes on
  // unchanged (passOn). A cancelled or ended one is not sent, and its page is closed.
  const openPage = async (line, message, signal) => {
    const args = message.params.arguments;
    const tag = randomBytes(8).toString('hex');
    let targetId = null;
    try {
      await ensureWindow();
      await openTabInWindow(sessionWindow.wsUrl, sessionWindow.targetId, tag);
      targetId = await waitForTab(tag, signal);
    } catch {
      targetId = null;
    }
    if (signal.aborted) {
      await closeTagged(tag);
      return;
    }
    if (targetId === null) {
      await passOn(line, message, signal);
      return;
    }
    sessionWindow.tabs.push(targetId);
    let pageId = null;
    try {
      pageId = await findPage(tag, targetId, signal);
    } catch {
      pageId = null;
    }
    if (signal.aborted) {
      await closeTab(targetId);
      return;
    }
    if (pageId === null) {
      await closeTab(targetId);
      if (signal.aborted) return;
      await passOn(line, message, signal);
      return;
    }
    openedPages.push(pageId);
    clientPending.set(keyOf(message.id), { opened: pageId, targetId });
    toServer(JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      method: 'tools/call',
      params: {
        name: 'navigate_page',
        arguments: { type: 'url', url: args.url, pageId, timeout: args.timeout },
        ...(message.params._meta === undefined ? {} : { _meta: message.params._meta }),
      },
    }));
  };

  // The page that a fallback new_page opened is this session's only when exactly one page appeared between the listing before the
  // request and the listing after its successful answer. With two or more new pages, or none, nothing is recorded and the page
  // stays open.
  const recordFallbackPage = (before) => {
    if (before === null) return;
    const job = (async () => {
      const after = await pageIds();
      if (after === null) return;
      const fresh = [...after].filter((targetId) => !before.has(targetId));
      if (fresh.length === 1) sessionWindow.tabs.push(fresh[0]);
    })();
    background.add(job);
    job.finally(() => background.delete(job));
  };

  const idle = () => opening === null && waiting.length === 0;

  // Resolves once no new_page is being opened and nothing waits behind one.
  const whenIdle = () => (idle() ? Promise.resolve() : new Promise((resolveIdle) => idleWaiters.push(resolveIdle)));

  // Sends the server its end of input once the client's input has ended and nothing is left to send.
  const finishServerInput = () => {
    if (serverInputEnded) return;
    serverInputEnded = true;
    server.stdin.end();
  };

  // Sends the messages that waited behind a new_page, in order, until one opens another new_page or the queue is empty.
  const drain = () => {
    while (opening === null && waiting.length > 0) {
      const { line, message } = waiting.shift();
      dispatch(line, message);
    }
    if (!idle()) return;
    for (const resolveIdle of idleWaiters.splice(0)) resolveIdle();
    if (inputEnded) finishServerInput();
  };

  // A tools/call that is not waiting: a new_page is opened in the background, anything else goes to the server now. A call the
  // client cancelled while it waited is dropped, and so is a new_page that waited after the client's input ended: nobody reads it.
  const dispatch = (line, message) => {
    if (cancelled.delete(keyOf(message.id))) return;
    if (serverClosed) return;
    if (!isOpenable(message)) {
      if (message.params?.name === 'list_pages') clientPending.set(keyOf(message.id), {});
      toServer(line);
      return;
    }
    if (inputEnded) return;
    const controller = new AbortController();
    opening = { key: keyOf(message.id), controller };
    openPage(line, message, controller.signal)
      .catch((error) => console.error(`omc-browser: relay: ${error.message}`))
      .finally(() => {
        opening = null;
        drain();
      });
  };

  // A cancel stops the search of its new_page at once, or drops that new_page when it still waits behind another one.
  const cancelRequest = (requestId) => {
    if (requestId === undefined) return;
    const key = keyOf(requestId);
    if (opening !== null && opening.key === key) opening.controller.abort();
    else if (waiting.some((item) => keyOf(item.message.id) === key)) cancelled.add(key);
    // The navigate_page of a new_page is in flight: its page is closed when the answer comes, and the answer is not sent.
    const pending = clientPending.get(key);
    if (pending !== undefined && 'opened' in pending) pending.cancelled = true;
  };

  const handle = (line) => {
    if (inputEnded) return;
    const message = sessionWindow === null ? null : parse(line);
    if (message?.method === 'notifications/cancelled') cancelRequest(message.params?.requestId);
    // Only requests (tools/call with an id) wait behind a new_page. Notifications, ping and answers pass at once.
    if (message?.method !== 'tools/call' || message.id === undefined) {
      toServer(line);
      return;
    }
    if (opening !== null) waiting.push({ line, message });
    else dispatch(line, message);
  };

  // The client's input has ended: a new_page being opened is stopped and not sent, and the server gets its end of input after
  // the messages that already waited.
  const endInput = () => {
    inputEnded = true;
    opening?.controller.abort();
    drain();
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
    // An answer to a relay request that is no longer waited for (its search ended) never reaches the client.
    if (typeof message.id === 'string' && message.id.startsWith(OWN_ID_PREFIX)) return;
    const pending = clientPending.get(id);
    if (pending === undefined) {
      toClient(line);
      return;
    }
    clientPending.delete(id);
    if (pending.cancelled === true) {
      const at = openedPages.indexOf(pending.opened);
      if (at !== -1) openedPages.splice(at, 1);
      closeTab(pending.targetId);
      return;
    }
    if ('fallback' in pending) {
      toClient(line);
      if (message.result !== undefined && !message.result.isError) recordFallbackPage(pending.fallback);
      return;
    }
    if (message.result === undefined || message.result.isError) {
      toClient(line);
      return;
    }
    const text = 'opened' in pending
      ? `Opened page ${pending.opened} in this session's window.`
      : `Pages opened by this session: ${openedPages.join(', ') || 'none'}`;
    toClient(JSON.stringify({ ...message, result: appendText(message.result, text) }));
  };

  // A failed write to the client ends the session the way the end of its input does.
  output.on('error', (error) => {
    clientGone = true;
    console.error(`omc-browser: cannot write to the client (${error.message}); the server is ended`);
    endInput();
  });

  const drained = new Promise((resolveDrained) => {
    server.on('close', () => {
      serverClosed = true;
      for (const settle of ownPending.values()) settle({ error: { message: 'the server exited' } });
      ownPending.clear();
      whenIdle().then(() => Promise.all(background)).then(() => resolveDrained());
    });
  });

  splitLines(server.stdout, fromServer);
  splitLines(input, handle, endInput);
  return { drained };
}
