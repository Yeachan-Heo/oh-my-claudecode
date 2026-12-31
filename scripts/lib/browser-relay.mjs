/* global setTimeout */
/**
 * Stdio relay of one native Chrome session. The launcher starts the MCP server with pipes and passes every message between the
 * client and the server, in order, as newline-delimited JSON. These things change, and nothing else does:
 *   - new_page without isolatedContext opens its page in the session's window (openTabInWindow). The page is found in
 *     Target.getTargets by its tag and recorded in `sessionWindow.tabs`, then its number is read from list_pages and
 *     navigate_page moves it to the URL, keeping the request's _meta. When the number is not found, the marked page is closed.
 *     A cancel of a new_page whose navigate_page is in flight closes its page at once: the server does not answer a cancelled
 *     call, and an answer that comes later is dropped.
 *   - When the window cannot be used, the new_page goes to the server unchanged, and the queue waits for its answer. The page the
 *     server opened is recorded in `sessionWindow.tabs` only when it is the one new page and the answer names its URL (finishFallback).
 *     A cancelled one is closed only when its page is the one new page at the time of the cancel and has the URL asked for.
 *   - A window that was closed by someone else is opened again, and that is reported on stderr.
 *   - list_pages names the pages this session opened.
 *   - The answer to initialize carries the sign-in rule (SIGN_IN_RULE) at the end of its `instructions`.
 *   - With `snapshots` (OMC_BROWSER_SNAPSHOT_DELTA=1), the answer to tools/list describes `full` for take_snapshot, the calls go through
 *     the memory of browser-snapshot-delta.mjs (which takes `full` out of their arguments), and the snapshot section of a read is
 *     shaped by it. A read that the client cancels is not kept. Without `snapshots` no message is changed.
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
const SIGN_IN_RULE = [
  'Sign-in pages: when a page shows a sign-in form, stop. Do not type, guess or look for a password, code or token, do not ask for one',
  'in the chat, and do not go around the login. Ask the user to sign in once in a visible browser window, then take a fresh snapshot',
  'and continue; if the form is still shown, say so and stop. With no visible window (the default profile is headless), tell the user',
  'to set headless: false for this profile and restart Claude Code. Not for a sign-in or sign-up test with a test account the user',
  'gave or the task creates: use only those values.',
].join(' ');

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

// The answer to initialize with the sign-in rule added after the server's own instructions.
function withSignInRule(result) {
  const own = typeof result.instructions === 'string' && result.instructions !== '' ? `${result.instructions}\n\n` : '';
  return { ...result, instructions: own + SIGN_IN_RULE };
}

// A tools/call that asks for a new page in this session's window.
function isOpenable(message) {
  const args = message.params?.arguments ?? {};
  return message.params?.name === 'new_page' && !args.isolatedContext && typeof args.url === 'string';
}

/**
 * Relays the messages of one session between its client (`input`, `output`) and its server (`server`: a child process with
 * pipes for stdin and stdout). `sessionWindow` is `{ wsUrl, targetId, tabs }`: the window the session opened, and the array of
 * the pages it opened in it, which this relay fills and the launcher closes. With `sessionWindow` null every message is passed
 * on unchanged, except that the answer to initialize still carries the sign-in rule, and that the answer to tools/list and the calls
 * go through `snapshots`.
 * `snapshots` is a memory from createSnapshotMemory (browser-snapshot-delta.mjs), or null for no snapshot change.
 *
 * Returns `{ drained }`, a promise that resolves once the server has exited and no new_page is being opened.
 */
export function relayStdio({ server, input, output, sessionWindow = null, snapshots = null }) {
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
  // Work that settles after the answers (a closed page, a fallback's page); the drain waits for it.
  const background = new Set();
  // Keys of calls the client cancelled after they were sent: their answers, if any, never reach the client.
  const abandoned = new Set();

  // A write to a server that has exited fails; the exit ends the session, so the failure is not reported here.
  server.stdin.on('error', () => {});

  const toServer = (text) => {
    if (!serverClosed && !serverInputEnded) server.stdin.write(`${text}\n`);
  };
  const toClient = (text) => {
    if (!clientGone) output.write(`${text}\n`);
  };
  // The snapshot read that each call sent to the server asks for, by the key of its id (see sendCall).
  const reads = new Map();

  // Sends a tools/call to the server. With snapshots, `full` is taken out of its arguments and a read is remembered by its id.
  const sendCall = (line, message) => {
    if (snapshots === null) {
      toServer(line);
      return;
    }
    const prepared = snapshots.prepareCall(message);
    if (prepared.read !== null) reads.set(keyOf(message.id), prepared.read);
    toServer(prepared.message === message ? line : JSON.stringify(prepared.message));
  };

  // The answer to a call that read a snapshot, with its snapshot section shaped by the memory. Other answers pass unchanged.
  const shapeAnswer = (line) => {
    if (snapshots === null) return line;
    const message = parse(line);
    if (message === null || message.id === undefined || message.method !== undefined) return line;
    const key = keyOf(message.id);
    const read = reads.get(key);
    if (read === undefined) return line;
    reads.delete(key);
    const shaped = snapshots.answer(read, message);
    return shaped === message ? line : JSON.stringify(shaped);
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

  // The page targets of the browser now, as a Map of targetId to url, or null when they cannot be listed.
  const pagesByUrl = async () => {
    try {
      return new Map((await listTargets(sessionWindow.wsUrl)).filter((target) => target.type === 'page').map((target) => [target.targetId, target.url]));
    } catch {
      return null;
    }
  };

  const track = (job) => {
    background.add(job);
    job.finally(() => background.delete(job));
    return job;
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

  // The new_page goes to the server unchanged, and the queue waits for its answer (finishFallback settles it) or for its cancel.
  const passOn = async (line, message, signal) => {
    const before = await pagesByUrl();
    // The server can exit during the wait. Its close handler has settled the pending requests, and nothing would settle a new one.
    if (signal.aborted || serverClosed) return;
    const key = keyOf(message.id);
    const answered = new Promise((resolveAnswer) => {
      clientPending.set(key, { fallback: before, settle: resolveAnswer });
    });
    toServer(line);
    await answered;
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

  // The URLs that a list_pages-style answer names. A page line is `N: url` or `N: title (url)`, and chrome-devtools-mcp may
  // append ` [selected]` and ` isolatedContext=<name>` after the URL. Those trailers are cut first. Then, when the line ends in
  // brackets, the URL is the word in them, so a title may hold brackets of its own and a URL may hold brackets in its middle.
  const PAGE_TRAILERS = /(?:\s+(?:\[selected\]|isolatedContext=\S+))+\s*$/;
  const urlsNamed = (result) => {
    const text = (result.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    const urls = new Set();
    for (const raw of text.split('\n')) {
      const line = raw.replace(PAGE_TRAILERS, '');
      const match = /^\s*\d+:\s*(?:.*\s)?\((\S+)\)\s*$/.exec(line) ?? /^\s*\d+:\s*(\S+)/.exec(line);
      if (match) urls.add(match[1]);
    }
    return urls;
  };

  // The one page that appeared since `before` and is not one of the session's tabs, or null when there is not exactly one.
  const freshPage = (before, after) => {
    const fresh = [...after.keys()].filter((targetId) => !before.has(targetId) && !sessionWindow.tabs.includes(targetId));
    return fresh.length === 1 ? fresh[0] : null;
  };

  // A fallback's answer: its page becomes the session's when it is the one fresh page and the answer names that page's URL. Then the
  // queue moves on. Nothing is recorded when the page is not certain.
  const finishFallback = async (pending, result) => {
    try {
      if (result.isError || pending.fallback === null) return;
      const after = await pagesByUrl();
      if (after === null) return;
      const targetId = freshPage(pending.fallback, after);
      if (targetId !== null && urlsNamed(result).has(after.get(targetId))) sessionWindow.tabs.push(targetId);
    } finally {
      pending.settle();
    }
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
      sendCall(line, message);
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

  // A fallback that nobody waits for any more: the queue goes on and a late answer is ignored. The server opens its page itself and does
  // not say which one it is, so the page stays open: a page of the user or of another session may be the only new one.
  const abandonFallback = (key, pending) => {
    clientPending.delete(key);
    abandoned.add(key);
    pending.settle();
  };

  // A cancel stops the search of its new_page at once, or drops that new_page when it still waits behind another one.
  const cancelRequest = (requestId) => {
    if (requestId === undefined) return;
    const key = keyOf(requestId);
    // A read that the client cancelled is not kept: its answer is not the base of the next read.
    reads.delete(key);
    const pending = clientPending.get(key);
    // A call that was sent is dropped at once: nothing waits for its answer, and an answer that comes later is ignored.
    if (pending !== undefined && 'opened' in pending) {
      clientPending.delete(key);
      abandoned.add(key);
      const at = openedPages.indexOf(pending.opened);
      if (at !== -1) openedPages.splice(at, 1);
      track(closeTab(pending.targetId));
      return;
    }
    if (pending !== undefined && 'fallback' in pending) {
      abandonFallback(key, pending);
      return;
    }
    if (opening !== null && opening.key === key) opening.controller.abort();
    else if (waiting.some((item) => keyOf(item.message.id) === key)) cancelled.add(key);
  };

  const handle = (line) => {
    if (inputEnded) return;
    const message = parse(line);
    if (message?.method === 'notifications/cancelled') cancelRequest(message.params?.requestId);
    if (message?.method === 'initialize' && message.id !== undefined) clientPending.set(keyOf(message.id), { initialize: true });
    if (message?.method === 'tools/list' && message.id !== undefined && snapshots !== null) clientPending.set(keyOf(message.id), { toolsList: true });
    // Only requests (tools/call with an id) wait behind a new_page, and only with a window. Notifications, ping and answers pass at once.
    if (message?.method !== 'tools/call' || message.id === undefined) {
      toServer(line);
      return;
    }
    if (sessionWindow === null) {
      sendCall(line, message);
      return;
    }
    if (opening !== null) waiting.push({ line, message });
    else dispatch(line, message);
  };

  // The client's input has ended: a new_page being opened is stopped and not sent, a fallback is no longer waited for, and the server
  // gets its end of input after the messages that already waited.
  const endInput = () => {
    inputEnded = true;
    opening?.controller.abort();
    for (const [key, pending] of [...clientPending]) if ('fallback' in pending) abandonFallback(key, pending);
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
    // The answer to a call the client cancelled is dropped.
    if (abandoned.delete(id)) return;
    const pending = clientPending.get(id);
    if (pending === undefined) {
      toClient(line);
      return;
    }
    clientPending.delete(id);
    if ('initialize' in pending) {
      const answered = message.result !== null && typeof message.result === 'object';
      toClient(answered ? JSON.stringify({ ...message, result: withSignInRule(message.result) }) : line);
      return;
    }
    if ('fallback' in pending) {
      toClient(line);
      track(finishFallback(pending, message.result ?? { isError: true }));
      return;
    }
    if ('toolsList' in pending) {
      toClient(message.result === undefined ? line : JSON.stringify({ ...message, result: snapshots.describeTools(message.result) }));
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
      for (const pending of clientPending.values()) if ('settle' in pending) pending.settle();
      whenIdle().then(() => Promise.all(background)).then(() => resolveDrained());
    });
  });

  splitLines(server.stdout, (line) => fromServer(shapeAnswer(line)));
  splitLines(input, handle, endInput);
  return { drained };
}
