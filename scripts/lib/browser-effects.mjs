/* global setTimeout, clearTimeout */
/**
 * Effects of one browser action: what the pages did between begin() and end(), as short lines for the agent. The log reads the
 * events that the dialog guard passes on (its onEvent), so it needs no connection of its own. It tracks the sessions and the
 * frames of every target, and collects events only for the targets of an action: the target it began with and the pages opened
 * by it. A page is owned when the log sends it Runtime.enable; console errors come only from owned pages.
 */
import { redactUrl } from './browser-profiles.mjs';

// A console error is cut to this many characters, and at most this many of them are listed.
const CONSOLE_TEXT_LIMIT = 200;
const CONSOLE_ERRORS_LISTED = 3;
// The address of a new page is looked up in the target list for at most this long.
export const LIST_TIMEOUT_MS = 1_000;

// One line of text: whitespace collapsed, redacted, cut to the limit.
function consoleLine(text) {
  return redactUrl(String(text).replace(/\s+/g, ' ').trim()).slice(0, CONSOLE_TEXT_LIMIT);
}

// The text of a console call, from its arguments as the page shows them.
function consoleCallText(args) {
  return args
    .map((arg) => (arg.value !== undefined ? String(arg.value) : (arg.description ?? arg.unserializableValue ?? arg.type ?? '')))
    .join(' ');
}

// The text of an uncaught exception.
function exceptionText(details) {
  return details.exception?.description ?? details.text ?? '';
}

/**
 * The effects log of one browser connection.
 * - `connect(send)` takes the `send(method, params, sessionId)` of the dialog guard.
 * - `own(targetId)` makes the log send Runtime.enable to that page, once; before the page is attached, as soon as it is.
 * - `begin(targetId)` starts an action and returns its token; `end(token)` returns the effects as lines, in event order.
 * `listTargets()` gives the target list, read only when a new page has no address of its own.
 */
export function createEffectsLog({ listTargets, now = () => Date.now(), listTimeoutMs = LIST_TIMEOUT_MS } = {}) {
  let send = null;
  const targetOfSession = new Map();
  const sessionOfTarget = new Map();
  const owned = new Set();
  const targetOfFrame = new Map();
  const mainFrameOfTarget = new Map();
  const lastUrlOfTarget = new Map();
  const records = new Set();
  // The guids of the downloads counted so far: a download can be reported by both download events.
  const downloads = new Set();

  // Runtime.enable to the page of `targetId`, when its session is attached and the guard has given us its send.
  const enableRuntime = (targetId) => {
    const sessionId = sessionOfTarget.get(targetId);
    if (send !== null && sessionId !== undefined) send('Runtime.enable', {}, sessionId);
  };

  // Adds an event to every open action that has the target in its scope. Console messages from before the action are dropped,
  // because Runtime.enable replays them. A main-frame navigation counts only for the target the action began with.
  const addEvent = (targetId, entry) => {
    for (const record of records) {
      if (!record.targets.has(targetId)) continue;
      if (entry.mainOnly && targetId !== record.target) continue;
      if (entry.at !== undefined && entry.at < record.startedAt) continue;
      record.events.push(entry);
    }
  };

  const mainNavigated = (targetId, url) => {
    if (typeof url !== 'string' || url === '') return;
    lastUrlOfTarget.set(targetId, url);
    addEvent(targetId, { kind: 'nav', url, mainOnly: true });
  };

  // A download names its page by the session of Page.downloadWillBegin, or by the frame of Browser.downloadWillBegin. A target=_blank page
  // has no frame event before its download, and its frame id is its target id.
  const download = ({ frameId, guid, suggestedFilename }, sessionId) => {
    const targetId = targetOfSession.get(sessionId) ?? targetOfFrame.get(frameId) ?? (sessionOfTarget.has(frameId) ? frameId : undefined);
    if (targetId === undefined) return;
    if (typeof guid === 'string') {
      if (downloads.has(guid)) return;
      downloads.add(guid);
    }
    addEvent(targetId, { kind: 'download', name: String(suggestedFilename ?? '') });
  };

  const attached = ({ sessionId, targetInfo = {} }) => {
    const targetId = targetInfo.targetId;
    if (typeof sessionId !== 'string' || typeof targetId !== 'string') return;
    targetOfSession.set(sessionId, targetId);
    sessionOfTarget.set(targetId, sessionId);
    const opener = targetInfo.openerId;
    if (targetInfo.type === 'page' && typeof opener === 'string') {
      for (const record of records) {
        if (!record.targets.has(opener)) continue;
        record.targets.add(targetId);
        record.events.push({ kind: 'opened', targetId });
      }
      // A page opened by an owned page is owned too.
      if (owned.has(opener)) owned.add(targetId);
    }
    if (owned.has(targetId) && send !== null) send('Runtime.enable', {}, sessionId);
  };

  const detached = ({ sessionId }) => {
    const targetId = targetOfSession.get(sessionId);
    targetOfSession.delete(sessionId);
    if (targetId === undefined) return;
    if (sessionOfTarget.get(targetId) === sessionId) sessionOfTarget.delete(targetId);
    for (const [frameId, owner] of targetOfFrame) if (owner === targetId) targetOfFrame.delete(frameId);
  };

  // Receives every event without an id from the dialog guard.
  const onEvent = (message) => {
    const { method, sessionId } = message;
    const params = message.params ?? {};
    if (method === 'Target.attachedToTarget') return attached(params);
    if (method === 'Target.detachedFromTarget') return detached(params);
    if (method === 'Browser.downloadWillBegin' || method === 'Page.downloadWillBegin') return download(params, sessionId);

    const targetId = targetOfSession.get(sessionId);
    if (targetId === undefined) return;
    switch (method) {
      case 'Page.frameNavigated': {
        const frame = params.frame ?? {};
        targetOfFrame.set(frame.id, targetId);
        if (frame.unreachableUrl) {
          addEvent(targetId, { kind: 'fail', url: frame.unreachableUrl });
          return;
        }
        // The address of a frame leaves out its fragment, which urlFragment carries, with its '#'.
        if (frame.parentId === undefined) {
          mainFrameOfTarget.set(targetId, frame.id);
          mainNavigated(targetId, typeof frame.url === 'string' ? frame.url + (frame.urlFragment ?? '') : frame.url);
        }
        return;
      }
      case 'Page.navigatedWithinDocument': {
        const mainFrame = mainFrameOfTarget.get(targetId);
        if (mainFrame === undefined || mainFrame === params.frameId) mainNavigated(targetId, params.url);
        return;
      }
      case 'Runtime.consoleAPICalled':
        if (params.type === 'error') {
          addEvent(targetId, { kind: 'console', at: params.timestamp, text: consoleLine(consoleCallText(params.args ?? [])) });
        }
        return;
      case 'Runtime.exceptionThrown':
        addEvent(targetId, { kind: 'console', at: params.timestamp, text: consoleLine(exceptionText(params.exceptionDetails ?? {})) });
        return;
      default:
        return;
    }
  };

  const connect = (sendFn) => {
    send = sendFn;
    // Chrome reports a download of a target=_blank page only with download events enabled on the browser connection.
    send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: true });
    for (const targetId of owned) enableRuntime(targetId);
  };

  const own = (targetId) => {
    if (owned.has(targetId)) return;
    owned.add(targetId);
    enableRuntime(targetId);
  };

  const begin = (targetId) => {
    const record = { target: targetId, startedAt: now(), targets: new Set([targetId]), events: [] };
    records.add(record);
    return record;
  };

  // The targets of the list, as the address of each target: used only for new pages without a navigation of their own.
  // A list that does not answer within listTimeoutMs gives no addresses.
  const listedUrls = async () => {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve([]), listTimeoutMs);
    });
    try {
      const targets = await Promise.race([listTargets(), timeout]);
      return new Map(targets.map((target) => [target.targetId, target.url]));
    } catch {
      return new Map();
    } finally {
      clearTimeout(timer);
    }
  };

  const end = async (token) => {
    if (!records.delete(token)) return [];
    const { events } = token;
    const needsList = events.some((event) => event.kind === 'opened' && !lastUrlOfTarget.has(event.targetId));
    const listed = needsList ? await listedUrls() : new Map();
    const lastNav = events.findLastIndex((event) => event.kind === 'nav');

    const lines = [];
    let consoleCount = 0;
    let hiddenErrors = 0;
    events.forEach((event, index) => {
      switch (event.kind) {
        case 'nav':
          if (index === lastNav) lines.push(`Now at ${redactUrl(event.url)}`);
          return;
        case 'opened': {
          const url = lastUrlOfTarget.has(event.targetId) ? lastUrlOfTarget.get(event.targetId) : listed.get(event.targetId);
          lines.push(
            url && url !== 'about:blank'
              ? `Opened a new page: ${redactUrl(url)} (list_pages shows its number)`
              : 'Opened a new page (list_pages shows its address)',
          );
          return;
        }
        case 'download':
          lines.push(`Download started: ${event.name}`);
          return;
        case 'fail':
          lines.push(`Load failed: ${redactUrl(event.url)}`);
          return;
        case 'console':
          if (consoleCount < CONSOLE_ERRORS_LISTED) {
            consoleCount += 1;
            lines.push(`Console error: ${event.text}`);
          } else {
            hiddenErrors += 1;
          }
          return;
        default:
          return;
      }
    });
    if (hiddenErrors > 0) lines.push(`${hiddenErrors} more console errors: see list_console_messages`);
    return lines;
  };

  return { onEvent, connect, own, begin, end };
}
