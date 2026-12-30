// Behaviour of the Firefox hub's Marionette layer: the frame reader, the line handshake, the client the hub uses toward
// Firefox, and the server that stands in for Firefox toward geckodriver. Every socket is on 127.0.0.1 and is closed in
// afterEach. A foreign program that sends HEAD / to a fresh port reaches only its own connection, which must be refused
// without disturbing the other tests.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import net from 'node:net';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserStateDir } from '../../scripts/lib/browser-profiles.mjs';
import { hubPaths, readHubState, readLine, sendLine, writeHubState } from '../../scripts/lib/firefox-hub-protocol.mjs';
import { connectMarionette, createFrameReader, encodeFrame, serveMarionette } from '../../scripts/firefox-hub/marionette.mjs';

const GREETING = '{"applicationType":"gecko","marionetteProtocol":3}';
const SESSION_ID = 'b1b9c54d-cf6e-4d7b-9520-0794f4f22990';
const frame = (text: string) => `${Buffer.byteLength(text)}:${text}`;
const ONE_MIB = 1048576;

let dir: string;
let servers: net.Server[];
let sockets: net.Socket[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'firefox-hub-marionette-'));
  servers = [];
  sockets = [];
});

afterEach(() => {
  for (const socket of sockets) socket.destroy();
  for (const server of servers) server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Starts a server on 127.0.0.1 and resolves with its port. Every accepted socket is tracked so afterEach can close it. */
function listen(onConnection: (socket: net.Socket) => void): Promise<number> {
  return new Promise((ok) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      sockets.push(socket);
      onConnection(socket);
    });
    servers.push(server);
    server.listen(0, '127.0.0.1', () => ok((server.address() as net.AddressInfo).port));
  });
}

function connect(port: number): Promise<net.Socket> {
  return new Promise((ok, bad) => {
    const socket = net.connect(port, '127.0.0.1');
    sockets.push(socket);
    socket.on('error', () => {});
    socket.once('connect', () => ok(socket));
    socket.once('error', bad);
  });
}

/** A port that nothing listens on: a server bound to it and closed again. */
async function freePort(): Promise<number> {
  const port = await listen(() => {});
  await new Promise<void>((ok) => servers[servers.length - 1].close(() => ok()));
  return port;
}

/** Collects bytes until at least `count` have arrived, then resolves with everything received. Rejects after `ms`. */
function readBytes(socket: net.Socket, count: number, ms = 2000): Promise<string> {
  return new Promise((ok, bad) => {
    let got = Buffer.alloc(0);
    const timer = setTimeout(() => {
      socket.off('data', onData);
      bad(new Error(`got ${got.length} of ${count} bytes: ${got.toString('utf8')}`));
    }, ms);
    function onData(chunk: Buffer) {
      got = Buffer.concat([got, chunk]);
      if (got.length >= count) {
        clearTimeout(timer);
        socket.off('data', onData);
        ok(got.toString('utf8'));
      }
    }
    socket.on('data', onData);
  });
}

/** Resolves once the socket is closed. Rejects after `ms`. */
function waitClose(socket: net.Socket, ms = 2000): Promise<void> {
  return new Promise((ok, bad) => {
    if (socket.closed) {
      ok();
      return;
    }
    const timer = setTimeout(() => bad(new Error('socket still open')), ms);
    socket.once('close', () => {
      clearTimeout(timer);
      ok();
    });
  });
}

/** The error that a rejected promise carries. Fails the test if the promise resolves. */
async function rejectionOf(promise: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await promise;
  } catch (error) {
    return error as Error & { code?: string };
  }
  throw new Error('expected a rejection');
}

/** A fake Firefox for serveMarionette: it accepts a session, rejects none unless the test says so, and counts DeleteSession. */
function fakeFirefox(overrides: Partial<Parameters<typeof serveMarionette>[1]> = {}) {
  const calls = { newSession: [] as unknown[], deleteSession: 0 };
  const options = {
    onNewSession: async (params: unknown) => {
      calls.newSession.push(params);
      return { sessionId: SESSION_ID, capabilities: { browserName: 'firefox' } };
    },
    onDeleteSession: async () => {
      calls.deleteSession += 1;
    },
    onClose: () => {},
    ...overrides,
  };
  return { calls, options };
}

async function serveFake(overrides: Partial<Parameters<typeof serveMarionette>[1]> = {}) {
  const fake = fakeFirefox(overrides);
  const port = await listen((socket) => serveMarionette(socket, fake.options));
  const client = await connect(port);
  await readBytes(client, Buffer.byteLength(frame(GREETING)));
  return { fake, client };
}

describe('frame reader', () => {
  function readerOf() {
    const frames: string[] = [];
    const invalid: string[] = [];
    const feed = createFrameReader({ onFrame: (text) => frames.push(text), onInvalid: (reason) => invalid.push(reason) });
    return { feed, frames, invalid };
  }

  it('joins a frame fed one byte at a time, with Polish letters split across chunks', () => {
    const text = JSON.stringify([0, 1, 'WebDriver:NewSession', { name: 'Zażółć gęślą jaźń' }]);
    const { feed, frames, invalid } = readerOf();
    for (const byte of Buffer.from(frame(text))) feed(Buffer.from([byte]));
    expect(frames).toEqual([text]);
    expect(invalid).toEqual([]);
  });

  it('splits two frames that arrive in one chunk', () => {
    const first = '{"a":"ł"}';
    const second = '[1,2,null,{}]';
    const { feed, frames } = readerOf();
    feed(Buffer.concat([encodeFrame({ a: 'ł' }), Buffer.from(frame(second))]));
    expect(frames).toEqual([first, second]);
  });

  it('accepts a frame at the 1 MiB limit', () => {
    const text = 'a'.repeat(ONE_MIB);
    const { feed, frames, invalid } = readerOf();
    feed(Buffer.from(frame(text)));
    expect(frames.length).toBe(1);
    expect(frames[0].length).toBe(ONE_MIB);
    expect(invalid).toEqual([]);
  });

  it('reports a frame over the limit and ignores what follows', () => {
    const { feed, frames, invalid } = readerOf();
    feed(Buffer.from(`${ONE_MIB + 1}:`));
    feed(Buffer.from(frame('{"late":true}')));
    expect(invalid).toEqual(['frame-too-large']);
    expect(frames).toEqual([]);
  });

  it('reports bytes that are not a length, such as an HTTP request', () => {
    const { feed, frames, invalid } = readerOf();
    feed(Buffer.from('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'));
    expect(invalid).toEqual(['bad-length']);
    expect(frames).toEqual([]);
  });

  it('reports a length of more than ten digits before any colon', () => {
    const { feed, invalid } = readerOf();
    feed(Buffer.from('12345678901'));
    expect(invalid).toEqual(['bad-length']);
  });
});

describe('readLine', () => {
  /** Starts readLine on each accepted socket. The no-op catch keeps a rejection from being reported as unhandled. */
  function readLinesOn(options?: { maxBytes?: number; timeoutMs?: number }) {
    const reads: Array<{ socket: net.Socket; line: ReturnType<typeof readLine> }> = [];
    return listen((socket) => {
      const line = readLine(socket, options);
      line.catch(() => {});
      reads.push({ socket, line });
    }).then((listenPort) => ({ listenPort, reads }));
  }

  it('returns the first line and the bytes after it, and pauses the socket', async () => {
    const { reads, listenPort } = await readLinesOn();
    const client = await connect(listenPort);
    client.write('{"op":"ping"}\nleft');
    const { socket, line } = reads[0];
    const { value, rest } = await line;
    expect(value).toEqual({ op: 'ping' });
    expect(rest.toString('utf8')).toBe('left');
    expect(socket.isPaused()).toBe(true);
  });

  it('accepts a line of exactly 4096 bytes', async () => {
    const { reads, listenPort } = await readLinesOn();
    const client = await connect(listenPort);
    const value = 'a'.repeat(4094);
    client.write(`"${value}"\n`);
    const { value: parsed } = await reads[0].line;
    expect(parsed).toBe(value);
  });

  it('closes on a line over 4096 bytes that has a newline', async () => {
    const { reads, listenPort } = await readLinesOn();
    const client = await connect(listenPort);
    client.write(`"${'a'.repeat(4095)}"\n`);
    const error = await rejectionOf(reads[0].line);
    expect(error.message).toBe('line is longer than 4096 bytes');
    await waitClose(client);
  });

  it('closes on 4097 bytes with no newline yet', async () => {
    const { reads, listenPort } = await readLinesOn();
    const client = await connect(listenPort);
    client.write('a'.repeat(4097));
    const error = await rejectionOf(reads[0].line);
    expect(error.message).toBe('line is longer than 4096 bytes');
    await waitClose(client);
  });

  it('rejects and closes when the peer leaves before a line', async () => {
    const { reads, listenPort } = await readLinesOn();
    const client = await connect(listenPort);
    client.destroy();
    const error = await rejectionOf(reads[0].line);
    expect(error.message).toBe('connection closed before a line arrived');
  });

  it('times out and closes when no line arrives', async () => {
    const { reads, listenPort } = await readLinesOn({ timeoutMs: 50 });
    const client = await connect(listenPort);
    const error = await rejectionOf(reads[0].line);
    expect(error.message).toBe('no line within 50 ms');
    await waitClose(client);
  });

  it('sendLine writes the JSON value and a newline', async () => {
    const port = await listen((socket) => sendLine(socket, { ok: true }));
    const client = await connect(port);
    expect(await readBytes(client, Buffer.byteLength('{"ok":true}\n'))).toBe('{"ok":true}\n');
  });
});

describe('serveMarionette', () => {
  it('greets before any command', async () => {
    const port = await listen((socket) => serveMarionette(socket, fakeFirefox().options));
    const client = await connect(port);
    expect(await readBytes(client, Buffer.byteLength(frame(GREETING)))).toBe(frame(GREETING));
  });

  it('answers NewSession with the session from onNewSession, exactly', async () => {
    const { fake, client } = await serveFake();
    client.write(frame('[0,1,"WebDriver:NewSession",{"unhandledPromptBehavior":"ignore"}]'));
    const reply = '[1,1,null,{"sessionId":"b1b9c54d-cf6e-4d7b-9520-0794f4f22990","capabilities":{"browserName":"firefox"}}]';
    expect(await readBytes(client, Buffer.byteLength(frame(reply)))).toBe(frame(reply));
    expect(fake.calls.newSession).toEqual([{ unhandledPromptBehavior: 'ignore' }]);
  });

  it('answers session not created when onNewSession rejects', async () => {
    const { client } = await serveFake({
      onNewSession: async () => {
        throw new Error('Maximum number of active sessions');
      },
    });
    client.write(frame('[0,1,"WebDriver:NewSession",{}]'));
    const reply = '[1,1,{"error":"session not created","message":"Maximum number of active sessions","stacktrace":""},null]';
    expect(await readBytes(client, Buffer.byteLength(frame(reply)))).toBe(frame(reply));
  });

  it('answers DeleteSession with value null and runs onDeleteSession', async () => {
    const { fake, client } = await serveFake();
    client.write(frame('[0,2,"WebDriver:DeleteSession",{}]'));
    const reply = '[1,2,null,{"value":null}]';
    expect(await readBytes(client, Buffer.byteLength(frame(reply)))).toBe(frame(reply));
    expect(fake.calls.deleteSession).toBe(1);
  });

  it('answers an unknown command with unknown command', async () => {
    const { client } = await serveFake();
    client.write(frame('[0,3,"Foo:Bar",{}]'));
    const reply = '[1,3,{"error":"unknown command","message":"Foo:Bar is not supported","stacktrace":""},null]';
    expect(await readBytes(client, Buffer.byteLength(frame(reply)))).toBe(frame(reply));
  });

  it('closes the connection after an HTTP request', async () => {
    const { client } = await serveFake();
    client.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    await waitClose(client);
  });

  it('closes the connection after a frame over the limit', async () => {
    const { client } = await serveFake();
    client.write(`${ONE_MIB + 1}:`);
    await waitClose(client);
  });
});

describe('connectMarionette', () => {
  it('resolves on the greeting alone and reports the close', async () => {
    const port = await listen((socket) => serveMarionette(socket, fakeFirefox().options));
    const marionette = await connectMarionette(port);
    const closed = new Promise<void>((ok) => marionette.onClose(() => ok()));
    marionette.close();
    await closed;
  });

  it('call resolves with the result and rejects with the code and message of the reply', async () => {
    const port = await listen((socket) => serveMarionette(socket, fakeFirefox().options));
    const marionette = await connectMarionette(port);
    const result = (await marionette.call('WebDriver:NewSession', { capabilities: {} })) as { sessionId: string };
    expect(result.sessionId).toBe(SESSION_ID);
    const error = await rejectionOf(marionette.call('Foo:Bar', {}));
    expect(error.code).toBe('unknown command');
    expect(error.message).toBe('Foo:Bar is not supported');
    marionette.close();
  });

  it('rejects with REFUSED when nothing listens', async () => {
    const port = await freePort();
    const error = await rejectionOf(connectMarionette(port));
    expect(error.code).toBe('REFUSED');
  });

  it('rejects with BUSY when the peer closes before the greeting', async () => {
    const port = await listen((socket) => socket.destroy());
    const error = await rejectionOf(connectMarionette(port));
    expect(error.code).toBe('BUSY');
  });

  it('rejects with INVALID on a greeting from something else', async () => {
    const port = await listen((socket) => socket.write(frame('{"applicationType":"other","marionetteProtocol":3}')));
    const error = await rejectionOf(connectMarionette(port));
    expect(error.code).toBe('INVALID');
  });

  it('rejects with INVALID on bytes that are not frames', async () => {
    const port = await listen((socket) => socket.write('HTTP/1.1 200 OK\r\n\r\n'));
    const error = await rejectionOf(connectMarionette(port));
    expect(error.code).toBe('INVALID');
  });

  it('rejects with TIMEOUT when the greeting never comes', async () => {
    const port = await listen(() => {});
    const error = await rejectionOf(connectMarionette(port, { timeoutMs: 100 }));
    expect(error.code).toBe('TIMEOUT');
  });
});

describe('state files', () => {
  it('hubPaths keeps the three files in the browser state directory', () => {
    const stateDir = browserStateDir();
    const paths = hubPaths('work');
    expect(paths.state).toBe(join(stateDir, 'work.firefox.json'));
    expect(paths.lock).toBe(join(stateDir, 'work.firefox.lock'));
    expect(paths.log).toBe(join(stateDir, 'work.firefox-hub.log'));
  });

  it('writeHubState writes and readHubState reads it back', () => {
    const path = join(dir, 'work.firefox.json');
    const value = { protocol: 1, pid: 123, start: 'Mon Dec 29 17:20:00 2026', port: 4567, token: 'ab'.repeat(32) };
    writeHubState(path, value);
    // Windows has no POSIX mode bits, so the 0600 check runs only where they exist.
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(readHubState(path))).toBe(JSON.stringify(value));
  });

  it('readHubState returns null for a missing file, bad JSON or a wrong field type', () => {
    const path = join(dir, 'state.json');
    expect(readHubState(path)).toBe(null);
    writeFileSync(path, '{nope');
    expect(readHubState(path)).toBe(null);
    writeFileSync(path, JSON.stringify({ protocol: '1', pid: 123, start: 'x', port: 4567, token: 't' }));
    expect(readHubState(path)).toBe(null);
    writeFileSync(path, JSON.stringify({ protocol: 1, pid: 123, start: 5, port: 4567, token: 't' }));
    expect(readHubState(path)).toBe(null);
  });
});
