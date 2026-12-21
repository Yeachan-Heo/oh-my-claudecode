import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Notification } from '@modelcontextprotocol/sdk/types.js';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CHANNEL_CONTENT_MAX_BYTES,
  createChannelServer,
  deliverChannelInbox,
  runChannelServer,
} from '../channel-server.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the channel notification');
    await sleep(10);
  }
}

describe('omc-channel server', () => {
  let dir: string;
  let inbox: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-channel-'));
    inbox = join(dir, 'channel-inbox');
    mkdirSync(inbox, { mode: 0o700 });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function connect() {
    const server = createChannelServer();
    const client = new Client({ name: 'channel-test', version: '1.0.0' });
    const received: Notification[] = [];
    client.fallbackNotificationHandler = async (notification) => {
      received.push(notification);
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return { server, client, received };
  }

  it('declares the claude/channel capability with instructions under 600 bytes', async () => {
    const { client } = await connect();
    expect(client.getServerCapabilities()?.experimental).toEqual({ 'claude/channel': {} });
    expect(Buffer.byteLength(client.getInstructions() ?? '')).toBeGreaterThan(0);
    expect(Buffer.byteLength(client.getInstructions() ?? '')).toBeLessThanOrEqual(600);
  });

  it('emits an inbox entry as a channel notification and moves the file to done/', async () => {
    const { server, received } = await connect();
    writeFileSync(
      join(inbox, 'a.json'),
      JSON.stringify({
        content: 'Make the change: add retry to the request. AI!',
        meta: { kind: 'action', file: 'a.py', line: 3 },
      }),
    );

    await deliverChannelInbox(server, inbox);
    await waitFor(() => received.length === 1);

    expect(received[0].method).toBe('notifications/claude/channel');
    const params = received[0].params as { content: string; meta: Record<string, unknown> };
    expect(params.content).toContain('add retry');
    expect(params.meta).toEqual({ kind: 'action', file: 'a.py', line: 3 });
    expect(existsSync(join(inbox, 'a.json'))).toBe(false);
    expect(readdirSync(join(inbox, 'done'))).toEqual(['a.json']);
  });

  it('does not emit meta keys that contain characters outside letters, digits and underscore', async () => {
    const { server, received } = await connect();
    writeFileSync(
      join(inbox, 'b.json'),
      JSON.stringify({
        content: 'check the retry loop',
        meta: { kind: 'question', 'bad-key': 'x', file: 'b.py', line: 1 },
      }),
    );

    await deliverChannelInbox(server, inbox);
    await waitFor(() => received.length === 1);

    const params = received[0].params as { meta: Record<string, unknown> };
    expect(params.meta).toEqual({ kind: 'question', file: 'b.py', line: 1 });
  });

  it('truncates content to the channel byte limit on a character boundary', async () => {
    const { server, received } = await connect();
    // One ASCII byte first, so the limit falls inside a two-byte character: a cut at the byte limit alone would split it.
    const content = `a${'\u00e9'.repeat(CHANNEL_CONTENT_MAX_BYTES)}`;
    writeFileSync(join(inbox, 'c.json'), JSON.stringify({ content, meta: { kind: 'note', file: 'c.py', line: 2 } }));

    await deliverChannelInbox(server, inbox);
    await waitFor(() => received.length === 1);

    const params = received[0].params as { content: string };
    expect(Buffer.byteLength(params.content)).toBeLessThanOrEqual(CHANNEL_CONTENT_MAX_BYTES);
    expect(params.content).not.toContain('\ufffd');
    // The longest whole-character prefix: 'a' and 999 two-byte characters, 1999 bytes.
    expect(params.content).toBe(`a${'\u00e9'.repeat(999)}`);
  });

  it('sends an entry whose claim was left by a server that is no longer running', async () => {
    const { server, received } = await connect();
    // A pid that has exited: no server owns the claim any more.
    const exited = spawnSync(process.execPath, ['-e', '']).pid as number;
    writeFileSync(
      join(inbox, `stranded.json.${exited}-0123456789ab.claim`),
      JSON.stringify({ content: 'sent after a crash', meta: { kind: 'note' } }),
    );

    await deliverChannelInbox(server, inbox);
    await waitFor(() => received.length === 1);

    expect(readdirSync(join(inbox, 'done'))).toEqual(['stranded.json']);
  });

  it('leaves a claim whose server is still running alone', async () => {
    const { server, received } = await connect();
    writeFileSync(join(inbox, `busy.json.${process.pid}-0123456789ab.claim`), JSON.stringify({ content: 'in flight', meta: { kind: 'note' } }));

    await deliverChannelInbox(server, inbox);
    await sleep(50);

    expect(received).toHaveLength(0);
    expect(existsSync(join(inbox, `busy.json.${process.pid}-0123456789ab.claim`))).toBe(true);
  });

  it('delivers an entry once when two servers poll the same inbox', async () => {
    const { server, received } = await connect();
    writeFileSync(join(inbox, 'shared.json'), JSON.stringify({ content: 'once', meta: { kind: 'action' } }));

    const counts = await Promise.all([deliverChannelInbox(server, inbox), deliverChannelInbox(server, inbox)]);
    await waitFor(() => received.length >= 1);
    await sleep(50);

    expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
    expect(received).toHaveLength(1);
    expect(readdirSync(join(inbox, 'done'))).toEqual(['shared.json']);
  });

  it('leaves an entry in the inbox when its send fails, so the next poll sends it', async () => {
    const failing = { notification: async () => { throw new Error('transport closed'); } } as unknown as Server;
    writeFileSync(join(inbox, 'f.json'), JSON.stringify({ content: 'retry me', meta: { kind: 'note' } }));

    await expect(deliverChannelInbox(failing, inbox)).rejects.toThrow('transport closed');

    expect(existsSync(join(inbox, 'f.json'))).toBe(true);
    expect(existsSync(join(inbox, 'done', 'f.json'))).toBe(false);
  });

  it('moves an unparseable entry to done/ without a notification', async () => {
    const sent: unknown[] = [];
    const recording = { notification: async (n: unknown) => { sent.push(n); } } as unknown as Server;
    writeFileSync(join(inbox, 'bad.json'), 'not json');

    expect(await deliverChannelInbox(recording, inbox)).toBe(0);

    expect(sent).toEqual([]);
    expect(readdirSync(join(inbox, 'done'))).toEqual(['bad.json']);
  });

  it('stops polling the inbox when stdin ends, so an entry written later is left in the inbox', async () => {
    const server = createChannelServer();
    const client = new Client({ name: 'channel-test', version: '1.0.0' });
    const received: Notification[] = [];
    client.fallbackNotificationHandler = async (notification) => {
      received.push(notification);
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const processRef = Object.assign(new EventEmitter(), { stdin: new EventEmitter() });
    const stopped = runChannelServer({
      server,
      transport: serverTransport,
      inboxDir: inbox,
      pollIntervalMs: 10,
      processRef,
    });
    await client.connect(clientTransport);

    writeFileSync(join(inbox, 'a.json'), JSON.stringify({ content: 'first', meta: { kind: 'note' } }));
    await waitFor(() => received.length === 1);

    processRef.stdin.emit('end');
    await expect(stopped).resolves.toBe('stdin end');

    writeFileSync(join(inbox, 'b.json'), JSON.stringify({ content: 'second', meta: { kind: 'note' } }));
    await sleep(50);
    expect(received).toHaveLength(1);
    expect(existsSync(join(inbox, 'b.json'))).toBe(true);
  });

  it('delivers the other entries when a stranded claim cannot be released', async () => {
    const { server, received } = await connect();
    const exited = spawnSync(process.execPath, ['-e', '']).pid as number;
    // The claim is released to stuck.json; a directory of that name makes the rename fail.
    mkdirSync(join(inbox, 'stuck.json'));
    writeFileSync(join(inbox, `stuck.json.${exited}-0123456789ab.claim`), JSON.stringify({ content: 'stranded', meta: { kind: 'note' } }));
    writeFileSync(join(inbox, 'a.json'), JSON.stringify({ content: 'fine', meta: { kind: 'note' } }));

    await deliverChannelInbox(server, inbox).catch(() => undefined);

    expect(received).toHaveLength(1);
    expect(readdirSync(join(inbox, 'done'))).toEqual(['a.json']);
  });

  it('lets a send in flight finish before the server stops, so its entry ends in done/', async () => {
    const server = createChannelServer();
    let started = false;
    server.notification = async () => {
      started = true;
      await sleep(150);
    };
    const [, serverTransport] = InMemoryTransport.createLinkedPair();
    const processRef = Object.assign(new EventEmitter(), { stdin: new EventEmitter() });
    const stopped = runChannelServer({ server, transport: serverTransport, inboxDir: inbox, pollIntervalMs: 10, processRef });
    writeFileSync(join(inbox, 'a.json'), JSON.stringify({ content: 'in flight', meta: { kind: 'note' } }));
    await waitFor(() => started);

    processRef.stdin.emit('end');
    await expect(stopped).resolves.toBe('stdin end');

    expect(readdirSync(join(inbox, 'done'))).toEqual(['a.json']);
  });

  it('does not let a send that never ends hold the server past the wait limit', async () => {
    const server = createChannelServer();
    let started = false;
    server.notification = () => {
      started = true;
      return new Promise<void>(() => {});
    };
    const [, serverTransport] = InMemoryTransport.createLinkedPair();
    const processRef = Object.assign(new EventEmitter(), { stdin: new EventEmitter() });
    const stopped = runChannelServer({ server, transport: serverTransport, inboxDir: inbox, pollIntervalMs: 10, processRef });
    writeFileSync(join(inbox, 'a.json'), JSON.stringify({ content: 'hangs', meta: { kind: 'note' } }));
    await waitFor(() => started);

    const began = Date.now();
    processRef.stdin.emit('end');
    await expect(stopped).resolves.toBe('stdin end');

    const waited = Date.now() - began;
    expect(waited).toBeGreaterThanOrEqual(1500);
    expect(waited).toBeLessThan(4000);
  }, 10_000);
});
