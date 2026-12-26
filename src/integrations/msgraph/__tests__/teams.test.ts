import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpClient, HttpRequest } from '../../../notifications/channel-transports.js';
import { runChannelAction } from '../../../notifications/channel-actions.js';

const WEBHOOK = 'https://teams.example.test/hook/secret-path';
const GRAPH_ENV = {
  MSGRAPH_TENANT_ID: 'contoso.onmicrosoft.com',
  MSGRAPH_CLIENT_ID: 'app-client-id',
  MSGRAPH_CLIENT_SECRET: 'app-secret-value',
};

let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
  for (const name of ['OMC_TEAMS_DELIVERY_MODE', 'OMC_TEAMS_WEBHOOK_URL', 'OMC_TEAMS_CHAT_ID', ...Object.keys(GRAPH_ENV)]) {
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of Object.keys(process.env)) {
    if (!(name in saved)) delete process.env[name];
  }
  Object.assign(process.env, saved);
  vi.unstubAllGlobals();
});

function fakeHttp(status = 200) {
  const calls: HttpRequest[] = [];
  const http: HttpClient = vi.fn(async (request: HttpRequest) => {
    calls.push(request);
    return { status, body: '1' };
  });
  return { http, calls };
}

const SEND = { action: 'send' as const, channel: 'teams', message: 'Summary is ready' };

describe('message_channel to Teams', () => {
  it('incoming_webhook posts one JSON message to the webhook address', async () => {
    process.env.OMC_TEAMS_DELIVERY_MODE = 'incoming_webhook';
    process.env.OMC_TEAMS_WEBHOOK_URL = WEBHOOK;
    const { http, calls } = fakeHttp();

    expect(await runChannelAction(SEND, { config: null, http })).toBe('sent');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', url: WEBHOOK, headers: { 'Content-Type': 'application/json' } });
    expect(JSON.parse(calls[0].body ?? '')).toEqual({ text: 'Summary is ready' });
  });

  it('is off when no delivery mode is set, and makes no call', async () => {
    const { http, calls } = fakeHttp();
    await expect(runChannelAction(SEND, { config: null, http })).rejects.toThrow(/OMC_TEAMS_DELIVERY_MODE/);
    expect(calls).toHaveLength(0);
  });

  it('refuses a webhook that is not https and makes no call', async () => {
    process.env.OMC_TEAMS_DELIVERY_MODE = 'incoming_webhook';
    process.env.OMC_TEAMS_WEBHOOK_URL = 'http://teams.example.test/hook';
    const { http, calls } = fakeHttp();
    await expect(runChannelAction(SEND, { config: null, http })).rejects.toThrow(/https/);
    expect(calls).toHaveLength(0);
  });

  it('reports a failed webhook without printing its address', async () => {
    process.env.OMC_TEAMS_DELIVERY_MODE = 'incoming_webhook';
    process.env.OMC_TEAMS_WEBHOOK_URL = WEBHOOK;
    const { http } = fakeHttp(500);
    const failure = await runChannelAction(SEND, { config: null, http }).catch((error: unknown) => error);
    expect((failure as Error).message).toContain('HTTP 500');
    expect((failure as Error).message).not.toContain('secret-path');
  });

  it('graph mode posts the text to the chat with an application token', async () => {
    process.env.OMC_TEAMS_DELIVERY_MODE = 'graph';
    process.env.OMC_TEAMS_CHAT_ID = 'chat-1';
    Object.assign(process.env, GRAPH_ENV);
    const chatBodies: string[] = [];
    const chatUrls: string[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('https://login.microsoftonline.com/')) {
        return new Response(JSON.stringify({ access_token: 'token-1', expires_in: 3599 }), { status: 200 });
      }
      chatUrls.push(url);
      chatBodies.push(String(init?.body ?? ''));
      return new Response(JSON.stringify({ id: 'msg-7' }), { status: 201 });
    });
    vi.stubGlobal('fetch', fetch);
    const { http, calls } = fakeHttp();

    expect(await runChannelAction(SEND, { config: null, http })).toBe('sent msg-7');
    expect(calls).toHaveLength(0);
    expect(chatUrls).toEqual([expect.stringMatching(/\/chats\/chat-1\/messages$/)]);
    expect(JSON.parse(chatBodies[0])).toEqual({ body: { contentType: 'text', content: 'Summary is ready' } });
  });

  it('takes only send for Teams', async () => {
    process.env.OMC_TEAMS_DELIVERY_MODE = 'incoming_webhook';
    process.env.OMC_TEAMS_WEBHOOK_URL = WEBHOOK;
    const { http, calls } = fakeHttp();
    await expect(runChannelAction({ action: 'react', channel: 'teams', messageId: 'm', emoji: 'x' }, { config: null, http })).rejects.toThrow(
      /supports only send/,
    );
    expect(calls).toHaveLength(0);
  });
});
