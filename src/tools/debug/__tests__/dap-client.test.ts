import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DapTimeoutError, spawnDapClient, type DapClient } from '../dap-client.js';
import { FAKE_ADAPTER } from './fake-dap-adapter.js';

let work: string;
let fakePath: string;
const clients: DapClient[] = [];

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'omc-dap-client-'));
  fakePath = join(work, 'fake-adapter.mjs');
  writeFileSync(fakePath, FAKE_ADAPTER);
});

afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

async function startFake(onEvent?: (event: { event: string; body: unknown }) => void): Promise<DapClient> {
  const client = await spawnDapClient(
    { name: 'fake', command: process.execPath, args: [fakePath], cwd: work, connectMode: 'stdio' },
    { onEvent },
  );
  clients.push(client);
  return client;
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
    const silent = await spawnDapClient({
      name: 'silent',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: work,
      connectMode: 'stdio',
    });
    clients.push(silent);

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
});
