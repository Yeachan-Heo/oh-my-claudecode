/* global setTimeout, clearTimeout */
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
 *     A cancelled one is not closed: the server does not say which page is its own. With guardPages, that page is also the session's
 *     own (its number is kept in `ownPages`), and a new_page with isolatedContext, or without a URL, takes this path too: its target
 *     goes to `isolatedRoots` (not closed with the session), as does a fallback's target for an isolated context. Without guardPages a
 *     new_page without a window goes to the server unchanged, with no queue and no record.
 *   - A window that was closed by someone else is opened again, and that is reported on stderr. A session with no window (targetId
 *     null) opens one at its next new_page.
 *   - list_pages names the pages this session opened. With guardPages it also forgets the ones it no longer lists, and a successful
 *     close_page forgets its page.
 *   - With guardPages, an action on a page (a tools/call with a pageId that is not a read or new_page) is checked before it goes on, every
 *     time (checkPage): it is passed on only for a page this session opened. A refused call never reaches the server, and the refusal says why.
 *   - The answer to initialize carries the sign-in rule (SIGN_IN_RULE) at the end of its `instructions`.
 *   - With `snapshots` (OMC_BROWSER_SNAPSHOT_DELTA=1), the answer to tools/list describes `full` for take_snapshot, the calls go through
 *     the memory of browser-snapshot-delta.mjs (which takes `full` out of their arguments), and the snapshot section of a read is
 *     shaped by it. A read that the client cancels is not kept. Without `snapshots` no message is changed.
 *   - With `effects` (the effects log of browser-effects.mjs, OMC_BROWSER_EFFECTS=1), the window and the pages the session opened are
 *     owned by the log, and an action on one of those pages begins an effects record before it is sent. Its answer is held
 *     EFFECTS_SETTLE_MS after the server's answer, then it gets an `Effects:` list of what the pages did (answerAction). A cancel before
 *     the server's answer drops the record; a cancel during the hold does not stop the answer, as for any forwarded call. Without `effects`
 *     no message, timing or answer changes.
 * While a new_page is being opened or a page is being checked, tools/call messages from the client wait behind it. A waiting call the
 * client cancelled is dropped, and so is a waiting new_page or checked call once the client's input has ended. Notifications and answers
 * pass at once.
 * Answers to the relay's own requests never reach the client.
 */
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { SNAPSHOT_HEADING } from './browser-snapshot-delta.mjs';
import { closeTarget, listTargets, openSessionWindow, openTabInWindow, popupsOf, targetWithTag } from './browser-window.mjs';

const OWN_ID_PREFIX = 'omc-relay:';
// A wait for the browser (the target of window.open, or the tag in list_pages) ends only after LIST_MISS_LIMIT answers and
// TARGET_WAIT_MS, both: see patienceOver.
const TARGET_WAIT_MS = 5_000;
const PAGE_POLL_MS = 250;
const LIST_MISS_LIMIT = 5;
// A page check that has not ended within this time is refused as unchecked (see checkPage).
const CHECK_LIMIT_MS = 10_000;
// The effects of an action are read this long after its answer, so that the pages can show what the action did (see answerAction).
const EFFECTS_SETTLE_MS = 100;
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

// The text an answer carries: its text blocks and the message of its error.
function answerText(message) {
  const blocks = Array.isArray(message.result?.content) ? message.result.content : [];
  return [...blocks.filter((block) => block?.type === 'text').map((block) => block.text), message.error?.message ?? ''].join('\n');
}

// The address or text that an effect line carries, without its label and its list hint. Empty when the line carries none.
function effectPayload(effect) {
  return effect
    .replace(/ \(list_pages shows its (?:number|address)\)$/, '')
    .replace(/^(?:Now at|Opened a new page|Download started|Load failed|Console error)(?::)?\s*/, '');
}

// A word without the brackets, quotes and final punctuation around it, at either end.
const trimWord = (word) => word.replace(/^[(\[{<"'`]+|[)\]}>"'`.,;:!?]+$/g, '');

// The words of the answer's text, without its snapshot section. The section runs from its heading line to the next `## ` line: a snapshot
// repeats the links and names of the page, which the effects do not repeat.
function answerWords(message) {
  const kept = [];
  let inSnapshot = false;
  for (const line of answerText(message).split('\n')) {
    if (line.startsWith('## ')) inSnapshot = line.trimEnd() === SNAPSHOT_HEADING;
    if (!inSnapshot) kept.push(line);
  }
  return kept.join('\n').split(/\s+/).map(trimWord).filter((word) => word !== '');
}

// Whether `words` occur in `text` as whole words, one after another.
function hasWords(text, words) {
  for (let at = 0; at + words.length <= text.length; at += 1) {
    if (words.every((word, offset) => text[at + offset] === word)) return true;
  }
  return false;
}

// The answer with its effects added as an `Effects:` list, one line each. A line whose address or text the answer already has as whole
// words is left out. With no line left the answer is returned unchanged. An error answer keeps its error and gets the list in its message.
function withEffects(line, message, effectLines) {
  const words = answerWords(message);
  const listed = effectLines.filter((effect) => {
    const wanted = effectPayload(effect).split(/\s+/).map(trimWord).filter((word) => word !== '');
    return wanted.length === 0 || !hasWords(words, wanted);
  });
  if (listed.length === 0) return line;
  const note = ['Effects:', ...listed.map((effect) => `- ${effect}`)].join('\n');
  if (message.result !== null && typeof message.result === 'object') {
    return JSON.stringify({ ...message, result: appendText(message.result, note) });
  }
  if (typeof message.error?.message === 'string') {
    return JSON.stringify({ ...message, error: { ...message.error, message: `${message.error.message}\n${note}` } });
  }
  return line;
}

// A pause that ends early when the signal aborts; the caller looks at the signal itself.
const pause = (ms, signal) => sleep(ms, undefined, { signal }).catch(() => {});

// The value of `promise`, or a rejection as soon as `signal` aborts: ends a wait that the promise itself does not end.
const raceAbort = (promise, signal) => new Promise((resolveRace, rejectRace) => {
  signal.addEventListener('abort', () => rejectRace(new Error('aborted')), { once: true });
  promise.then(resolveRace, rejectRace);
  if (signal.aborted) rejectRace(new Error('aborted'));
});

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

// Tools that only read a page or the browser: they pass on any page.
export const READ_TOOLS = new Set([
  'list_pages',
  'take_snapshot',
  'take_screenshot',
  'list_console_messages',
  'get_console_message',
  'list_network_requests',
  'get_network_request',
  'wait_for',
]);
// Tools that need no page: new_page opens one.
export const PAGELESS_TOOLS = new Set(['new_page']);
// Tools that act on the page the server selects, not on a page number: they are refused, since the session cannot check which page
// that is. Empty for the pinned server, where every action tool takes a pageId.
export const UNCHECKED_TOOLS = new Set();

/**
 * Relays the messages of one session between its client (`input`, `output`) and its server (`server`: a child process with
 * pipes for stdin and stdout). `sessionWindow` is `{ wsUrl, targetId, tabs }`: the window the session opened, and the array of
 * the pages it opened in it, which this relay fills and the launcher closes. With `sessionWindow` null every message is passed
 * on unchanged, except that the answer to initialize still carries the sign-in rule, and that the answer to tools/list and the calls
 * go through `snapshots`.
 * `snapshots` is a memory from createSnapshotMemory (browser-snapshot-delta.mjs), or null for no snapshot change.
 * `guardPages` (default false) refuses the actions on pages this session did not open (see checkPage). False passes every call on, as
 * before the guard existed: new_page, list_pages and the window are handled as they were.
 * `effects` is the effects log of the session (createEffectsLog, browser-effects.mjs), or null. With it the log owns the window and the
 * pages of the session, and the actions on those pages get their effects (see answerAction). Null changes nothing.
 *
 * Returns `{ drained }`, a promise that resolves once the server has exited and no new_page is being opened.
 */
export function relayStdio({ server, input, output, sessionWindow = null, snapshots = null, guardPages = false, effects = null }) {
  // Answers to the relay's own requests, keyed by the JSON of their id. Each one takes the answer, or an error when it ends.
  const ownPending = new Map();
  // The client's requests whose answer changes, keyed the same way.
  const clientPending = new Map();
  // The pages this session opened, in order: { pageId, targetId }, where targetId is the target the page is known by, or null when no
  // single target is known (checkPage). With guardPages a number is kept once: the server may give a number that was closed without
  // close_page to another page.
  const ownPages = [];
  // Targets of pages the session opened outside its window (an isolated context, or a new_page without a URL). They are roots of the
  // session's popups, and they are not closed with the session.
  const isolatedRoots = [];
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

  // The session's window is owned by the effects log, so the log sees its events. Nothing happens without effects or a window.
  const ownWindow = () => {
    if (effects !== null && sessionWindow !== null && sessionWindow.targetId !== null) effects.own(sessionWindow.targetId);
  };

  // The session window is opened again when its page is gone, as when the user closed it, and when there is none (targetId null, when
  // the window could not be opened at the start). The new window is reported on stderr.
  const ensureWindow = async () => {
    if (sessionWindow.targetId === null) {
      console.error('omc-browser: opening a window for this session again');
      sessionWindow.targetId = await openSessionWindow(sessionWindow.wsUrl);
      ownWindow();
      return;
    }
    const targets = await listTargets(sessionWindow.wsUrl);
    if (targets.some((target) => target.targetId === sessionWindow.targetId)) return;
    console.error('omc-browser: the window of this session was closed; opening a new window for this session');
    sessionWindow.targetId = await openSessionWindow(sessionWindow.wsUrl);
    ownWindow();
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
      const pageId = pageWithTag(await listPages(signal), tag);
      if (pageId !== null) return pageId;
      misses += 1;
      if (patienceOver(misses, startedAt)) return null;
      await pause(PAGE_POLL_MS, signal);
    }
    return null;
  };

  // The new_page goes to the server unchanged, and the queue waits for its answer (finishFallback settles it) or for its cancel.
  const passOn = async (line, message, signal, roots = sessionWindow.tabs) => {
    const before = await pagesByUrl();
    // The server can exit during the wait. Its close handler has settled the pending requests, and nothing would settle a new one.
    if (signal.aborted || serverClosed) return;
    const key = keyOf(message.id);
    const answered = new Promise((resolveAnswer) => {
      clientPending.set(key, { fallback: before, roots, settle: resolveAnswer });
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
    recordPage(pageId, targetId);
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

  // The pages a list_pages-style answer names, as { id, url }. A page line is `N: url` or `N: title (url)`, and chrome-devtools-mcp may
  // append ` [selected]` and ` isolatedContext=<name>` after the URL. Those trailers are cut first. Then, when the line ends in
  // brackets, the URL is the word in them, so a title may hold brackets of its own and a URL may hold brackets in its middle.
  const PAGE_TRAILERS = /(?:\s+(?:\[selected\]|isolatedContext=\S+))+\s*$/;
  const pagesNamed = (result) => {
    const text = (result.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    const pages = [];
    for (const raw of text.split('\n')) {
      const line = raw.replace(PAGE_TRAILERS, '');
      const match = /^\s*(\d+):\s*(?:.*\s)?\((\S+)\)\s*$/.exec(line) ?? /^\s*(\d+):\s*(\S+)/.exec(line);
      if (match) pages.push({ id: Number(match[1]), url: match[2] });
    }
    return pages;
  };

  // The one page that appeared since `before` and is not one of the session's targets, or null when there is not exactly one.
  const freshPage = (before, after) => {
    const own = ownRoots();
    const fresh = [...after.keys()].filter((targetId) => !before.has(targetId) && !own.includes(targetId));
    return fresh.length === 1 ? fresh[0] : null;
  };

  // A fallback's answer: its page becomes the session's when it is the one fresh page and the answer names that page's URL. Its target
  // joins the session's window tabs, or its isolated roots, and its number is kept when the answer names that address exactly once. Then
  // the queue moves on. Nothing is recorded when the page is not certain.
  const finishFallback = async (pending, result) => {
    try {
      if (result.isError || pending.fallback === null) return;
      const after = await pagesByUrl();
      if (after === null) return;
      const targetId = freshPage(pending.fallback, after);
      if (targetId === null) return;
      const named = pagesNamed(result).filter((page) => page.url === after.get(targetId));
      if (named.length === 0) return;
      pending.roots.push(targetId);
      if (guardPages && named.length === 1) recordPage(named[0].id, targetId);
    } finally {
      pending.settle();
    }
  };

  // The targets this session opened: its window, its pages and the pages of its isolated contexts, without a null window.
  const ownRoots = () => [sessionWindow.targetId, ...sessionWindow.tabs, ...isolatedRoots].filter((targetId) => targetId !== null);

  // The entry of the page `pageId` of this session, or undefined.
  const ownEntry = (pageId) => ownPages.find((page) => page.pageId === pageId);

  // Forgets the page number `pageId` of this session (its first entry).
  const forgetPage = (pageId) => {
    const at = ownPages.findIndex((page) => page.pageId === pageId);
    if (at !== -1) ownPages.splice(at, 1);
  };

  // Records a page this session opened. With guardPages a number is kept once, with the target it was last known by.
  const recordPage = (pageId, targetId) => {
    const entry = guardPages ? ownEntry(pageId) : undefined;
    if (entry !== undefined) entry.targetId = targetId;
    else ownPages.push({ pageId, targetId });
    if (effects !== null && targetId !== null) effects.own(targetId);
  };

  // With guardPages, forgets the pages of this session that a list_pages answer no longer names. An answer with no page line
  // forgets nothing.
  const forgetClosedPages = (result) => {
    const listed = new Set(pagesNamed(result).map((page) => page.id));
    if (listed.size === 0) return;
    for (const { pageId } of [...ownPages]) if (!listed.has(pageId)) forgetPage(pageId);
  };

  // list_pages for the relay's own checks: a failed answer throws, and with guardPages the pages the answer no longer names are
  // forgotten.
  const listPages = async (signal) => {
    const result = await ownRequest('list_pages', {}, signal);
    if (result.isError) throw new Error('list_pages failed');
    if (guardPages) forgetClosedPages(result);
    return result;
  };

  // The target of the page that an action acts on, when the session opened that page and there is an effects log; otherwise null.
  const actionTarget = (message) => {
    const name = message.params?.name;
    if (effects === null || typeof name !== 'string' || READ_TOOLS.has(name) || PAGELESS_TOOLS.has(name)) return null;
    const pageId = message.params?.arguments?.pageId;
    return typeof pageId === 'number' ? (ownEntry(pageId)?.targetId ?? null) : null;
  };

  // A tools/call that goes to the server unchanged. Its answer is checked when it comes (see fromServer). An action on a page the
  // session opened begins an effects record first, which its answer ends (answerAction).
  const forward = (line, message) => {
    const target = actionTarget(message);
    const token = target === null ? null : effects.begin(target);
    clientPending.set(keyOf(message.id), { call: { name: message.params?.name, args: message.params?.arguments ?? {} }, token });
    sendCall(line, message);
  };

  // Ends an action whose answer is not waited for: its record is dropped, and nothing of it is read.
  const dropEffects = (token) => {
    effects.end(token).catch(() => {});
  };

  // The answer to an action that began an effects record. Its effects are read EFFECTS_SETTLE_MS after the answer, so the pages have time
  // to show what the action did, and they are added to the answer (withEffects). A failed read leaves the answer as it was. The answer
  // comes through this job, so a server that exits meanwhile does not lose it: drained waits for the job.
  const answerAction = async (line, message, pending) => {
    let effectLines = [];
    try {
      await sleep(EFFECTS_SETTLE_MS);
      effectLines = await effects.end(pending.token);
    } catch {
      effectLines = [];
    }
    toClient(withEffects(line, message, effectLines));
  };

  // Answers a tools/call with an error result, without sending it to the server.
  const refuse = (message, text) => {
    toClient(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text }], isError: true } }));
  };

  // Runs a job that the calls from the client wait behind: a new_page being opened, or a page being checked. `run(signal)` is aborted
  // by a cancel of the call or by the end of the client's input. Nothing starts after the end of the client's input.
  const startJob = (message, run) => {
    if (inputEnded) return;
    const controller = new AbortController();
    opening = { key: keyOf(message.id), controller };
    run(controller.signal)
      .catch((error) => console.error(`omc-browser: relay: ${error.message}`))
      .finally(() => {
        opening = null;
        drain();
      });
  };

  // The page of `pageId` in list_pages, and the page targets that show its address (with all the targets). Null when list_pages does not
  // name the page.
  const pageTargets = async (pageId, signal) => {
    const page = pagesNamed(await listPages(signal)).find((named) => named.id === pageId);
    if (page === undefined) return null;
    const targets = await listTargets(sessionWindow.wsUrl);
    return { targets, matching: targets.filter((target) => target.type === 'page' && target.url === page.url) };
  };

  // Whether the session opened the page `pageId`: 'own' (with the targetId it is known by, or null), 'foreign', or 'absent' when list_pages
  // does not name it. A number recorded with its target is the session's own without a look at the address: the server does not give a
  // page number to another page again. Any other number is its own when every target with its address is the session's window, one of its
  // pages, or a popup of one (see ownRoots and popupsOf). Its address must be shown by a target; when none shows it, the targets are read
  // once more after PAGE_POLL_MS.
  const pageOwnership = async (pageId, signal) => {
    const entry = ownEntry(pageId);
    if (entry !== undefined && entry.targetId !== null) return { kind: 'own', targetId: entry.targetId };
    let found = await pageTargets(pageId, signal);
    if (found === null) return { kind: 'absent' };
    if (found.matching.length === 0) {
      await pause(PAGE_POLL_MS, signal);
      found = await pageTargets(pageId, signal);
      if (found === null) return { kind: 'absent' };
    }
    if (found.matching.length === 0) return { kind: 'foreign' };
    const roots = ownRoots();
    const own = new Set([...roots, ...popupsOf(found.targets, roots)]);
    if (!found.matching.every((target) => own.has(target.targetId))) return { kind: 'foreign' };
    return { kind: 'own', targetId: found.matching.length === 1 ? found.matching[0].targetId : null };
  };

  // Checks an action on the page `pageId` before it goes on, whether or not the session has the number recorded. An own page keeps its
  // number and the call is forwarded. A number that the list does not name is forwarded too: the server answers it. A foreign page, or
  // a check that fails or runs out of CHECK_LIMIT_MS, is refused here, and nothing reaches the server. A call the client cancelled gets
  // no answer.
  const checkPage = async (line, message, pageId, signal) => {
    const tool = message.params.name;
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), CHECK_LIMIT_MS);
    const stop = () => limit.abort();
    signal.addEventListener('abort', stop, { once: true });
    let verdict;
    try {
      verdict = await raceAbort(pageOwnership(pageId, limit.signal), limit.signal);
    } catch {
      verdict = { kind: 'unknown' };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
    if (signal.aborted) return;
    if (verdict.kind === 'own') {
      recordPage(pageId, verdict.targetId);
      forward(line, message);
    } else if (verdict.kind === 'absent') {
      forward(line, message);
    } else if (verdict.kind === 'foreign') {
      refuse(message, `Page ${pageId} was not opened by this session, so ${tool} was not run. Open the address with new_page and work there, or ask the user.`);
    } else {
      refuse(message, `Could not check who opened page ${pageId}, so ${tool} was not run. Call list_pages and try again.`);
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

  // A tools/call that is not waiting. A new_page is opened in the window (openPage) or goes to the server now. Without guardPages every
  // other call goes to the server now, and list_pages marks its answer. With guardPages a new_page goes through passOn, a read goes on,
  // and an action is refused or checked (checkPage) before it goes on. A call the client cancelled while it waited is dropped.
  const dispatch = (line, message) => {
    if (cancelled.delete(keyOf(message.id))) return;
    if (serverClosed) return;
    const name = message.params?.name;
    if (isOpenable(message)) {
      startJob(message, (signal) => openPage(line, message, signal));
      return;
    }
    if (name === 'list_pages') {
      clientPending.set(keyOf(message.id), { list: true });
      sendCall(line, message);
      return;
    }
    if (!guardPages) {
      if (actionTarget(message) === null) sendCall(line, message);
      else forward(line, message);
      return;
    }
    if (name === 'new_page') {
      startJob(message, (signal) => passOn(line, message, signal, isolatedRoots));
      return;
    }
    if (typeof name !== 'string' || READ_TOOLS.has(name) || PAGELESS_TOOLS.has(name)) {
      sendCall(line, message);
      return;
    }
    if (UNCHECKED_TOOLS.has(name)) {
      refuse(message, `${name} was not run: it acts on the page selected in the server, and this session cannot check who opened that page.`);
      return;
    }
    const pageId = message.params?.arguments?.pageId;
    if (typeof pageId !== 'number') {
      refuse(message, `${name} was not run: it needs the pageId of a page this session opened. Call list_pages.`);
      return;
    }
    startJob(message, (signal) => checkPage(line, message, pageId, signal));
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
    // A forwarded call is no longer tracked: its answer, if the server sends one, passes to the client as it always did.
    if (pending !== undefined && 'call' in pending) {
      clientPending.delete(key);
      if (pending.token) dropEffects(pending.token);
      return;
    }
    // A call that was sent is dropped at once: nothing waits for its answer, and an answer that comes later is ignored.
    if (pending !== undefined && 'opened' in pending) {
      clientPending.delete(key);
      abandoned.add(key);
      forgetPage(pending.opened);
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
    if ('call' in pending && pending.token) {
      if (pending.call.name === 'close_page' && message.result !== undefined && !message.result.isError) forgetPage(pending.call.args.pageId);
      track(answerAction(line, message, pending));
      return;
    }
    if (message.result === undefined || message.result.isError) {
      toClient(line);
      return;
    }
    if ('opened' in pending) {
      toClient(JSON.stringify({ ...message, result: appendText(message.result, `Opened page ${pending.opened} in this session's window.`) }));
      return;
    }
    if ('call' in pending) {
      if (pending.call.name === 'close_page') forgetPage(pending.call.args.pageId);
      toClient(line);
      return;
    }
    if (guardPages) forgetClosedPages(message.result);
    const text = `Pages opened by this session: ${ownPages.map((page) => page.pageId).join(', ') || 'none'}`;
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
      for (const pending of clientPending.values()) {
        if ('settle' in pending) pending.settle();
        else if (pending.token) dropEffects(pending.token);
      }
      whenIdle().then(() => Promise.all(background)).then(() => resolveDrained());
    });
  });

  ownWindow();
  splitLines(server.stdout, (line) => fromServer(shapeAnswer(line)));
  splitLines(input, handle, endInput);
  return { drained };
}
