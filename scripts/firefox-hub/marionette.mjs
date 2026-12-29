// The Marionette wire format and both ends of it. A frame is "<UTF-8 byte count>:<JSON>". The client talks to the real
// Firefox. The server stands in for Firefox, so geckodriver can connect to it.
import net from 'node:net';

const MAX_FRAME_BYTES = 1048576;
const GREETING = { applicationType: 'gecko', marionetteProtocol: 3 };

export function encodeFrame(value) {
  const text = JSON.stringify(value);
  return Buffer.from(`${Buffer.byteLength(text)}:${text}`);
}

/**
 * Returns a function that takes raw socket chunks and calls `onFrame` with each complete frame's text. Bytes that are not
 * a frame (a length that is not digits, a frame over `maxBytes`) call `onInvalid(reason)` once, and the reader ignores
 * everything after that.
 */
export function createFrameReader({ onFrame, onInvalid, maxBytes = MAX_FRAME_BYTES }) {
  let buffer = Buffer.alloc(0);
  let broken = false;
  const invalid = (reason) => {
    broken = true;
    buffer = Buffer.alloc(0);
    onInvalid(reason);
  };
  return (chunk) => {
    if (broken) return;
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    for (;;) {
      const colon = buffer.indexOf(58);
      if (colon < 0) {
        // Only the length can be waiting here. Anything longer than ten digits can never become a valid length.
        const head = buffer.subarray(0, Math.min(buffer.length, 11)).toString('latin1');
        if (!/^\d{0,10}$/.test(head)) invalid('bad-length');
        return;
      }
      const head = buffer.subarray(0, colon).toString('latin1');
      if (!/^\d{1,10}$/.test(head)) return invalid('bad-length');
      const length = Number(head);
      if (length > maxBytes) return invalid('frame-too-large');
      if (buffer.length < colon + 1 + length) return;
      const text = buffer.subarray(colon + 1, colon + 1 + length).toString('utf8');
      buffer = buffer.subarray(colon + 1 + length);
      onFrame(text);
    }
  };
}

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

const messageOf = (error) => error?.message ?? String(error);

/**
 * Connects to a Marionette port and resolves once the greeting arrives. Resolves with `call(name, params)`, which resolves
 * with the result or rejects with an error whose `code` and `message` come from the reply, `onClose(cb)`, and `close()`.
 * Rejects with code REFUSED (nothing listens), BUSY (closed before the greeting), INVALID (the greeting is wrong or the
 * bytes are not frames) or TIMEOUT (no greeting in time). A call on a closed connection rejects with code CLOSED.
 */
export function connectMarionette(port, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const pending = new Map();
    const closeHandlers = [];
    let nextId = 1;
    let greeted = false;
    let closed = false;

    const timer = setTimeout(() => {
      handshakeFailed(codedError('TIMEOUT', `Marionette on port ${port} did not greet within ${timeoutMs} ms`));
    }, timeoutMs);

    function handshakeFailed(error) {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    }

    const reader = createFrameReader({
      onFrame(text) {
        if (!greeted) {
          let greeting = null;
          try {
            greeting = JSON.parse(text);
          } catch {
            // handled below
          }
          if (greeting?.applicationType !== GREETING.applicationType || greeting?.marionetteProtocol !== GREETING.marionetteProtocol) {
            handshakeFailed(codedError('INVALID', `Marionette on port ${port} sent a wrong greeting`));
            return;
          }
          greeted = true;
          clearTimeout(timer);
          resolve({ call, onClose, close });
          return;
        }
        let msg = null;
        try {
          msg = JSON.parse(text);
        } catch {
          // handled below
        }
        if (!Array.isArray(msg) || msg[0] !== 1 || !pending.has(msg[1])) {
          socket.destroy();
          return;
        }
        const waiter = pending.get(msg[1]);
        pending.delete(msg[1]);
        if (msg[2] === null) {
          waiter.ok(msg[3]);
        } else {
          waiter.bad(codedError(msg[2]?.error, msg[2]?.message ?? msg[2]?.error));
        }
      },
      onInvalid() {
        if (!greeted) {
          handshakeFailed(codedError('INVALID', `Marionette on port ${port} sent bytes that are not frames`));
        } else {
          socket.destroy();
        }
      },
    });

    socket.on('data', reader);
    socket.on('error', (error) => {
      if (!greeted) handshakeFailed(codedError(error.code === 'ECONNREFUSED' ? 'REFUSED' : 'BUSY', error.message));
    });
    socket.on('close', () => {
      closed = true;
      clearTimeout(timer);
      if (!greeted) {
        reject(codedError('BUSY', `Marionette on port ${port} closed the connection before the greeting`));
      }
      for (const waiter of pending.values()) waiter.bad(codedError('CLOSED', 'the Marionette connection is closed'));
      pending.clear();
      for (const cb of closeHandlers) cb();
    });

    function call(name, params = {}) {
      return new Promise((ok, bad) => {
        if (closed) {
          bad(codedError('CLOSED', 'the Marionette connection is closed'));
          return;
        }
        const id = nextId++;
        pending.set(id, { ok, bad });
        socket.write(encodeFrame([0, id, name, params]));
      });
    }
    function onClose(cb) {
      closeHandlers.push(cb);
    }
    function close() {
      socket.destroy();
    }
  });
}

/**
 * Serves Marionette on an accepted socket. The greeting goes out first. `onNewSession(params)` resolves with
 * `{ sessionId, capabilities }`, and a rejection becomes a "session not created" error. `onDeleteSession()` runs for
 * DeleteSession. Any other command gets an "unknown command" error. A frame that is not a command closes the socket, and so
 * does a socket error. `onClose` runs once when the socket closes.
 */
export function serveMarionette(socket, { onNewSession, onDeleteSession, onClose }) {
  const reply = (value) => {
    if (!socket.destroyed) socket.write(encodeFrame(value));
  };

  async function handle(text) {
    let request = null;
    try {
      request = JSON.parse(text);
    } catch {
      // handled below
    }
    if (!Array.isArray(request) || request.length !== 4 || request[0] !== 0) {
      socket.destroy();
      return;
    }
    const [, id, name, params] = request;
    try {
      if (name === 'WebDriver:NewSession') {
        try {
          const { sessionId, capabilities } = await onNewSession(params);
          reply([1, id, null, { sessionId, capabilities }]);
        } catch (error) {
          reply([1, id, { error: 'session not created', message: messageOf(error), stacktrace: '' }, null]);
        }
      } else if (name === 'WebDriver:DeleteSession') {
        await onDeleteSession();
        reply([1, id, null, { value: null }]);
      } else {
        reply([1, id, { error: 'unknown command', message: `${name} is not supported`, stacktrace: '' }, null]);
      }
    } catch (error) {
      reply([1, id, { error: 'unknown error', message: messageOf(error), stacktrace: '' }, null]);
    }
  }

  const reader = createFrameReader({
    onFrame: (text) => {
      handle(text);
    },
    onInvalid: () => socket.destroy(),
  });
  socket.on('data', reader);
  socket.on('error', () => socket.destroy());
  socket.on('close', () => onClose?.());
  reply(GREETING);
}
