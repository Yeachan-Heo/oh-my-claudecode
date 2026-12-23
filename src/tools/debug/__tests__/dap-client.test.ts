import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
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
});

afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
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
  return readdirSync(tmpdir()).filter((name) => name.startsWith('omc-dap-'));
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
});

describe('DAP client over a socket', () => {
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
});

describe('DAP client when the adapter cannot start', () => {
  it.each(['stdio', 'tcp', 'socket'] as const)(
    'rejects a %s adapter whose working directory does not exist, with the spawn reason',
    async (connectMode) => {
      await expect(
        spawnDapClient({
          name: 'missing-cwd',
          command: process.execPath,
          args: [fakePath],
          cwd: join(work, 'no-such-directory'),
          connectMode,
        }),
      ).rejects.toThrow(/is not running: it did not start \(spawn .+ ENOENT\)/);
    },
  );

  it.each(['stdio', 'tcp', 'socket'] as const)(
    'rejects a %s adapter whose program does not exist, with the spawn reason',
    async (connectMode) => {
      await expect(
        spawnDapClient({
          name: 'missing-program',
          command: join(work, 'no-such-program'),
          args: [fakePath],
          cwd: work,
          connectMode,
        }),
      ).rejects.toThrow(/is not running: it did not start \(spawn .+ ENOENT\)/);
    },
  );
});
