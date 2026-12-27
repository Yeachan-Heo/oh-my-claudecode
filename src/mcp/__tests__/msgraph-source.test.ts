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
import { TRANSCRIPT_RETRY_DELAYS_MS } from '../../integrations/msgraph/transcript.js';
import { createChannelServer } from '../channel-server.js';
import { planChannelSources, startChannelSources, type ChannelRuntime } from '../channel-runtime.js';
import { retryDelaysFrom } from '../sources/msgraph.js';

const RESOURCE = "users/user-1/onlineMeetings('MEET-1')/transcripts('TR-1')";
const CLIENT_STATE = 'state-e2e';
const VTT = 'WEBVTT\n\n00:00.000 --> 00:02.000\nhello team\n';
const TRANSCRIPT_URL = 'https://graph.microsoft.com/v1.0/users/user-1/onlineMeetings/MEET-1/transcripts/TR-1/content';
const owner = { pid: 4242, now: () => 0, isAlive: () => true };
const SAVED_ENV = ['OMC_CHANNEL_SOURCES', 'OMC_MSGRAPH_CLIENT_STATE', 'OMC_MSGRAPH_ACCEPTED_RESOURCES', 'OMC_MSGRAPH_PORT', 'OMC_MSGRAPH_PATH', 'OMC_MSGRAPH_TRANSCRIPT_RETRY', 'MSGRAPH_TENANT_ID', 'MSGRAPH_CLIENT_ID', 'MSGRAPH_CLIENT_SECRET'];

let dir: string;
let runtime: ChannelRuntime | undefined;
let savedEnv: Record<string, string | undefined>;
let graphCalls: string[];
let renewalStatuses: number[];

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

/** Posts a batch to the receiver and resolves to the status. */
function postBody(port: number, body: unknown): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method: 'POST', path: '/msgraph', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

function postNotification(port: number, id: string): Promise<number> {
  return postBody(port, { value: [{ id, subscriptionId: 'sub-e2e', changeType: 'created', resource: RESOURCE, clientState: CLIENT_STATE }] });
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

/**
 * Graph on fakes. The subscription POST is refused without lifecycleNotificationUrl, as Graph refuses it for a transcript
 * subscription longer than an hour; the transcript is served only on the organizer's path.
 */
function graphFake() {
  return vi.fn(async (url: string, init?: RequestInit) => {
    graphCalls.push(`${init?.method ?? 'GET'} ${url}`);
    if (url.startsWith('https://login.microsoftonline.com/')) {
      return new Response(JSON.stringify({ access_token: 'token-1', expires_in: 3599 }), { status: 200 });
    }
    if (url.endsWith('/subscriptions') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
      if (typeof body.lifecycleNotificationUrl !== 'string') {
        return new Response(JSON.stringify({ error: { code: 'BadRequest' } }), { status: 400 });
      }
      return new Response(JSON.stringify({ id: 'sub-e2e', expirationDateTime: '2026-12-21T08:00:00Z' }), { status: 201 });
    }
    if (url === TRANSCRIPT_URL || url === `${TRANSCRIPT_URL}?$format=text/vtt`) return new Response(VTT, { status: 200 });
    if (init?.method === 'PATCH') {
      const status = renewalStatuses.shift() ?? 200;
      if (status !== 200) return new Response(JSON.stringify({ error: { code: 'RenewalRefused' } }), { status });
      return new Response(JSON.stringify({ id: 'sub-e2e' }), { status: 200 });
    }
    return new Response('', { status: 404 });
  });
}

/** Starts the channel server with the msgraph source, as the channel launch command does, and connects a client to it. */
async function startSource(): Promise<{ received: Notification[]; client: Client }> {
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
  await waitForListener(Number(process.env.OMC_MSGRAPH_PORT));
  return { received, client };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'omc-msgraph-e2e-'));
  graphCalls = [];
  renewalStatuses = [];
  savedEnv = Object.fromEntries(SAVED_ENV.map((name) => [name, process.env[name]]));
  process.env.OMC_MSGRAPH_CLIENT_STATE = CLIENT_STATE;
  process.env.OMC_MSGRAPH_ACCEPTED_RESOURCES = 'communications/onlineMeetings*,users/*';
  process.env.OMC_MSGRAPH_PORT = String(await freePort());
  process.env.OMC_MSGRAPH_PATH = '/msgraph';
  process.env.MSGRAPH_TENANT_ID = 'contoso.onmicrosoft.com';
  process.env.MSGRAPH_CLIENT_ID = 'app-client-id';
  process.env.MSGRAPH_CLIENT_SECRET = 'app-secret-value';
  vi.stubGlobal('fetch', graphFake());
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
    // The subscription, as the subscribe command creates it: the lifecycle URL is sent with it.
    const graph = createGraphClient({
      credentials: { tenantId: 'contoso.onmicrosoft.com', clientId: 'app-client-id', clientSecret: 'app-secret-value' },
    });
    const subscription = await graph.createSubscription({
      resource: 'communications/onlineMeetings/getAllTranscripts',
      notificationUrl: 'https://hooks.example.com/msgraph',
      lifecycleNotificationUrl: 'https://hooks.example.com/msgraph',
      clientState: CLIENT_STATE,
      expirationDateTime: '2026-12-21T08:00:00.000Z',
    });
    expect(subscription.id).toBe('sub-e2e');

    const { received, client } = await startSource();
    const port = Number(process.env.OMC_MSGRAPH_PORT);
    expect(await postNotification(port, 'note-1')).toBe(202);
    await waitFor(() => received.length === 1);

    const params = received[0].params as { content: string; meta: Record<string, string> };
    expect(params.meta).toMatchObject({ meeting_id: 'MEET-1', event_id: 'msgraph:note-1' });
    expect(params.meta.transcript_path).toBe(join(dir, 'msgraph', 'MEET-1', 'TR-1', 'transcript.vtt'));
    expect(params.content).toContain('hello team');
    expect(readFileSync(join(dir, 'msgraph', 'MEET-1', 'TR-1', 'transcript.vtt'), 'utf8')).toBe(VTT);
    expect(readFileSync(join(dir, 'msgraph', 'jobs.json'), 'utf8')).toContain('"delivered"');
    expect(readFileSync(join(dir, 'state', 'channel', 'msgraph', 'pending.jsonl'), 'utf8')).toContain('note-1');

    // The duplicate: same notification id, no second event, no second fetch.
    expect(await postNotification(port, 'note-1')).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toHaveLength(1);
    expect(graphCalls.filter((call) => call.startsWith(`GET ${TRANSCRIPT_URL}`))).toHaveLength(1);

    // The model acknowledges the event; the pending file no longer holds it.
    const ack = await client.callTool({ name: 'channel_ack', arguments: { event_id: 'msgraph:note-1' } });
    expect(JSON.stringify(ack)).toContain('acknowledged');
    expect(readFileSync(join(dir, 'state', 'channel', 'msgraph', 'pending.jsonl'), 'utf8').trim()).toBe('');
    expect(existsSync(join(dir, 'msgraph', 'MEET-1'))).toBe(true);
  });

  it('takes a notification without an id, once, under a key made from its own fields', async () => {
    const { received } = await startSource();
    const port = Number(process.env.OMC_MSGRAPH_PORT);
    const body = {
      value: [{ subscriptionId: 'sub-e2e', changeType: 'created', resource: "communications/onlineMeetings('MEET-1')/recordings('REC-1')", clientState: CLIENT_STATE }],
    };
    await waitForListener(port);
    expect(await postBody(port, body)).toBe(202);
    await waitFor(() => received.length === 1);
    expect((received[0].params as { content: string }).content).toContain('recordings');
    expect(await postBody(port, body)).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toHaveLength(1);
  });

  it('answers a lifecycle event with 202, renews the subscription on reauthorizationRequired and emits the event', async () => {
    const { received } = await startSource();
    const port = Number(process.env.OMC_MSGRAPH_PORT);
    await waitForListener(port);
    const status = await postBody(port, {
      value: [
        {
          subscriptionId: 'sub-e2e',
          subscriptionExpirationDateTime: '2026-12-21T08:00:00Z',
          lifecycleEvent: 'reauthorizationRequired',
          clientState: CLIENT_STATE,
        },
      ],
    });
    expect(status).toBe(202);
    await waitFor(() => received.length === 1);
    const params = received[0].params as { content: string; meta: Record<string, string> };
    expect(params.meta.lifecycle_event).toBe('reauthorizationRequired');
    expect(params.content).toContain('sub-e2e');
    await waitFor(() => graphCalls.some((call) => call.startsWith('PATCH ')));
    expect(graphCalls).toContain('PATCH https://graph.microsoft.com/v1.0/subscriptions/sub-e2e');
  });

  it('answers 202 when the renewal fails, logs it and tells the session under the event id of the renewal failure', async () => {
    renewalStatuses = [403];
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { received } = await startSource();
    const port = Number(process.env.OMC_MSGRAPH_PORT);
    await waitForListener(port);
    const status = await postBody(port, {
      value: [
        {
          id: 'lc-1',
          subscriptionId: 'sub-e2e',
          subscriptionExpirationDateTime: '2026-12-21T08:00:00Z',
          lifecycleEvent: 'reauthorizationRequired',
          clientState: CLIENT_STATE,
        },
      ],
    });
    expect(status).toBe(202);
    await waitFor(() => received.length === 2);
    const [event, failure] = received.map((notification) => notification.params as { content: string; meta: Record<string, string> });
    // The id carries the run id of this start of the source, so it is matched by pattern, not by value.
    expect(event.meta).toMatchObject({
      lifecycle_event: 'reauthorizationRequired',
      event_id: expect.stringMatching(/^msgraph:lc-1:[0-9a-f-]{36}:1$/),
    });
    expect(failure.meta.event_id).toMatch(/^msgraph:lc-1:[0-9a-f-]{36}:1:renewal-failed$/);
    expect(failure.content).toContain('sub-e2e');
    expect(failure.content).toContain('HTTP 403');
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('sub-e2e'));
    errorLog.mockRestore();
  });

  it('takes the next reminder after a transient renewal failure and renews on it: 503, then 200', async () => {
    renewalStatuses = [503, 200];
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { received, client } = await startSource();
    const port = Number(process.env.OMC_MSGRAPH_PORT);
    await waitForListener(port);
    const reminder = {
      value: [
        {
          id: 'lc-2',
          subscriptionId: 'sub-e2e',
          subscriptionExpirationDateTime: '2026-12-21T08:00:00Z',
          lifecycleEvent: 'reauthorizationRequired',
          clientState: CLIENT_STATE,
        },
      ],
    };
    expect(await postBody(port, reminder)).toBe(202);
    await waitFor(() => received.length === 2);
    // Acknowledge the first lifecycle event under the id it was sent with: the id carries the run and the attempt, not Graph's id.
    const firstEventId = (received[0].params as { meta: Record<string, string> }).meta.event_id;
    const ack = await client.callTool({ name: 'channel_ack', arguments: { event_id: firstEventId } });
    expect(JSON.stringify(ack)).toContain('acknowledged');
    // The renewal failed with 503 and its id was forgotten, so Graph's next reminder is not a repeat.
    expect(await postBody(port, reminder)).toBe(202);
    await waitFor(() => received.length === 3);
    await waitFor(() => graphCalls.filter((call) => call.startsWith('PATCH ')).length === 2);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toHaveLength(3);
    const events = received.map((notification) => notification.params as { content: string; meta: Record<string, string> });
    // The reminder after the transient failure is a new delivery with its own id, so the session takes it.
    expect(events.map((event) => event.meta.event_id)).toEqual([
      expect.stringMatching(/^msgraph:lc-2:[0-9a-f-]{36}:1$/),
      expect.stringMatching(/^msgraph:lc-2:[0-9a-f-]{36}:1:renewal-failed$/),
      expect.stringMatching(/^msgraph:lc-2:[0-9a-f-]{36}:2$/),
    ]);
    expect(events[1].content).toContain('HTTP 503');
    errorLog.mockRestore();
  });

  it('takes a repeat of an accepted reminder once: no second event and no second renewal', async () => {
    renewalStatuses = [200];
    const { received } = await startSource();
    const port = Number(process.env.OMC_MSGRAPH_PORT);
    await waitForListener(port);
    const reminder = {
      value: [
        {
          id: 'lc-3',
          subscriptionId: 'sub-e2e',
          subscriptionExpirationDateTime: '2026-12-21T08:00:00Z',
          lifecycleEvent: 'reauthorizationRequired',
          clientState: CLIENT_STATE,
        },
      ],
    };
    expect(await postBody(port, reminder)).toBe(202);
    await waitFor(() => received.length === 1);
    await waitFor(() => graphCalls.filter((call) => call.startsWith('PATCH ')).length === 1);
    expect(await postBody(port, reminder)).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toHaveLength(1);
    expect(graphCalls.filter((call) => call.startsWith('PATCH ')).length).toBe(1);
  });

  it('refuses a lifecycle event with another clientState: no renewal and no event', async () => {
    const { received } = await startSource();
    const port = Number(process.env.OMC_MSGRAPH_PORT);
    await waitForListener(port);
    const status = await postBody(port, {
      value: [{ subscriptionId: 'sub-e2e', lifecycleEvent: 'subscriptionRemoved', clientState: 'someone-else' }],
    });
    expect(status).toBe(403);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toHaveLength(0);
    expect(graphCalls.some((call) => call.startsWith('PATCH '))).toBe(false);
  });

  it('runs again a transcript job that a restart left pending, and delivers its event', async () => {
    mkdirSync(join(dir, 'msgraph'), { recursive: true });
    writeFileSync(
      join(dir, 'msgraph', 'jobs.json'),
      JSON.stringify({ 'resume-1': { state: 'pending', resource: RESOURCE, meetingId: 'MEET-1', updatedAt: '2026-12-20T10:00:00.000Z' } }),
    );
    const { received } = await startSource();
    await waitFor(() => received.length === 1);
    const params = received[0].params as { content: string; meta: Record<string, string> };
    expect(params.meta).toMatchObject({ meeting_id: 'MEET-1', event_id: 'msgraph:resume-1' });
    expect(params.content).toContain('hello team');
    await waitFor(() => readFileSync(join(dir, 'msgraph', 'jobs.json'), 'utf8').includes('"delivered"'));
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
    errors.mockRestore();
  });
});

describe('transcript retry switch', () => {
  it('uses the three default waits only with OMC_MSGRAPH_TRANSCRIPT_RETRY=1', () => {
    expect(retryDelaysFrom({ OMC_MSGRAPH_TRANSCRIPT_RETRY: '1' })).toEqual(TRANSCRIPT_RETRY_DELAYS_MS);
    expect(retryDelaysFrom({})).toEqual([]);
    expect(retryDelaysFrom({ OMC_MSGRAPH_TRANSCRIPT_RETRY: 'yes' })).toEqual([]);
  });
});
