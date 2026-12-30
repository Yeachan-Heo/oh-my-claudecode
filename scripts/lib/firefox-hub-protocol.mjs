// Shared constants and helpers for the Firefox hub: the state files kept per profile, the single-line handshake that a
// launcher sends to the hub, and the state file format. The hub itself lives in scripts/firefox-hub/.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { browserStateDir } from './browser-profiles.mjs';

export const HUB_PROTOCOL = 1;
export const FIREFOX_PROFILE_DIR = 'firefox_mcp_profile';

/** The state, lock and log files of the hub for one profile, all in the browser state directory. */
export function hubPaths(profileName) {
  const dir = browserStateDir();
  return {
    state: join(dir, `${profileName}.firefox.json`),
    lock: join(dir, `${profileName}.firefox.lock`),
    log: join(dir, `${profileName}.firefox-hub.log`),
  };
}

/** The saved state, or null when the file is missing, is not JSON, or has a field of the wrong type. */
export function readHubState(path) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  const valid =
    parsed !== null &&
    typeof parsed === 'object' &&
    Number.isInteger(parsed.protocol) &&
    Number.isInteger(parsed.pid) &&
    typeof parsed.start === 'string' &&
    Number.isInteger(parsed.port) &&
    typeof parsed.token === 'string';
  return valid ? parsed : null;
}

/** Writes the state through a temporary file with mode 0600, then renames it over the old one. */
export function writeHubState(path, state) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
  renameSync(temp, path);
}

/** Sends one line of JSON, ending with a newline. */
export function sendLine(socket, value) {
  socket.write(`${JSON.stringify(value)}\n`);
}

/**
 * Reads the first newline-terminated JSON line from a socket. The line may hold at most `maxBytes` bytes before the newline.
 * Resolves with the parsed value and the bytes that came after the newline. The socket is paused after the line, so the
 * caller decides what happens to those bytes. A too long line, a closed or failed socket, a line that is not JSON, or a
 * timeout rejects and destroys the socket.
 */
export function readLine(socket, { maxBytes = 4096, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => fail(new Error(`no line within ${timeoutMs} ms`)), timeoutMs);

    function stop() {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', fail);
      socket.off('close', onClose);
    }
    function fail(error) {
      stop();
      socket.destroy();
      reject(error);
    }
    function onClose() {
      fail(new Error('connection closed before a line arrived'));
    }
    function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end < 0 ? buffer.length > maxBytes : end > maxBytes) {
        fail(new Error(`line is longer than ${maxBytes} bytes`));
        return;
      }
      if (end < 0) return;
      let value;
      try {
        value = JSON.parse(buffer.subarray(0, end).toString('utf8'));
      } catch {
        fail(new Error('line is not JSON'));
        return;
      }
      stop();
      socket.pause();
      resolve({ value, rest: buffer.subarray(end + 1) });
    }

    socket.on('data', onData);
    socket.on('error', fail);
    socket.on('close', onClose);
  });
}
