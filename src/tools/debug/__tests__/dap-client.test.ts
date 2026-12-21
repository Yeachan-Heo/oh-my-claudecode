import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DapTimeoutError,
  PORT_PLACEHOLDER,
  SOCKET_PLACEHOLDER,
  spawnDapClient,
  type ConnectMode,
  type DapClient,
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

// A framed null body followed by a valid event: the null body must not crash the client.
const NULL_THEN_EVENT = String.raw`
process.stdout.write('Content-Length: 4\r\n\r\nnull');
const text = JSON.stringify({ seq: 0, type: 'event', event: 'after-null', body: { ok: true } });
process.stdout.write('Content-Length: ' + Buffer.byteLength(text) + '\r\n\r\n' + text);
setInterval(() => {}, 1000);
`;

// A framed body that is not JSON, followed by a valid event.
const MALFORMED_JSON_THEN_EVENT = String.raw`
const bad = 'not json';
process.stdout.write('Content-Length: ' + bad.length + '\r\n\r\n' + bad);
const text = JSON.stringify({ seq: 0, type: 'event', event: 'after-bad-json', body: { ok: true } });
process.stdout.write('Content-Length: ' + Buffer.byteLength(text) + '\r\n\r\n' + text);
setInterval(() => {}, 1000);
`;

// A parsed body that is 10,000 arrays deep: JSON.parse accepts it, then needs no serializer.
const DEEP_EVENT_THEN_EVENT = String.raw`
const deep = '['.repeat(10000) + 'null' + ']'.repeat(10000);
const deepText = '{"seq":0,"type":"event","event":"deep","body":' + deep + '}';
process.stdout.write('Content-Length: ' + Buffer.byteLength(deepText) + '\r\n\r\n' + deepText);
const text = JSON.stringify({ seq: 0, type: 'event', event: 'after-deep', body: { ok: true } });
process.stdout.write('Content-Length: ' + Buffer.byteLength(text) + '\r\n\r\n' + text);
setInterval(() => {}, 1000);
`;

// Writes many large output-like events and then a done event, with no requests: the queue must bound them by bytes.
const MANY_BIG_EVENTS = String.raw`
const count = Number(process.argv[2]);
const pad = 'x'.repeat(64 * 1024);
function send(event, body) {
  const text = JSON.stringify({ seq: 0, type: 'event', event, body });
  process.stdout.write('Content-Length: ' + Buffer.byteLength(text) + '\r\n\r\n' + text);
}
for (let i = 0; i < count; i++) send('ev', { i, pad });
send('done', {});
setInterval(() => {}, 1000);
`;

// A header block without Content-Length, then a valid event: the bad block is skipped.
const MISSING_LENGTH_THEN_EVENT = String.raw`
process.stdout.write('No-Length: here\r\n\r\n');
const text = JSON.stringify({ seq: 0, type: 'event', event: 'after-missing-length', body: { ok: true } });
process.stdout.write('Content-Length: ' + Buffer.byteLength(text) + '\r\n\r\n' + text);
setInterval(() => {}, 1000);
`;

// An error response whose message is an object that cannot become a string.
const OBJECT_ERROR_MESSAGE = String.raw`
process.stdin.once('data', () => {
  const response = JSON.stringify({ seq: 1, type: 'response', request_seq: 1, command: 'x-bad', success: false, message: { toString: null } });
  process.stdout.write('Content-Length: ' + Buffer.byteLength(response) + '\r\n\r\n' + response);
  const event = JSON.stringify({ seq: 2, type: 'event', event: 'after-bad-error', body: { ok: true } });
  process.stdout.write('Content-Length: ' + Buffer.byteLength(event) + '\r\n\r\n' + event);
});
setInterval(() => {}, 1000);
`;

// A reverse request with a 10,000-deep seq, then a valid event: the malformed request is not answered.
const DEEP_REVERSE_THEN_EVENT = String.raw`
const seq = '['.repeat(10000) + 'null' + ']'.repeat(10000);
const request = '{"seq":' + seq + ',"type":"request","command":"runInTerminal"}';
process.stdout.write('Content-Length: ' + Buffer.byteLength(request) + '\r\n\r\n' + request);
const text = JSON.stringify({ seq: 0, type: 'event', event: 'after-deep-reverse', body: { ok: true } });
process.stdout.write('Content-Length: ' + Buffer.byteLength(text) + '\r\n\r\n' + text);
setInterval(() => {}, 1000);
`;

// On the first request, sends a reverse request and no response, leaving the request pending.
const REVERSE_ON_REQUEST = String.raw`
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
process.stdin.once('data', () => {
  const text = JSON.stringify({ seq: 5, type: 'request', command: 'runInTerminal' });
  process.stdout.write('Content-Length: ' + Buffer.byteLength(text) + '\r\n\r\n' + text);
});
setInterval(() => {}, 1000);
`;

// Writes its pid, then stays silent: a request stays pending with no response.
const SILENT_WITH_PID = String.raw`
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`;

// A socket adapter that ignores SIGTERM and never exits on its own.
const STUBBORN_SOCKET_ADAPTER = String.raw`
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
writeFileSync(process.argv[3], String(process.pid));
const server = createServer((socket) => {
  socket.on('data', () => {});
});
server.listen(process.argv[2]);
`;

let work: string;
let fakePath: string;
const clients: DapClient[] = [];

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'omc-dap-client-'));
  fakePath = join(work, 'fake-adapter.mjs');
  writeFileSync(fakePath, FAKE_ADAPTER);
  writeFileSync(join(work, 'exit-after-request.mjs'), EXIT_AFTER_REQUEST);
  writeFileSync(join(work, 'split-output.mjs'), SPLIT_OUTPUT);
  writeFileSync(join(work, 'many-events.mjs'), MANY_EVENTS);
  writeFileSync(join(work, 'huge-output.mjs'), HUGE_OUTPUT);
  writeFileSync(join(work, 'null-then-event.mjs'), NULL_THEN_EVENT);
  writeFileSync(join(work, 'malformed-then-event.mjs'), MALFORMED_JSON_THEN_EVENT);
  writeFileSync(join(work, 'deep-then-event.mjs'), DEEP_EVENT_THEN_EVENT);
  writeFileSync(join(work, 'missing-length-then-event.mjs'), MISSING_LENGTH_THEN_EVENT);
  writeFileSync(join(work, 'object-error-message.mjs'), OBJECT_ERROR_MESSAGE);
  writeFileSync(join(work, 'deep-reverse-then-event.mjs'), DEEP_REVERSE_THEN_EVENT);
  writeFileSync(join(work, 'reverse-on-request.mjs'), REVERSE_ON_REQUEST);
  writeFileSync(join(work, 'silent-with-pid.mjs'), SILENT_WITH_PID);
  writeFileSync(join(work, 'stubborn-socket.mjs'), STUBBORN_SOCKET_ADAPTER);
  writeFileSync(join(work, 'many-big-events.mjs'), MANY_BIG_EVENTS);
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.dispose()));
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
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
  // Only mkdtemp's own `omc-dap-XXXXXX` names; other tests' work dirs use longer prefixes and run in parallel.
  return readdirSync(tmpdir()).filter((name) => /^omc-dap-[A-Za-z0-9]{6}$/.test(name));
}

/** Whether the process is alive; signal 0 checks existence without sending a signal. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function adapterPid(pidFile: string): number {
  return Number(readFileSync(pidFile, 'utf8'));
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

    await expect(client.request('x-exit', {})).resolves.toEqual({});
  });

  it('rejects a pending request with the exit code and the stderr tail of the adapter', async () => {
    const client = await start(spec('exit-after-request', [join(work, 'exit-after-request.mjs')]));

    await expect(client.request('initialize', {})).rejects.toThrow(/exited \(code 3\).*missing module/);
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

  it('skips a header block without Content-Length and keeps reading the stream', async () => {
    const client = await start(spec('missing-length', [join(work, 'missing-length-then-event.mjs')]));

    const event = await client.waitForEvent(['after-missing-length'], 2_000);

    expect(event.body).toEqual({ ok: true });
    expect(client.isClosed).toBe(false);
  });

  it('rejects an error response with an object message and keeps reading the stream', async () => {
    const client = await start(spec('object-error', [join(work, 'object-error-message.mjs')]));

    await expect(client.request('x-bad', {}, 2_000)).rejects.toThrow('DAP request x-bad failed');
    const event = await client.waitForEvent(['after-bad-error'], 2_000);

    expect(event.body).toEqual({ ok: true });
    expect(client.isClosed).toBe(false);
  });

  it('rejects a request with non-serializable arguments and keeps the client usable', async () => {
    const client = await startFake();
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(client.request('x-circular', circular, 50)).rejects.toThrow(/circular/i);
    await expect(client.request('initialize', {})).resolves.toMatchObject({ supportsConfigurationDoneRequest: true });
  });

  it('closes the client when the reverse response cannot be written, and rejects the pending request', async () => {
    const pidFile = join(work, 'reverse-write.pid');
    const client = await start(spec('reverse-write', [join(work, 'reverse-on-request.mjs'), pidFile]));
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    const pid = Number(readFileSync(pidFile, 'utf8'));

    // Let the request itself through, then make the reverse-response write throw.
    const internals = client as unknown as { write: (message: Record<string, unknown>) => void };
    const original = internals.write.bind(client);
    const write = vi.spyOn(internals, 'write');
    write.mockImplementationOnce((message) => original(message));
    write.mockImplementation(() => {
      throw new Error('write failed');
    });

    await expect(client.request('x-go', {}, 5_000)).rejects.toThrow('could not be answered');
    expect(client.isClosed).toBe(true);
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 5_000 });
  });

  it('ignores a reverse request with a deeply nested seq and keeps reading the stream', async () => {
    const client = await start(spec('deep-reverse', [join(work, 'deep-reverse-then-event.mjs')]));

    const event = await client.waitForEvent(['after-deep-reverse'], 2_000);

    expect(event.body).toEqual({ ok: true });
    expect(client.isClosed).toBe(false);
  });

  it('still tears down when the onClose observer throws', async () => {
    const pidFile = join(work, 'throwing-close.pid');
    const client = await spawnDapClient(spec('throwing-close', [join(work, 'silent-with-pid.mjs'), pidFile]), {
      onClose: () => {
        throw new Error('observer failed');
      },
    });
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const pending = client.request('initialize', {}, 5_000);

    (client as unknown as { reader: { emit: (event: string, error: Error) => void } }).reader.emit('error', new Error('boom'));

    await expect(pending).rejects.toThrow('DAP transport failed: boom');
    expect(client.isClosed).toBe(true);
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 5_000 });
  });

  it('rejects pending work on a transport error and stops the adapter', async () => {
    const pidFile = join(work, 'transport-error.pid');
    const client = await start(spec('transport-error', [join(work, 'silent-with-pid.mjs'), pidFile]));
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    const pending = client.request('initialize', {}, 5_000);
    const waiter = client.waitForEvent(['never'], 5_000);

    (client as unknown as { reader: { emit: (event: string, error: Error) => void } }).reader.emit('error', new Error('boom'));

    await expect(pending).rejects.toThrow('DAP transport failed: boom');
    await expect(waiter).rejects.toThrow('DAP transport failed: boom');
    expect(client.isClosed).toBe(true);
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 5_000 });
  });

  it('ignores a framed null message and keeps reading the stream', async () => {
    const client = await start(spec('null-message', [join(work, 'null-then-event.mjs')]));

    const event = await client.waitForEvent(['after-null'], 2_000);

    expect(event.body).toEqual({ ok: true });
    expect(client.isClosed).toBe(false);
  });

  it('skips a malformed JSON frame and keeps reading the stream', async () => {
    const client = await start(spec('malformed-message', [join(work, 'malformed-then-event.mjs')]));

    const event = await client.waitForEvent(['after-bad-json'], 2_000);

    expect(event.body).toEqual({ ok: true });
    expect(client.isClosed).toBe(false);
  });

  it('handles a deeply nested event body without serializing it', async () => {
    const client = await start(spec('deep-message', [join(work, 'deep-then-event.mjs')]));

    const event = await client.waitForEvent(['after-deep'], 2_000);

    expect(event.body).toEqual({ ok: true });
    expect(client.isClosed).toBe(false);
  });

  it('bounds the queued events by bytes, not only by count', async () => {
    const client = await start(spec('big-events', [join(work, 'many-big-events.mjs'), '120']));

    await client.waitForEvent(['done'], 10_000);

    // 120 events of 64 KiB exceed the 4 MiB queue budget, so the oldest are gone well below the 1,000-event limit.
    const first = await client.waitForEvent(['ev'], 1_000);
    expect((first.body as { i: number }).i).toBeGreaterThan(0);
  });

  it('closes the client when the adapter sends more than the buffer cap', async () => {
    const client = await start(spec('huge', [join(work, 'huge-output.mjs')]));
    const realDispose = client.dispose.bind(client);
    // The automatic cleanup's rejection must be contained, not become an unhandled rejection.
    vi.spyOn(client, 'dispose').mockImplementationOnce(() => {
      void realDispose();
      return Promise.reject(new Error('cleanup failed'));
    });

    await vi.waitFor(() => expect(client.isClosed).toBe(true), { timeout: 20_000 });
  });

  it('destroys the adapter stderr pipe on dispose even when a descendant holds it', async () => {
    const pidFile = join(work, 'grandchild.pid');
    const client = await start(spec('grandchild', [fakePath, '--grandchild-pid-file', pidFile]));
    await client.request('initialize', {});
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5_000 });
    const grandchild = Number(readFileSync(pidFile, 'utf8'));

    try {
      await client.dispose();
      const internals = client as unknown as { child: { stderr: { destroyed: boolean } | null } };
      expect(internals.child.stderr?.destroyed).toBe(true);
    } finally {
      try {
        process.kill(grandchild, 'SIGKILL');
      } catch {
        // The grandchild already exited.
      }
    }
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

  it(
    'drains a large startup log before a tcp adapter listens',
    async () => {
      const client = await start(
        spec('fake-tcp-log', [fakePath, '--port', PORT_PLACEHOLDER, '--startup-log-bytes', String(1024 * 1024)], 'tcp'),
      );

      await expect(client.request('initialize', {})).resolves.toMatchObject({ supportsConfigurationDoneRequest: true });
    },
    15_000,
  );

  it(
    'stops the owned adapter when the transport closes before the process exits',
    async () => {
      const pidFile = join(work, 'dropped.pid');
      const client = await start(
        spec('dropped', [fakePath, '--port', PORT_PLACEHOLDER, '--close-connection', '--pid-file', pidFile], 'tcp'),
      );
      await client.request('initialize', {});
      const pid = adapterPid(pidFile);

      await vi.waitFor(() => expect(client.isClosed).toBe(true), { timeout: 5_000 });
      await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 5_000 });
    },
    10_000,
  );

  it(
    'waits for the adapter process and force-kills it when SIGTERM is ignored',
    async () => {
      const pidFile = join(work, 'stubborn.pid');
      const client = await start(
        spec('stubborn', [fakePath, '--port', PORT_PLACEHOLDER, '--ignore-sigterm', '--pid-file', pidFile], 'tcp'),
      );
      await client.request('initialize', {});
      const pid = adapterPid(pidFile);

      await client.dispose();

      expect(isRunning(pid)).toBe(false);
    },
    10_000,
  );

  it(
    'destroys the transport on automatic closure when a descendant holds the socket',
    async () => {
      const pidFile = join(work, 'holder.pid');
      const client = await start(
        spec('handoff', [fakePath, '--port', PORT_PLACEHOLDER, '--hand-off-socket', '--grandchild-pid-file', pidFile], 'tcp'),
      );
      await client.request('initialize', {});
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5_000 });
      const holder = Number(readFileSync(pidFile, 'utf8'));

      try {
        await vi.waitFor(() => expect(client.isClosed).toBe(true), { timeout: 5_000 });
        const internals = client as unknown as { reader: { destroyed: boolean }; writer: { destroyed: boolean } };
        expect(internals.reader.destroyed).toBe(true);
        expect(internals.writer.destroyed).toBe(true);
      } finally {
        try {
          process.kill(holder, 'SIGKILL');
        } catch {
          // The holder already exited.
        }
      }
    },
    10_000,
  );

  it(
    'kills an adapter that never accepts a connection and waits for it to exit',
    async () => {
      const pidFile = join(work, 'never.pid');
      await expect(
        spawnDapClient(
          spec('never', [fakePath, '--port', PORT_PLACEHOLDER, '--never-listen', '--ignore-sigterm', '--pid-file', pidFile], 'tcp'),
        ),
      ).rejects.toThrow('did not accept a connection');

      expect(isRunning(adapterPid(pidFile))).toBe(false);
    },
    20_000,
  );

  it('keeps retrying until an adapter that starts listening late accepts the connection', async () => {
    const client = await start(
      spec('fake-tcp-late', [fakePath, '--port', PORT_PLACEHOLDER, '--listen-after-ms', '300'], 'tcp'),
    );

    await expect(client.request('initialize', {})).resolves.toMatchObject({ supportsConfigurationDoneRequest: true });
  });
});

describe('DAP client over a socket', () => {
  it('sends requests to an adapter on the socket path it was given', async () => {
    const client = await start(spec('fake-socket', [fakePath, '--socket', SOCKET_PLACEHOLDER], 'socket'));

    await expect(client.request('initialize', {})).resolves.toMatchObject({ supportsConfigurationDoneRequest: true });
  });

  it(
    'drains a large startup log before a socket adapter listens',
    async () => {
      const client = await start(
        spec('fake-socket-log', [fakePath, '--socket', SOCKET_PLACEHOLDER, '--startup-log-bytes', String(1024 * 1024)], 'socket'),
      );

      await expect(client.request('initialize', {})).resolves.toMatchObject({ supportsConfigurationDoneRequest: true });
    },
    15_000,
  );

  it('removes the socket directory on dispose', async () => {
    const before = socketDirs();
    const client = await start(spec('fake-socket', [fakePath, '--socket', SOCKET_PLACEHOLDER], 'socket'));
    await client.request('initialize', {});
    const created = socketDirs().filter((name) => !before.includes(name));
    expect(created).toHaveLength(1);

    client.dispose();

    expect(existsSync(join(tmpdir(), created[0]))).toBe(false);
  });

  it(
    'cleans up a socket launch that never listens',
    async () => {
      const before = socketDirs();
      const pidFile = join(work, 'socket-never.pid');
      await expect(
        spawnDapClient(
          spec(
            'socket-never',
            [fakePath, '--socket', SOCKET_PLACEHOLDER, '--never-listen', '--ignore-sigterm', '--pid-file', pidFile],
            'socket',
          ),
        ),
      ).rejects.toThrow('did not accept a connection within');

      expect(isRunning(adapterPid(pidFile))).toBe(false);
      const strip = (names: string[]): string[] => names.filter((name) => name !== basename(work));
      expect(strip(socketDirs())).toEqual(strip(before));
    },
    20_000,
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'waits for the child before propagating a socket-cleanup failure',
    async () => {
      const pidFile = join(work, 'socket-cleanup.pid');
      const client = await start(
        spec(
          'socket-cleanup',
          [join(work, 'stubborn-socket.mjs'), SOCKET_PLACEHOLDER, pidFile],
          'socket',
        ),
      );
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
      const pid = Number(readFileSync(pidFile, 'utf8'));
      expect(isRunning(pid)).toBe(true);

      const realDir = (client as unknown as { socketDir: string }).socketDir;
      const badDir = mkdtempSync(join(tmpdir(), 'omc-bad-'));
      writeFileSync(join(badDir, 'blocker'), 'x');
      chmodSync(badDir, 0o500);
      (client as unknown as { socketDir: string }).socketDir = badDir;
      // The dispose below rejects by design; keep afterEach from awaiting the cached rejection again.
      const index = clients.indexOf(client);
      if (index >= 0) clients.splice(index, 1);

      try {
        const startedAt = Date.now();
        await expect(client.dispose()).rejects.toThrow();
        // The adapter ignores SIGTERM, so the rejection only arrives after the one-second SIGKILL barrier.
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
        expect(isRunning(pid)).toBe(false);
      } finally {
        chmodSync(badDir, 0o700);
        rmSync(badDir, { recursive: true, force: true });
        rmSync(realDir, { recursive: true, force: true });
      }
    },
    20_000,
  );
});
