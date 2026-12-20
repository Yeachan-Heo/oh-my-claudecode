/* global setTimeout, clearTimeout */
/**
 * Dialog guard for the controlled browser.
 *
 * Holds a second CDP connection to the browser and watches Page.javascriptDialogOpening on every page.
 * Under `must_respond` a dialog that the model has not answered (Page.javascriptDialogClosed, sent after
 * browser_handle_dialog) is rejected after DIALOG_TIMEOUT_MS, so a page cannot block the browser forever.
 * `auto_dismiss` and `auto_accept` answer at once.
 */
export const DIALOG_TIMEOUT_MS = 300_000;

function defaultSchedule(fn, ms) {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
}

/**
 * Connect to the browser WebSocket and attach to its pages. Resolves with `{ close }` once attached.
 * `schedule(fn, ms)` returns a cancel function; tests inject a fake clock through it.
 */
export async function startDialogGuard({
  wsUrl,
  policy = 'must_respond',
  timeoutMs = DIALOG_TIMEOUT_MS,
  schedule = defaultSchedule,
  WebSocketImpl: injectedWebSocket,
  onFailure = () => {},
}) {
  // ws is imported only when the guard starts: a missing package rejects this start, and the
  // launcher then runs without the guard, instead of failing while the module loads.
  const WebSocketImpl = injectedWebSocket ?? (await import('ws')).default;
  return new Promise((resolveStart, rejectStart) => {
    const socket = new WebSocketImpl(wsUrl);
    const timers = new Map();
    let nextId = 1;
    let attachId = null;
    let attached = false;
    let closing = false;

    const send = (method, params, sessionId) => {
      const message = { id: nextId++, method, params };
      if (sessionId) message.sessionId = sessionId;
      socket.send(JSON.stringify(message));
    };
    const answer = (sessionId, accept) => send('Page.handleJavaScriptDialog', { accept }, sessionId);

    const close = () => new Promise((resolveClose) => {
      closing = true;
      for (const cancel of timers.values()) cancel();
      timers.clear();
      if (socket.readyState === WebSocketImpl.CLOSED) {
        resolveClose();
        return;
      }
      socket.once('close', () => resolveClose());
      socket.close();
    });

    socket.on('open', () => {
      attachId = nextId;
      send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    });

    socket.on('error', (error) => {
      if (!attached) rejectStart(error);
      else if (!closing) onFailure(error);
    });

    socket.on('close', () => {
      for (const cancel of timers.values()) cancel();
      timers.clear();
      if (!attached) rejectStart(new Error('dialog guard connection closed before attaching'));
      else if (!closing) onFailure(new Error('dialog guard connection closed'));
    });

    socket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (message.id !== undefined) {
        if (message.id === attachId) {
          if (message.error) {
            rejectStart(new Error(`Target.setAutoAttach failed: ${message.error.message}`));
            socket.close();
            return;
          }
          attached = true;
          resolveStart({ close });
        }
        return;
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
