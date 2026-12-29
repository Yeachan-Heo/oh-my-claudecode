/* global WebSocket, setTimeout, clearTimeout */
/**
 * One window per native Chrome session, opened and closed over the browser's DevTools WebSocket (Target.createTarget and
 * Target.closeTarget). A session closes only the window it opened and the pages it opened in it: the windows and pages of other
 * sessions and of the user are left alone. A page is opened in a session's window with window.open on that window's own page
 * (openTabInWindow), and found again by the tag in its fragment (targetWithTag).
 */
// A browser that does not answer a window command within this time is not waited for: the session goes on without a window.
export const WINDOW_TIMEOUT_MS = 10_000;

/** One DevTools command on its own WebSocket. Resolves with the result, rejects on an error answer, a failed socket or a timeout. */
function command(wsUrl, method, params, timeoutMs) {
  return new Promise((resolveCommand, rejectCommand) => {
    const socket = new WebSocket(wsUrl);
    const finish = (error, result) => {
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // The socket is already closed or was never opened.
      }
      if (error) rejectCommand(error);
      else resolveCommand(result);
    };
    const timer = setTimeout(() => finish(new Error(`${method} did not answer within ${timeoutMs} ms`)), timeoutMs);
    socket.addEventListener('open', () => socket.send(JSON.stringify({ id: 1, method, params })));
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id !== 1) return;
      if (message.error) finish(new Error(`${method} failed: ${message.error.message}`));
      else finish(null, message.result ?? {});
    });
    socket.addEventListener('error', () => finish(new Error(`${method}: the DevTools WebSocket failed`)));
    socket.addEventListener('close', () => finish(new Error(`${method}: the DevTools WebSocket closed before an answer`)));
  });
}

/** Opens a new window in the browser at `wsUrl` and returns the target id of its page. */
export async function openSessionWindow(wsUrl, { timeoutMs = WINDOW_TIMEOUT_MS } = {}) {
  const { targetId } = await command(wsUrl, 'Target.createTarget', { url: 'about:blank', newWindow: true }, timeoutMs);
  if (typeof targetId !== 'string' || targetId === '') throw new Error('Target.createTarget gave no target id');
  return targetId;
}

/** Closes one target by its id: a session window, or a page the session opened. Only that target is closed. */
export async function closeTarget(wsUrl, targetId, { timeoutMs = WINDOW_TIMEOUT_MS } = {}) {
  await command(wsUrl, 'Target.closeTarget', { targetId }, timeoutMs);
}

/** The targets the browser has now (Target.getTargets), each with its targetId and url. */
export async function listTargets(wsUrl, { timeoutMs = WINDOW_TIMEOUT_MS } = {}) {
  const { targetInfos } = await command(wsUrl, 'Target.getTargets', {}, timeoutMs);
  return Array.isArray(targetInfos) ? targetInfos : [];
}

/** The target id of the target whose url ends with the fragment `#omc-<tag>`, or null when no target has it. */
export function targetWithTag(targets, tag) {
  const fragment = `#omc-${tag}`;
  const found = targets.find((target) => typeof target.url === 'string' && target.url.endsWith(fragment));
  return found?.targetId ?? null;
}

/**
 * The ids of the page targets that the pages in `roots` opened (their popups, and the popups of those), among `targets`, by the
 * openerId each target reports. The roots themselves are not in the result.
 */
export function popupsOf(targets, roots) {
  const found = [];
  const queue = [...roots];
  while (queue.length > 0) {
    const opener = queue.shift();
    for (const target of targets) {
      if (target.openerId !== opener || target.type !== 'page') continue;
      if (roots.includes(target.targetId) || found.includes(target.targetId)) continue;
      found.push(target.targetId);
      queue.push(target.targetId);
    }
  }
  return found;
}

/**
 * Runs window.open on the page of the window `targetId`, as a user gesture, so the page it opens joins that window. The new page
 * gets the about:blank URL with `tag` as its fragment, which is how the caller finds it. Rejects when the script fails.
 */
export async function openTabInWindow(wsUrl, targetId, tag, { timeoutMs = WINDOW_TIMEOUT_MS } = {}) {
  const pageUrl = new URL(wsUrl);
  pageUrl.pathname = `/devtools/page/${encodeURIComponent(targetId)}`;
  const expression = `window.open('about:blank#omc-${tag}', '_blank', 'noopener')`;
  const { exceptionDetails } = await command(pageUrl.href, 'Runtime.evaluate', { expression, userGesture: true }, timeoutMs);
  if (exceptionDetails) throw new Error(`window.open failed: ${exceptionDetails.text ?? 'exception'}`);
}
