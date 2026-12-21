import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Notification } from '@modelcontextprotocol/sdk/types.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelGate, parseAllowedSenders } from '../channel-gate.js';
import { createChannelServer } from '../channel-server.js';
import { planChannelSources, startChannelSources } from '../channel-runtime.js';
import { registerChannelSource } from '../channel-sources.js';

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the channel notification');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('channel sender gate', () => {
  it('parses the allow list into exact entries', () => {
    expect(parseAllowedSenders(' fake:alice, alice ,,')).toEqual(new Set(['fake:alice', 'alice']));
    expect(parseAllowedSenders(undefined)).toEqual(new Set());
  });

  it('admits a sender only when source:sender is listed, and counts each drop', () => {
    const gate = new ChannelGate(new Set(['fake:alice']));
    expect(gate.admit('fake', false, 'alice')).toBe(true);
    expect(gate.admit('fake', false, 'bob')).toBe(false);
    expect(gate.admit('other', false, 'alice')).toBe(false);
    expect(gate.dropped).toBe(2);
  });

  it('does not treat a bare sender entry as a match for any source', () => {
    const gate = new ChannelGate(new Set(['alice']));
    expect(gate.admit('fake', false, 'alice')).toBe(false);
    expect(gate.dropped).toBe(1);
  });

  it('admits an event without a sender only from a trusted source', () => {
    const gate = new ChannelGate(new Set());
    expect(gate.admit('sensor', true, undefined)).toBe(true);
    expect(gate.admit('mail', false, undefined)).toBe(false);
    expect(gate.dropped).toBe(1);
  });
});

describe('channel sender gate at runtime', () => {
  let dir: string;

  beforeAll(() => {
    registerChannelSource('gated', (ctx) => {
      void ctx.emit({ content: 'from alice', sender: 'alice' });
      void ctx.emit({ content: 'from bob', sender: 'bob' });
    });
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-channel-gate-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function connect(allowed: string[]) {
    const server = createChannelServer();
    const client = new Client({ name: 'channel-test', version: '1.0.0' });
    const received: Notification[] = [];
    client.fallbackNotificationHandler = async (notification) => {
      received.push(notification);
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const plan = planChannelSources(['gated'], { omcRoot: dir });
    const runtime = startChannelSources(server, plan, { allowedSenders: new Set(allowed) });
    return { runtime, received };
  }

  it('sends the listed sender and counts the other one as dropped', async () => {
    const { runtime, received } = await connect(['gated:alice']);
    await waitFor(() => runtime.dropped() === 1);
    await waitFor(() => received.length === 1);
    expect((received[0].params as { content: string }).content).toContain('from alice');
    expect(runtime.dropped()).toBe(1);
  });

  it('drops every sender when the list holds only a bare name', async () => {
    const { runtime, received } = await connect(['alice']);
    await waitFor(() => runtime.dropped() === 2);
    expect(received).toHaveLength(0);
  });
});
