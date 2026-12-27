import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Notification } from '@modelcontextprotocol/sdk/types.js';
import { request as httpRequest } from 'node:http';
import { connect, createServer, type AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGraphClient } from '../../integrations/msgraph/client.js';
import { createChannelServer } from '../channel-server.js';
import { planChannelSources, startChannelSources, type ChannelRuntime } from '../channel-runtime.js';
import '../sources/msgraph.js';

const RESOURCE = "users/USER-1/onlineMeetings('MEET-1')/transcripts('TR-1')";
const CLIENT_STATE = 'state-e2e';
const VTT = 'WEBVTT\n\n00:00.000 --> 00:02.000\nhello team\n';
const owner = { pid: 4242, now: () => 0, isAlive: () => true };
const SAVED_ENV = ['OMC_CHANNEL_SOURCES', 'OMC_MSGRAPH_CLIENT_STATE', 'OMC_MSGRAPH_ACCEPTED_RESOURCES', 'OMC_MSGRAPH_PORT', 'OMC_MSGRAPH_PATH', 'MSGRAPH_TENANT_ID', 'MSGRAPH_CLIENT_ID', 'MSGRAPH_CLIENT_SECRET'];

let dir: string;
let runtime: ChannelRuntime | undefined;
let savedEnv: Record<string, string | undefined>;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** Posts one item. By default it is a transcript notification as Graph documents it, which has no id. */
function postNotification(port: number, item: Record<string, unknown> = { changeType: 'created', resource: RESOURCE }): Promise<number> {
  const body = JSON.stringify({ value: [{ subscriptionId: 'sub-e2e', clientState: CLIENT_STATE, ...item }] });
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method: 'POST', path: '/msgraph', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

/** The source starts its factory after the server connects, so the listener may bind a moment later. */
async function waitForListener(port: number): Promise<void> {
  const deadline = Date.now() + 3000;
  for (;;) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    if (open) return;
    if (Date.now() > deadline) throw new Error('the receiver did not listen');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'omc-msgraph-e2e-'));
  savedEnv = Object.fromEntries(SAVED_ENV.map((name) => [name, process.env[name]]));
  process.env.OMC_MSGRAPH_CLIENT_STATE = CLIENT_STATE;
  process.env.OMC_MSGRAPH_ACCEPTED_RESOURCES = 'communications/onlineMeetings*';
  process.env.OMC_MSGRAPH_PORT = String(await freePort());
  process.env.OMC_MSGRAPH_PATH = '/msgraph';
  process.env.MSGRAPH_TENANT_ID = 'contoso.onmicrosoft.com';
  process.env.MSGRAPH_CLIENT_ID = 'app-client-id';
  process.env.MSGRAPH_CLIENT_SECRET = 'app-secret-value';
});

afterEach(() => {
  runtime?.close();
  runtime = undefined;
  for (const name of SAVED_ENV) {
    const value = savedEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe('msgraph source, end to end on fakes', () => {
  it('runs a subscription, a notification with the right clientState, the transcript, the event, channel_ack and the duplicate', async () => {
    const graphCalls: string[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      graphCalls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.startsWith('https://login.microsoftonline.com/')) {
        return new Response(JSON.stringify({ access_token: 'token-1', expires_in: 3599 }), { status: 200 });
      }
      if (url.endsWith('/subscriptions')) {
        return new Response(JSON.stringify({ id: 'sub-e2e', expirationDateTime: '2026-12-21T08:00:00Z' }), { status: 201 });
      }
      if (init?.method === 'PATCH') return new Response(JSON.stringify({ id: 'sub-e2e' }), { status: 200 });
      if (url.includes('/transcripts/TR-1/content')) return new Response(VTT, { status: 200 });
      return new Response('', { status: 404 });
    });
    vi.stubGlobal('fetch', fetch);

    // The subscription, as the subscribe command creates it.
    const graph = createGraphClient({
      credentials: { tenantId: 'contoso.onmicrosoft.com', clientId: 'app-client-id', clientSecret: 'app-secret-value' },
    });
    const subscription = await graph.createSubscription({
      resource: 'communications/onlineMeetings/getAllTranscripts',
      notificationUrl: 'https://hooks.example.com/msgraph',
      clientState: CLIENT_STATE,
      expirationDateTime: '2026-12-21T08:00:00.000Z',
    });
    expect(subscription.id).toBe('sub-e2e');

    // The channel server with the msgraph source, as the channel launch command starts it.
    const plan = planChannelSources(['msgraph'], { omcRoot: dir, owner });
    expect(plan.started.map((source) => source.name)).toEqual(['msgraph']);
    const server = createChannelServer();
    const client = new Client({ name: 'channel-test', version: '1.0.0' });
    const received: Notification[] = [];
    client.fallbackNotificationHandler = async (notification) => {
      received.push(notification);
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    runtime = startChannelSources(server, plan, { allowedSenders: new Set() });

    const port = Number(process.env.OMC_MSGRAPH_PORT);
    await waitForListener(port);
    expect(await postNotification(port)).toBe(202);
    await waitFor(() => received.length === 1);

    const params = received[0].params as { content: string; meta: Record<string, string> };
    expect(params.meta).toMatchObject({ meeting_id: 'MEET-1' });
    const eventId = params.meta.event_id;
    expect(eventId).toMatch(/^msgraph:[0-9a-f]{64}$/);
    expect(params.meta.transcript_path).toBe(join(dir, 'msgraph', 'MEET-1', 'TR-1', 'transcript.vtt'));
    expect(params.content).toContain('hello team');
    expect(readFileSync(join(dir, 'msgraph', 'MEET-1', 'TR-1', 'transcript.vtt'), 'utf8')).toBe(VTT);
    expect(readFileSync(join(dir, 'msgraph', 'jobs.json'), 'utf8')).toContain('"delivered"');
    expect(readFileSync(join(dir, 'state', 'channel', 'msgraph', 'pending.jsonl'), 'utf8')).toContain(eventId.slice('msgraph:'.length));

    // The duplicate: the same notification again, no second event, no second fetch.
    expect(await postNotification(port)).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toHaveLength(1);
    expect(graphCalls.filter((call) => call.includes('/users/USER-1/onlineMeetings/MEET-1/transcripts/TR-1/content'))).toHaveLength(1);

    // Graph asks for reauthorization: the subscription is renewed and the session gets no event. A missed notice is an event.
    expect(await postNotification(port, { lifecycleEvent: 'reauthorizationRequired' })).toBe(202);
    await waitFor(() => graphCalls.includes('PATCH https://graph.microsoft.com/v1.0/subscriptions/sub-e2e'));
    expect(received).toHaveLength(1);
    expect(await postNotification(port, { lifecycleEvent: 'missed' })).toBe(202);
    await waitFor(() => received.length === 2);
    expect((received[1].params as { content: string }).content).toContain('missed for subscription sub-e2e');
    await client.callTool({ name: 'channel_ack', arguments: { event_id: (received[1].params as { meta: Record<string, string> }).meta.event_id } });

    // The model acknowledges the event; the pending file no longer holds it.
    const ack = await client.callTool({ name: 'channel_ack', arguments: { event_id: eventId } });
    expect(JSON.stringify(ack)).toContain('acknowledged');
    expect(readFileSync(join(dir, 'state', 'channel', 'msgraph', 'pending.jsonl'), 'utf8').trim()).toBe('');
    expect(existsSync(join(dir, 'msgraph', 'MEET-1'))).toBe(true);
  });

  it('resumes a pending transcript job when the source starts after a restart', async () => {
    mkdirSync(join(dir, 'msgraph'), { recursive: true });
    writeFileSync(
      join(dir, 'msgraph', 'jobs.json'),
      JSON.stringify({
        'old-1': { state: 'pending', meetingId: 'MEET-1', resource: RESOURCE, updatedAt: new Date().toISOString() },
      }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('https://login.microsoftonline.com/')) {
          return new Response(JSON.stringify({ access_token: 'token-1', expires_in: 3599 }), { status: 200 });
        }
        if (url.includes('/transcripts/TR-1/content')) return new Response(VTT, { status: 200 });
        return new Response('', { status: 404 });
      }),
    );

    const plan = planChannelSources(['msgraph'], { omcRoot: dir, owner });
    expect(plan.started.map((source) => source.name)).toEqual(['msgraph']);
    const server = createChannelServer();
    const client = new Client({ name: 'channel-test', version: '1.0.0' });
    const received: Notification[] = [];
    client.fallbackNotificationHandler = async (notification) => {
      received.push(notification);
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    runtime = startChannelSources(server, plan, { allowedSenders: new Set() });

    await waitFor(() => received.length === 1);

    const params = received[0].params as { content: string; meta: Record<string, string> };
    expect(params.meta).toMatchObject({ meeting_id: 'MEET-1', event_id: 'msgraph:old-1' });
    expect(params.content).toContain('hello team');
    expect(readFileSync(join(dir, 'msgraph', 'jobs.json'), 'utf8')).toContain('"delivered"');
  });

  it('does not start the source without a client state, and the session gets no event', async () => {
    delete process.env.OMC_MSGRAPH_CLIENT_STATE;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const plan = planChannelSources(['msgraph'], { omcRoot: dir, owner });
    const server = createChannelServer();
    const [, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    runtime = startChannelSources(server, plan, { allowedSenders: new Set() });
    await waitFor(() => errors.mock.calls.some((args) => String(args[0]).includes('OMC_MSGRAPH_CLIENT_STATE')));
    expect(existsSync(join(dir, 'msgraph'))).toBe(false);
  });
});
