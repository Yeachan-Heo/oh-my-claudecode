import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import type { Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DapClient,
  DapTimeoutError,
  PORT_PLACEHOLDER,
  SOCKET_PLACEHOLDER,
  adapterInvocation,
  connectWithRetry,
  spawnDapClient,
  type ConnectMode,
  type DapEvent,
  type DapSpawnSpec,
} from '../dap-client.js';
import { FAKE_ADAPTER } from './fake-dap-adapter.js';

// Small adapters written for one test each. They speak raw bytes, so the framing can be split where a test needs it.
const EXIT_AFTER_REQUEST = String.raw`
process.stdin.once('data', () => {
  process.stderr.write('adapter failed: missing module');
  process.exit(3);
});
`;

// One message whose header and body are cut inside the header and inside a 4-byte UTF-8 character.
const SPLIT_OUTPUT = String.raw`
const body = Buffer.from(JSON.stringify({ seq: 1, type: 'event', event: 'output', body: { output: 'zażółć 😀' } }), 'utf8');
const header = Buffer.from('Content-Length: ' + body.length + '\r\n\r\n', 'utf8');
const message = Buffer.concat([header, body]);
const emojiAt = header.length + body.indexOf(Buffer.from('😀', 'utf8'));
process.stdout.write(message.subarray(0, 5));
setTimeout(() => {
  process.stdout.write(message.subarray(5, emojiAt + 2));
  setTimeout(() => process.stdout.write(message.subarray(emojiAt + 2)), 20);
}, 20);
setInterval(() => {}, 1000);
`;

// Writes argv[2] events named ev with their index, then one done event. Keeps running, so the test ends it.
const MANY_EVENTS = String.raw`
const count = Number(process.argv[2]);
function send(event, body) {
  const text = JSON.stringify({ seq: 0, type: 'event', event, body });
  process.stdout.write('Content-Length: ' + Buffer.byteLength(text) + '\r\n\r\n' + text);
}
for (let i = 0; i < count; i++) send('ev', { i });
send('done', {});
setInterval(() => {}, 1000);
`;

// Announces a body far larger than the client keeps, then streams past the cap.
const HUGE_OUTPUT = String.raw`
process.stdout.write('Content-Length: 1000000000\r\n\r\n');
const chunk = Buffer.alloc(1024 * 1024, 'x');
for (let i = 0; i < 60; i++) process.stdout.write(chunk);
setInterval(() => {}, 1000);
`;

let work: string;
let fakePath: string;
let dapTmp: string;
let savedTmpdir: string | undefined;
const clients: DapClient[] = [];

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'omc-dap-client-'));
  fakePath = join(work, 'fake-adapter.mjs');
  writeFileSync(fakePath, FAKE_ADAPTER);
  writeFileSync(join(work, 'exit-after-request.mjs'), EXIT_AFTER_REQUEST);
  writeFileSync(join(work, 'split-output.mjs'), SPLIT_OUTPUT);
  writeFileSync(join(work, 'many-events.mjs'), MANY_EVENTS);
  writeFileSync(join(work, 'huge-output.mjs'), HUGE_OUTPUT);
  // Keep the socket directories of this file alone in their own tmpdir, so a parallel test cannot look like a leak.
  dapTmp = mkdtempSync(join(tmpdir(), 'omc-dap-test-'));
  savedTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = dapTmp;
});

afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
});

afterAll(() => {
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  rmSync(work, { recursive: true, force: true });
  rmSync(dapTmp, { recursive: true, force: true });
});

function spec(name: string, args: string[], connectMode: ConnectMode = 'stdio'): DapSpawnSpec {
  return { name, command: process.execPath, args, cwd: work, connectMode };
}

async function start(dapSpec: DapSpawnSpec, onEvent?: (event: DapEvent) => void): Promise<DapClient> {
  const client = await spawnDapClient(dapSpec, { onEvent });
  clients.push(client);
  return client;
}

function startFake(onEvent?: (event: DapEvent) => void): Promise<DapClient> {
  return start(spec('fake', [fakePath]), onEvent);
}

function socketDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith('omc-dap-'));
}

/** True when the pid is gone or is a zombie that this container's init has not reaped yet. */
function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  if (process.platform !== 'linux') return false;
  try {
    return /^\d+ \(.*\) Z /s.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}

describe('DAP client over stdio', () => {
  it('sends a request and resolves with the response body', async () => {
    const client = await startFake();

    const body = (await client.request('initialize', { adapterID: 'omc' })) as { supportsConfigurationDoneRequest?: boolean };

    expect(body.supportsConfigurationDoneRequest).toBe(true);
  });

  it('delivers an event to the handler and to a later waiter', async () => {
    const seen: string[] = [];
    const client = await startFake((event) => seen.push(event.event));

    await client.request('initialize', { adapterID: 'omc' });
    const event = await client.waitForEvent(['initialized'], 2_000);

    expect(event.event).toBe('initialized');
    expect(seen).toContain('initialized');
  });

  it('rejects a request that gets no response with DapTimeoutError', async () => {
    const silent = await start(spec('silent', ['-e', 'setInterval(() => {}, 1000)']));

    await expect(silent.request('initialize', {}, 50)).rejects.toBeInstanceOf(DapTimeoutError);
  });

  it('ignores a response that arrives after its request timed out', async () => {
    const client = await startFake();

    await expect(client.request('x-delayed', {}, 20)).rejects.toBeInstanceOf(DapTimeoutError);
    // The adapter emits this after it writes the late response, so the next request proves the late frame was handled.
    await expect(client.waitForEvent(['delayed-answered'], 2_000)).resolves.toMatchObject({ event: 'delayed-answered' });
    await expect(client.request('initialize', {})).resolves.toMatchObject({ supportsConfigurationDoneRequest: true });
  });

  it('rejects an error response with the message the adapter sent', async () => {
    const client = await startFake();

    await expect(client.request('no-such-command', {})).rejects.toThrow('unsupported request no-such-command');
  });

  it('rejects a waiter with DapTimeoutError when the named event does not come', async () => {
    const client = await startFake();

    await expect(client.waitForEvent(['stopped'], 50)).rejects.toBeInstanceOf(DapTimeoutError);
  });

  it('answers a reverse request it does not support with success false', async () => {
    const client = await startFake();

    await client.request('x-reverse', {});
    const event = await client.waitForEvent(['reverse-answered'], 2_000);

    expect(event.body).toEqual({ success: false });
  });

  it('does not drop a response that the adapter wrote just before it exited', async () => {
    const client = await startFake();

    await expect(client.request('x-exit')).resolves.toEqual({});
  });

  it('skips a framed JSON null and keeps the connection alive', async () => {
    const client = await startFake();

    await expect(client.request('x-invalid-frame')).resolves.toEqual({});
    expect(client.isClosed).toBe(false);
  });

  it('skips a malformed JSON frame and keeps the connection alive', async () => {
    const client = await startFake();

    await expect(client.request('x-invalid-json')).resolves.toEqual({});
    expect(client.isClosed).toBe(false);
  });

  it('skips a header without Content-Length and keeps the connection alive', async () => {
    const client = await startFake();

    await expect(client.request('x-invalid-header')).resolves.toEqual({});
    expect(client.isClosed).toBe(false);
  });

  it('rejects a pending request with the exit code and the stderr tail of the adapter', async () => {
    const client = await start(spec('exit-after-request', [join(work, 'exit-after-request.mjs')]));

    await expect(client.request('initialize', {})).rejects.toThrow(/exited \(code 3\).*missing module/);
  });

  it('reports a stdio adapter that could not start', async () => {
    const client = await spawnDapClient({ name: 'unstartable', command: work, args: [], cwd: work, connectMode: 'stdio' });
    clients.push(client);

    await expect(client.request('initialize', {})).rejects.toThrow(/could not start/);
    expect(client.isClosed).toBe(true);
  });

  it('closes a connection when the adapter exits but a descendant keeps stdout open', async () => {
    const orphanPidFile = join(work, 'orphan.pid');
    const client = await start(
      spec('orphan', [fakePath, '--orphan-stdout-ms', '5000', '--orphan-pid-file', orphanPidFile]),
    );

    await expect(client.request('initialize', {})).rejects.toThrow(/exited \(code 0\)/);
    expect(client.isClosed).toBe(true);
    await vi.waitFor(() => expect(existsSync(orphanPidFile)).toBe(true), { timeout: 2_000 });
    const orphanPid = Number(readFileSync(orphanPidFile, 'utf8'));

    client.dispose();

    await vi.waitFor(() => expect(processGone(orphanPid)).toBe(true), { timeout: 2_000 });
  });

  it('keeps delivering events when the handler throws', async () => {
    const client = await startFake((event) => {
      if (event.event === 'initialized') throw new Error('handler failed');
    });

    await client.request('initialize', {});
    const event = await client.waitForEvent(['initialized'], 2_000);

    expect(event.event).toBe('initialized');
  });

  it('reassembles a message split across chunks, inside the header and inside a multi-byte character', async () => {
    const client = await start(spec('split', [join(work, 'split-output.mjs')]));

    const event = await client.waitForEvent(['output'], 2_000);

    expect(event.body).toEqual({ output: 'zażółć 😀' });
  });

  it('drops the oldest queued events past the cap', async () => {
    let done = false;
    const client = await start(spec('many', [join(work, 'many-events.mjs'), '1001']), (event) => {
      if (event.event === 'done') done = true;
    });
    await vi.waitFor(() => expect(done).toBe(true), { timeout: 5_000 });

    // 1001 events and a done event are queued; the cap of 1000 drops the first two.
    const first = await client.waitForEvent(['ev'], 1_000);

    expect(first.body).toEqual({ i: 2 });
  });

  it('discardEvents removes the queued events with the given names only', async () => {
    let done = false;
    const client = await start(spec('discard', [join(work, 'many-events.mjs'), '2']), (event) => {
      if (event.event === 'done') done = true;
    });
    await vi.waitFor(() => expect(done).toBe(true), { timeout: 5_000 });

    client.discardEvents(['ev']);

    await expect(client.waitForEvent(['ev'], 50)).rejects.toBeInstanceOf(DapTimeoutError);
    await expect(client.waitForEvent(['done'], 1_000)).resolves.toMatchObject({ event: 'done' });
  });

  it('closes the client when the adapter sends more than the buffer cap', async () => {
    const client = await start(spec('huge', [join(work, 'huge-output.mjs')]));

    await vi.waitFor(() => expect(client.isClosed).toBe(true), { timeout: 20_000 });
  });

  it('dispose can be called twice, and rejects a waiter that is still pending', async () => {
    const client = await startFake();
    const pending = client.waitForEvent(['never'], 5_000);

    client.dispose();
    client.dispose();

    await expect(pending).rejects.toThrow('was disposed');
    expect(client.isClosed).toBe(true);
  });
});

describe('DAP client transport errors', () => {
  it('closes and rejects pending work when the reader errors', async () => {
    const reader = new PassThrough();
    const writer = new PassThrough();
    const child = new EventEmitter() as unknown as ChildProcess;
    const client = new DapClient('erroring', reader, writer, child, null, {});
    const pending = client.request('initialize', {}, 5_000);
    const waiting = client.waitForEvent(['never'], 5_000);

    reader.emit('error', new Error('connection reset'));

    await expect(pending).rejects.toThrow('DAP transport failed: connection reset');
    await expect(waiting).rejects.toThrow('DAP transport failed: connection reset');
    expect(client.isClosed).toBe(true);
  });
});

describe('starting an adapter command', () => {
  // Switches process.platform for one call. adapterInvocation reads the platform at call time.
  function asPlatform<T>(platform: string, run: () => T): T {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      return run();
    } finally {
      if (original) Object.defineProperty(process, 'platform', original);
    }
  }

  it('starts a command directly off Windows, even one with a .cmd name', () => {
    const invocation = asPlatform('linux', () => adapterInvocation('/tools/fake.cmd', ['--port', '1']));

    expect(invocation).toEqual({ command: '/tools/fake.cmd', args: ['--port', '1'], windowsVerbatimArguments: false });
  });

  it('starts a Windows .exe directly', () => {
    const invocation = asPlatform('win32', () => adapterInvocation('C:\\tools\\fake.exe', ['--port', '1']));

    expect(invocation).toEqual({
      command: 'C:\\tools\\fake.exe',
      args: ['--port', '1'],
      windowsVerbatimArguments: false,
    });
  });

  it('starts a Windows .cmd or .bat through cmd.exe with its values quoted', () => {
    const savedComspec = process.env.ComSpec;
    process.env.ComSpec = 'C:\\Windows\\System32\\cmd.exe';
    try {
      expect(asPlatform('win32', () => adapterInvocation('C:\\tools\\fake.cmd', ['--port', '1']))).toEqual({
        command: 'C:\\Windows\\System32\\cmd.exe',
        args: ['/d', '/v:off', '/s', '/c', '"C:\\tools\\fake.cmd --port 1"'],
        windowsVerbatimArguments: true,
      });
      expect(
        asPlatform('win32', () =>
          adapterInvocation('C:\\Program Files\\fake.bat', ['--x', 'a b', '100%']),
        ).args,
      ).toEqual(['/d', '/v:off', '/s', '/c', '""C:\\Program Files\\fake.bat" --x "a b" "100%%""']);
    } finally {
      if (savedComspec === undefined) delete process.env.ComSpec;
      else process.env.ComSpec = savedComspec;
    }
  });
});

describe('DAP client over tcp', () => {
  it('reports an adapter that cannot be started as not running', async () => {
    await expect(
      spawnDapClient({
        name: 'fake-tcp',
        command: process.execPath,
        args: [fakePath],
        cwd: join(work, 'no-such-directory'),
        connectMode: 'tcp',
      }),
    ).rejects.toThrow('is not running');
  });

  it('sends requests to an adapter on the port it was given', async () => {
    const client = await start(spec('fake-tcp', [fakePath, '--port', PORT_PLACEHOLDER], 'tcp'));

    const body = (await client.request('initialize', {})) as { supportsConfigurationDoneRequest?: boolean };

    expect(body.supportsConfigurationDoneRequest).toBe(true);
  });

  it('keeps retrying until an adapter that starts listening late accepts the connection', async () => {
    const client = await start(
      spec('fake-tcp-late', [fakePath, '--port', PORT_PLACEHOLDER, '--listen-after-ms', '300'], 'tcp'),
    );

    await expect(client.request('initialize', {})).resolves.toMatchObject({ supportsConfigurationDoneRequest: true });
  });

  it('drains adapter output before waiting for the adapter to listen', async () => {
    const client = await start(
      spec(
        'fake-tcp-logging',
        [fakePath, '--port', PORT_PLACEHOLDER, '--pre-connect-log-bytes', String(1024 * 1024)],
        'tcp',
      ),
    );

    await expect(client.request('initialize', {})).resolves.toMatchObject({ supportsConfigurationDoneRequest: true });
  });
});

describe.skipIf(process.platform === 'win32')('DAP client over a socket', () => {
  it('sends requests to an adapter on the socket path it was given', async () => {
    const client = await start(spec('fake-socket', [fakePath, '--socket', SOCKET_PLACEHOLDER], 'socket'));

    await expect(client.request('initialize', {})).resolves.toMatchObject({ supportsConfigurationDoneRequest: true });
  });

  it('removes the socket directory on dispose', async () => {
    const before = socketDirs();
    const client = await start(spec('fake-socket', [fakePath, '--socket', SOCKET_PLACEHOLDER], 'socket'));
    await client.request('initialize', {});
    const created = socketDirs().filter((name) => !before.includes(name));
    expect(created).toHaveLength(1);

    client.dispose();

    expect(existsSync(join(tmpdir(), created[0]))).toBe(false);
  });

  it('rejects an adapter that cannot start and removes its temporary directory', async () => {
    const before = socketDirs();

    await expect(
      spawnDapClient({
        name: 'fake-socket-missing-cwd',
        command: process.execPath,
        args: [fakePath, '--socket', SOCKET_PLACEHOLDER],
        cwd: join(work, 'no-such-directory'),
        connectMode: 'socket',
      }),
    ).rejects.toThrow('is not running');

    expect(socketDirs().filter((name) => !before.includes(name))).toEqual([]);
  });

  it('removes the temporary directory when spawn throws synchronously', async () => {
    const before = socketDirs();

    await expect(
      spawnDapClient({
        name: 'fake-socket-bad-arg',
        command: process.execPath,
        args: [fakePath, '--socket', SOCKET_PLACEHOLDER, 'bad\0arg'],
        cwd: work,
        connectMode: 'socket',
      }),
    ).rejects.toThrow();

    expect(socketDirs().filter((name) => !before.includes(name))).toEqual([]);
  });

  it('bounds a stalled connection attempt by the startup deadline', async () => {
    let destroyed = 0;
    const stalled = {
      once: () => undefined,
      off: () => undefined,
      destroy: () => {
        destroyed++;
      },
    } as unknown as Socket;
    const child = { pid: 123, exitCode: null, signalCode: null } as unknown as ChildProcess;

    await expect(connectWithRetry(() => stalled, child, 'stalled', 50)).rejects.toThrow(
      'did not accept a connection within 50ms',
    );
    expect(destroyed).toBeGreaterThan(0);
  });

  it('rejects an adapter that exits before listening and removes its temporary directory', async () => {
    const before = socketDirs();

    await expect(
      spawnDapClient({
        name: 'fake-socket-exit',
        command: process.execPath,
        args: [fakePath, '--socket', SOCKET_PLACEHOLDER, '--exit-before-listen-ms', '100'],
        cwd: work,
        connectMode: 'socket',
      }),
    ).rejects.toThrow('is not running');

    expect(socketDirs().filter((name) => !before.includes(name))).toEqual([]);
  });

  it('kills an adapter that never listens and removes its temporary directory', async () => {
    const before = socketDirs();
    const pidFile = join(work, 'never-listening.pid');

    await expect(
      spawnDapClient({
        name: 'fake-socket-stuck',
        command: process.execPath,
        args: [fakePath, '--socket', SOCKET_PLACEHOLDER, '--hang-before-listen', '--pid-file', pidFile],
        cwd: work,
        connectMode: 'socket',
      }),
    ).rejects.toThrow('did not accept a connection within');

    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
    expect(socketDirs().filter((name) => !before.includes(name))).toEqual([]);
  });
});
