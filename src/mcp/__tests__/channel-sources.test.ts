import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Notification } from '@modelcontextprotocol/sdk/types.js';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelInboxDir } from '../../features/ai-comments/channel-inbox.js';
import { frameUntrusted } from '../../tools/tool-output.js';
import { createChannelServer } from '../channel-server.js';
import { PendingChannelStore } from '../channel-pending.js';
import {
  planChannelSources,
  planChannelSourcesFromEnv,
  registerInboxSource,
  runChannelSources,
  startChannelSources,
} from '../channel-runtime.js';
import { channelSourceNames, getChannelSource, parseChannelSourceList, registerChannelSource } from '../channel-sources.js';

const owner = { pid: 1001, now: () => 0, isAlive: () => true };

beforeAll(() => {
  registerInboxSource();
});

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the channel notification');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('channel source registry', () => {
  it('registers a named source and refuses a duplicate or a name outside the lowercase form', () => {
    registerChannelSource('registry-probe', () => {});
    expect(getChannelSource('registry-probe')?.name).toBe('registry-probe');
    expect(() => registerChannelSource('registry-probe', () => {})).toThrow(/already registered/);
    expect(() => registerChannelSource('Bad_Name', () => {})).toThrow(/invalid channel source name/);
  });

  it('refuses a durable source that is not a singleton', () => {
    expect(() => registerChannelSource('durable-probe', () => {}, { durable: true })).toThrow(/durable.*singleton/);
    expect(getChannelSource('durable-probe')).toBeUndefined();
  });

  it('parses the comma list and drops empty entries', () => {
    expect(parseChannelSourceList(' inbox, fake ,,')).toEqual(['inbox', 'fake']);
    expect(parseChannelSourceList(undefined)).toEqual([]);
    expect(parseChannelSourceList('')).toEqual([]);
  });

  it('starts the inbox when OMC_CHANNEL_SOURCES is unset, and no source when it is empty', () => {
    expect(channelSourceNames(undefined)).toEqual(['inbox']);
    expect(channelSourceNames('')).toEqual([]);
    expect(channelSourceNames(' fake, inbox ')).toEqual(['fake', 'inbox']);
  });

  it('plans the inbox when OMC_CHANNEL_SOURCES is unset, and no source when it is empty', () => {
    expect(planChannelSourcesFromEnv({ OMC_CHANNEL: '1' }, { omcRoot: tmpdir(), owner }).started.map((source) => source.name)).toEqual([
      'inbox',
    ]);
    expect(planChannelSourcesFromEnv({ OMC_CHANNEL: '1', OMC_CHANNEL_SOURCES: '' }, { omcRoot: tmpdir(), owner }).started).toEqual([]);
  });

  it('plans no source when the channel is not enabled, so the entries stay in the inbox', () => {
    const plan = planChannelSourcesFromEnv({ OMC_CHANNEL_SOURCES: 'inbox' }, { omcRoot: tmpdir(), owner });
    expect(plan.started).toEqual([]);
    expect(plan.unknown).toEqual([]);
  });
});

describe('channel inbox source', () => {
  it('delivers an inbox entry through runChannelSources and removes it from the inbox', async () => {
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-channel-inbox-'));
    try {
      const inbox = channelInboxDir(omcRoot);
      mkdirSync(inbox, { recursive: true });
      writeFileSync(join(inbox, 'a.json'), JSON.stringify({ content: 'fine', meta: { kind: 'note' } }));
      const plan = planChannelSources(['inbox'], { omcRoot, owner });
      const client = new Client({ name: 'channel-test', version: '1.0.0' });
      const received: Notification[] = [];
      client.fallbackNotificationHandler = async (notification) => {
        received.push(notification);
      };
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const processRef = Object.assign(new EventEmitter(), { stdin: new EventEmitter() });
      const stopped = runChannelSources({ plan, transport: serverTransport, allowedSenders: new Set(), processRef });
      await client.connect(clientTransport);

      await waitFor(() => received.length === 1);
      expect((received[0].params as { content: string }).content).toBe(frameUntrusted('fine', { tool: 'channel', source: 'inbox' }));
      expect(existsSync(join(inbox, 'a.json'))).toBe(false);

      processRef.stdin.emit('end');
      await expect(stopped).resolves.toBe('stdin end');
    } finally {
      rmSync(omcRoot, { recursive: true, force: true });
    }
  });
});

describe('channel source shutdown', () => {
  it('close() waits for a source factory to finish before it returns', async () => {
    let finished = false;
    registerChannelSource('slow-stop', (ctx) => new Promise<void>((resolve) => {
      ctx.signal.addEventListener(
        'abort',
        () => {
          setTimeout(() => {
            finished = true;
            resolve();
          }, 20);
        },
        { once: true },
      );
    }));
    const plan = planChannelSources(['slow-stop'], { omcRoot: tmpdir(), owner });
    const runtime = startChannelSources(createChannelServer(), plan, { allowedSenders: new Set() });
    await new Promise((resolve) => setTimeout(resolve, 5));

    await runtime.close();
    expect(finished).toBe(true);
  });
});

describe('channel source durable redelivery', () => {
  it('keeps redelivering when one send fails, and still starts the source', async () => {
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-channel-redeliver-'));
    try {
      let started = false;
      registerChannelSource('redeliver-probe', () => {
        started = true;
      }, { durable: true, singleton: true });
      const pending = new PendingChannelStore(join(omcRoot, 'state', 'channel', 'redeliver-probe'));
      pending.append({ eventId: 'r1', content: 'first', meta: {} });
      pending.append({ eventId: 'r2', content: 'second', meta: {} });
      const server = createChannelServer();
      const notification = vi
        .spyOn(server, 'notification')
        .mockRejectedValueOnce(new Error('transport not writable'))
        .mockResolvedValue(undefined);
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const plan = planChannelSources(['redeliver-probe'], { omcRoot, owner });
      const runtime = startChannelSources(server, plan, { allowedSenders: new Set() });
      await waitFor(() => started);

      expect(notification).toHaveBeenCalledTimes(2);
      await runtime.close();
    } finally {
      vi.restoreAllMocks();
      rmSync(omcRoot, { recursive: true, force: true });
    }
  });

  it('still redelivers an event whose reply cannot be restored', async () => {
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-channel-restore-'));
    try {
      let started = false;
      registerChannelSource('restore-probe', () => {
        started = true;
      }, {
        durable: true,
        singleton: true,
        restoreReply: () => {
          throw new Error('bad reply');
        },
      });
      const pending = new PendingChannelStore(join(omcRoot, 'state', 'channel', 'restore-probe'));
      pending.append({ eventId: 'p1', content: 'pending', meta: { chat_id: 'c1' }, reply: { to: 'someone' } });
      const server = createChannelServer();
      const notification = vi.spyOn(server, 'notification').mockResolvedValue(undefined);
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const plan = planChannelSources(['restore-probe'], { omcRoot, owner });
      const runtime = startChannelSources(server, plan, { allowedSenders: new Set() });
      await waitFor(() => started);

      expect(notification).toHaveBeenCalledTimes(1);
      expect(notification.mock.calls[0][0]).toMatchObject({
        params: { meta: { chat_id: 'c1', event_id: 'p1', redelivery: '1' } },
      });
      await runtime.close();
    } finally {
      vi.restoreAllMocks();
      rmSync(omcRoot, { recursive: true, force: true });
    }
  });
});

describe('channel source emit', () => {
  let dir: string;

  beforeAll(() => {
    registerChannelSource(
      'fake',
      (ctx) => {
        void ctx.emit({ content: 'hello from fake', meta: { 'chat-id': '1', chat_id: '2' } });
      },
      { trusted: true },
    );
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-channel-src-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('sends only the meta keys that match the key rule and warns once on stderr', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const plan = planChannelSources(['fake'], { omcRoot: dir, owner });
    const server = createChannelServer();
    const client = new Client({ name: 'channel-test', version: '1.0.0' });
    const received: Notification[] = [];
    client.fallbackNotificationHandler = async (notification) => {
      received.push(notification);
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    startChannelSources(server, plan, { allowedSenders: new Set() });
    await waitFor(() => received.length === 1);

    const params = received[0].params as { content: string; meta: Record<string, unknown> };
    expect(params.meta).toEqual({ chat_id: '2' });
    expect(params.content).toContain('hello from fake');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
