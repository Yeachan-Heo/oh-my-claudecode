/* global setTimeout, clearTimeout */
/**
 * Dialog guard for the controlled browser.
 *
 * Holds a second CDP connection to the browser and watches Page.javascriptDialogOpening on every page.
 * Under `must_respond` a dialog that the model has not answered (Page.javascriptDialogClosed, sent after the server's dialog
 * tool: handle_dialog for chrome-devtools-mcp, browser_handle_dialog for Playwright MCP) is rejected after DIALOG_TIMEOUT_MS, so a page cannot block the browser forever.
 * `auto_dismiss` and `auto_accept` answer at once.
 */
export const DIALOG_TIMEOUT_MS = 300_000;
// A browser that does not answer the attach within this time is not guarded: the launcher must not wait on it forever.
export const ATTACH_TIMEOUT_MS = 10_000;
// A peer that stops answering WebSocket close frames must not block launcher cleanup indefinitely.
export const CLOSE_TIMEOUT_MS = 1_000;

function defaultSchedule(fn, ms) {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
}

/** Release the transport behind a socket that ignored the close deadline. */
function forceReleaseSocket(socket) {
  if (typeof socket.terminate === 'function') {
    try {
      socket.terminate();
    } catch {
      // Fall through to the transport handles below.
    }
  }
  for (const symbol of Object.getOwnPropertySymbols(socket)) {
    const description = symbol.description;
    if (description !== 'response' && description !== 'controller') continue;
    const value = socket[symbol];
    for (const candidate of [value?.socket, value?.connection, value?.connection?.socket]) {
      if (candidate === null || candidate === undefined || typeof candidate.destroy !== 'function') continue;
      try {
        if (typeof candidate.unref === 'function') candidate.unref();
        candidate.destroy();
      } catch {
        // Best effort: the caller may also terminate the launcher after cleanup.
      }
    }
  }
}

/** Destroys a transport socket captured from the WebSocket upgrade. */
function destroyTransport(socket) {
  if (socket === null || socket === undefined || typeof socket.destroy !== 'function') return;
  try {
    if (typeof socket.unref === 'function') socket.unref();
    socket.destroy();
  } catch {
    // Best effort: the caller may also terminate the launcher after cleanup.
  }
}

/**
 * A dispatcher for the global WebSocket that remembers the TCP socket of the upgrade. Node.js 24 keeps the undici WebSocket
 * state in private fields, so the socket cannot be reached through the object after the peer stops answering close frames.
 * Returns null when the global dispatcher is unavailable, and the caller falls back to forceReleaseSocket.
 */
function captureUpgradeSocket(onSocket) {
  const base = globalThis[Symbol.for('undici.globalDispatcher.1')];
  if (!base || typeof base.dispatch !== 'function') return null;
  return {
    dispatch(opts, handler) {
      const wrapped = new Proxy(handler, {
        get(target, prop) {
          if (prop === 'onUpgrade') {
            return (statusCode, rawHeaders, socket, ...rest) => {
              onSocket(socket);
              return target.onUpgrade?.(statusCode, rawHeaders, socket, ...rest);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      return base.dispatch(opts, wrapped);
    },
  };
}

/**
 * The global WebSocket of Node.js 22 and later. The launcher refuses older runtimes before a guard starts (browser-mcp.mjs),
 * so this error is only reachable when the guard is used on its own.
 */
function socketClass() {
  const Socket = globalThis.WebSocket;
  if (typeof Socket !== 'function') throw new Error('WebSocket is not available: the dialog guard needs Node.js 22 or newer');
  return Socket;
}

/**
 * Connect to the browser WebSocket and attach to its pages. Resolves with `{ close }` once attached, and rejects when the
 * attach fails or does not answer within `attachTimeoutMs`.
 * `schedule(fn, ms)` returns a cancel function; tests inject a fake clock through it.
 * `onEvent(message)` gets every event without an id, before the dialog handling; an error thrown there is ignored.
 * Resolves with `{ close, send }`; `send(method, params, sessionId)` sends a command on the same connection.
 */
export async function startDialogGuard({
  wsUrl,
  policy = 'must_respond',
  timeoutMs = DIALOG_TIMEOUT_MS,
  attachTimeoutMs = ATTACH_TIMEOUT_MS,
  closeTimeoutMs = CLOSE_TIMEOUT_MS,
  schedule = defaultSchedule,
  WebSocketImpl,
  signal,
  onFailure = () => {},
  onEvent = () => {},
}) {
  const Socket = WebSocketImpl ?? socketClass();
  return new Promise((resolveStart, rejectStart) => {
    let transportSocket = null;
    const dispatcher = WebSocketImpl === undefined ? captureUpgradeSocket((socket) => { transportSocket = socket; }) : null;
    const socket = dispatcher === null ? new Socket(wsUrl) : new Socket(wsUrl, { dispatcher });
    const timers = new Map();
    let nextId = 1;
    let attachId = null;
    let attached = false;
    let closing = false;
    let onClosed = null;
    let closePromise = null;
    const detachSignal = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const failStart = (error) => {
      clearTimeout(attachTimer);
      detachSignal();
      rejectStart(error);
    };
    const onAbort = () => {
      if (!attached) failStart(new Error('dialog guard start cancelled'));
      if (socket.readyState !== Socket.CLOSED) socket.close();
    };
    const attachTimer = setTimeout(() => {
      failStart(new Error(`dialog guard did not attach within ${attachTimeoutMs} ms`));
      socket.close();
    }, attachTimeoutMs);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    const send = (method, params, sessionId) => {
      const message = { id: nextId++, method, params };
      if (sessionId) message.sessionId = sessionId;
      socket.send(JSON.stringify(message));
    };
    const answer = (sessionId, accept) => send('Page.handleJavaScriptDialog', { accept }, sessionId);

    const close = () => {
      if (closePromise !== null) return closePromise;
      closePromise = new Promise((resolveClose) => {
        closing = true;
        for (const cancel of timers.values()) cancel();
        timers.clear();
        if (socket.readyState === Socket.CLOSED) {
          resolveClose();
          return;
        }
        let settled = false;
        let cancelCloseTimer = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (cancelCloseTimer) cancelCloseTimer();
          resolveClose();
        };
        cancelCloseTimer = schedule(() => {
          forceReleaseSocket(socket);
          destroyTransport(transportSocket);
          finish();
        }, closeTimeoutMs);
        onClosed = finish;
        try {
          socket.close();
        } catch {
          finish();
        }
      });
      return closePromise;
    };

    socket.addEventListener('open', () => {
      attachId = nextId;
      send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    });

    socket.addEventListener('error', (event) => {
      const error = event?.error ?? new Error(event?.message ?? 'WebSocket error');
      if (!attached) failStart(error);
      else if (!closing) onFailure(error);
    });

    socket.addEventListener('close', () => {
      for (const cancel of timers.values()) cancel();
      timers.clear();
      clearTimeout(attachTimer);
      if (!attached) failStart(new Error('dialog guard connection closed before attaching'));
      else if (!closing) onFailure(new Error('dialog guard connection closed'));
      onClosed?.();
    });

    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.id !== undefined) {
        if (message.id === attachId) {
          if (message.error) {
            failStart(new Error(`Target.setAutoAttach failed: ${message.error.message}`));
            socket.close();
            return;
          }
          attached = true;
          clearTimeout(attachTimer);
          detachSignal();
          resolveStart({ close, send });
        }
        return;
      }

      try {
        onEvent(message);
      } catch {
        // The event log is best effort: a failure there must not stop the dialog answers.
      }

      if (message.method === 'Target.attachedToTarget') {
        const { sessionId, targetInfo } = message.params;
        if (targetInfo?.type === 'page') send('Page.enable', {}, sessionId);
        return;
      }

      const { sessionId } = message;
      if (message.method === 'Page.javascriptDialogOpening') {
        if (policy === 'auto_accept') {
          answer(sessionId, true);
        } else if (policy === 'auto_dismiss') {
          answer(sessionId, false);
        } else if (!timers.has(sessionId)) {
          const cancel = schedule(() => {
            timers.delete(sessionId);
            answer(sessionId, false);
          }, timeoutMs);
          timers.set(sessionId, cancel);
        }
        return;
      }

      if (message.method === 'Page.javascriptDialogClosed') {
        const cancel = timers.get(sessionId);
        if (cancel) {
          cancel();
          timers.delete(sessionId);
        }
      }
    });
  });
}
