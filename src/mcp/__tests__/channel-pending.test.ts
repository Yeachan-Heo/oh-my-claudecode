import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Notification } from '@modelcontextprotocol/sdk/types.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PendingChannelStore } from '../channel-pending.js';
import { createChannelServer } from '../channel-server.js';
import { planChannelSources, sourceInstructions, startChannelSources } from '../channel-runtime.js';
import { registerChannelSource } from '../channel-sources.js';

// The factory emits one event only in the session where emitOnStart is set. Later sessions replay it from the pending file.
let emitOnStart = false;

beforeAll(() => {
  registerChannelSource(
    'durable-fake',
    (ctx) => {
      if (emitOnStart) void ctx.emit({ content: 'deploy finished', eventId: 'e1' });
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
});
