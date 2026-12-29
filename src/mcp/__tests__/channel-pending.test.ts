import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Notification } from '@modelcontextprotocol/sdk/types.js';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PendingChannelStore } from '../channel-pending.js';
import { createChannelServer } from '../channel-server.js';
import {
  planChannelSources,
  runChannelSources,
  sourceInstructions,
  startChannelSources,
} from '../channel-runtime.js';
import { registerChannelSource } from '../channel-sources.js';

// The factory emits one event only in the session where emitOnStart is set. Later sessions replay it from the pending file.
let emitOnStart = false;
// Set by the wiring source: how often it started and whether its signal was aborted.
let wiringStarts = 0;
let wiringEnded = false;

beforeAll(() => {
  registerChannelSource(
    'durable-fake',
    (ctx) => {
      if (emitOnStart) void ctx.emit({ content: 'deploy finished', eventId: 'e1' });
    },
    { durable: true, singleton: true, trusted: true },
  );
  registerChannelSource(
    'wiring-fake',
    (ctx) =>
      new Promise<void>((resolve) => {
        wiringStarts += 1;
        void ctx.emit({ content: 'wired' });
        ctx.signal.addEventListener(
          'abort',
          () => {
            wiringEnded = true;
            resolve();
          },
          { once: true },
        );
      }),
    { trusted: true },
  );
  // Emits the same event id twice: the second emit must not send it again while the first one is pending.
  registerChannelSource(
    'durable-repeat',
    async (ctx) => {
      await ctx.emit({ content: 'deploy finished', eventId: 'e1' });
      await ctx.emit({ content: 'deploy finished', eventId: 'e1' });
    },
    { durable: true, singleton: true, trusted: true },
  );
});

describe('PendingChannelStore', () => {
  it('keeps one pending entry per event id: a repeated append is refused and nothing is redelivered twice', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-pending-dedupe-'));
    try {
      const store = new PendingChannelStore(dir);
      const event = { eventId: 'durable-fake:e1', content: 'deploy finished', meta: { kind: 'note' } };
      expect(store.append(event)).toBe(true);
      expect(store.append(event)).toBe(false);
      expect(store.takeForRedelivery().map((row) => row.eventId)).toEqual(['durable-fake:e1']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PendingChannelStore.deliver', () => {
  const event = { eventId: 'msgraph:lc-1:run-a:1', content: 'reminder', meta: { kind: 'note' } };

  it('sends an id once: a repeat after a sent event is not sent, a repeat after a failed send is', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-pending-deliver-'));
    try {
      const store = new PendingChannelStore(dir);
      const failing = vi.fn(async () => {
        throw new Error('transport down');
      });
      await expect(store.deliver(event, failing)).rejects.toThrow('transport down');
      const send = vi.fn(async () => {});
      await store.deliver(event, send);
      expect(send).toHaveBeenCalledTimes(1);
      await store.deliver(event, send);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('after a restart, an unacknowledged event is sent again once, and a reminder with a new run id is a new delivery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-pending-restart-'));
    try {
      await new PendingChannelStore(dir).deliver(event, async () => {});
      // The next start: the event of the earlier run is still pending and is redelivered through deliver.
      const after = new PendingChannelStore(dir);
      const [row] = after.takeForRedelivery();
      expect(row.eventId).toBe(event.eventId);
      const redelivered = vi.fn(async () => {});
      await after.deliver({ eventId: row.eventId, content: row.content, meta: row.meta }, redelivered);
      expect(redelivered).toHaveBeenCalledTimes(1);
      // A reminder of this run has its own id, so the pending entry of the earlier run does not swallow it.
      const fresh = vi.fn(async () => {});
      await after.deliver({ ...event, eventId: 'msgraph:lc-1:run-b:1' }, fresh);
      expect(fresh).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the channel notification');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** One server process: plan, connect a client, start the sources. */
async function session(omcRoot: string, emit: boolean) {
  emitOnStart = emit;
  const plan = planChannelSources(['durable-fake'], { omcRoot });
  const server = createChannelServer(sourceInstructions(plan));
  const client = new Client({ name: 'channel-test', version: '1.0.0' });
  const received: Notification[] = [];
  client.fallbackNotificationHandler = async (notification) => {
    received.push(notification);
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const runtime = startChannelSources(server, plan, { allowedSenders: new Set() });
  return { client, received, runtime };
}

function metaOf(notification: Notification): Record<string, unknown> {
  return (notification.params as { meta: Record<string, unknown> }).meta;
}

describe('durable channel source', () => {
  let omcRoot: string;
  let pendingDir: string;

  beforeEach(() => {
    omcRoot = mkdtempSync(join(tmpdir(), 'omc-channel-pending-'));
    pendingDir = join(omcRoot, 'state', 'channel', 'durable-fake');
  });

  afterEach(() => {
    rmSync(omcRoot, { recursive: true, force: true });
  });

  it('replays an unacknowledged event with redelivery=1, and sends nothing after channel_ack', async () => {
    const first = await session(omcRoot, true);
    await waitFor(() => first.received.length === 1);
    expect(metaOf(first.received[0])).toEqual({ event_id: 'durable-fake:e1' });
    expect(readFileSync(join(pendingDir, 'pending.jsonl'), 'utf8')).toContain('"eventId":"durable-fake:e1"');
    await first.runtime.close();

    const second = await session(omcRoot, false);
    await waitFor(() => second.received.length === 1);
    expect(metaOf(second.received[0])).toEqual({ event_id: 'durable-fake:e1', redelivery: '1' });
    expect(second.client.getInstructions()).toContain('channel_ack');

    const ack = await second.client.callTool({ name: 'channel_ack', arguments: { event_id: 'durable-fake:e1' } });
    expect((ack.content as { text: string }[])[0].text).toBe('acknowledged');
    await second.runtime.close();

    const third = await session(omcRoot, false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(third.received).toHaveLength(0);
    await third.runtime.close();
  });

  it('moves an event that was redelivered three times to dead.jsonl instead of sending it again', async () => {
    const first = await session(omcRoot, true);
    await waitFor(() => first.received.length === 1);
    await first.runtime.close();

    for (let restart = 1; restart <= 3; restart += 1) {
      const next = await session(omcRoot, false);
      await waitFor(() => next.received.length === 1);
      expect(metaOf(next.received[0])).toEqual({ event_id: 'durable-fake:e1', redelivery: String(restart) });
      await next.runtime.close();
    }

    const last = await session(omcRoot, false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(last.received).toHaveLength(0);
    expect(readFileSync(join(pendingDir, 'pending.jsonl'), 'utf8')).toBe('');
    expect(readFileSync(join(pendingDir, 'dead.jsonl'), 'utf8')).toContain('"eventId":"durable-fake:e1"');
    await last.runtime.close();
  });

  it('sends an event once when its source emits the same id again while the event is pending', async () => {
    const plan = planChannelSources(['durable-repeat'], { omcRoot });
    const server = createChannelServer(sourceInstructions(plan));
    const client = new Client({ name: 'channel-test', version: '1.0.0' });
    const received: Notification[] = [];
    client.fallbackNotificationHandler = async (notification) => {
      received.push(notification);
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const runtime = startChannelSources(server, plan, { allowedSenders: new Set() });

    await waitFor(() => received.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toHaveLength(1);
    expect(metaOf(received[0])).toEqual({ event_id: 'durable-repeat:e1' });
    await runtime.close();
  });
});

describe('durable channel source redelivery', () => {
  it('passes the stored reply of a redelivered event on to deliver', async () => {
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-channel-redeliver-reply-'));
    const deliver = vi.spyOn(PendingChannelStore.prototype, 'deliver');
    try {
      new PendingChannelStore(join(omcRoot, 'state', 'channel', 'durable-fake')).append({
        eventId: 'durable-fake:e7',
        content: 'pending',
        meta: { kind: 'note' },
        reply: { to: 'someone' },
      });
      const next = await session(omcRoot, false);
      await waitFor(() => next.received.length === 1);
      expect(deliver).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: 'durable-fake:e7', reply: { to: 'someone' } }),
        expect.any(Function),
      );
      await next.runtime.close();
    } finally {
      deliver.mockRestore();
      rmSync(omcRoot, { recursive: true, force: true });
    }
  });
});

describe('runChannelSources', () => {
  it('starts the sources when the client initializes, delivers their events, and ends them when the process stops', async () => {
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-channel-wiring-'));
    const processRef = Object.assign(new EventEmitter(), { stdin: new EventEmitter() });
    try {
      const plan = planChannelSources(['wiring-fake'], { omcRoot });
      const client = new Client({ name: 'channel-test', version: '1.0.0' });
      const received: Notification[] = [];
      client.fallbackNotificationHandler = async (notification) => {
        received.push(notification);
      };
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const stopped = runChannelSources({ plan, transport: serverTransport, allowedSenders: new Set(), processRef });

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(wiringStarts).toBe(0);
      await client.connect(clientTransport);
      await waitFor(() => received.length === 1);
      expect(metaOf(received[0])).toEqual({});

      processRef.stdin.emit('end');
      await expect(stopped).resolves.toBe('stdin end');
      expect(wiringEnded).toBe(true);
    } finally {
      rmSync(omcRoot, { recursive: true, force: true });
    }
  });

  it('releases the leases of its plan when the process stops before the client sends initialized', async () => {
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-channel-uninitialized-'));
    const processRef = Object.assign(new EventEmitter(), { stdin: new EventEmitter() });
    const lease = join(omcRoot, 'state', 'channel', 'durable-fake.lease');
    try {
      const plan = planChannelSources(['durable-fake'], { omcRoot });
      expect(existsSync(lease)).toBe(true);
      const [, serverTransport] = InMemoryTransport.createLinkedPair();
      const stopped = runChannelSources({ plan, transport: serverTransport, allowedSenders: new Set(), processRef });

      processRef.stdin.emit('end');
      await expect(stopped).resolves.toBe('stdin end');
      expect(existsSync(lease)).toBe(false);
    } finally {
      rmSync(omcRoot, { recursive: true, force: true });
    }
  });
});
