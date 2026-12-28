import { describe, expect, it, vi } from 'vitest';
import {
  createGraphClient,
  GraphError,
  isPublicHttpsUrl,
  readGraphCredentials,
  renewDueSubscriptions,
  SUBSCRIPTION_LIFETIME_MS,
} from '../client.js';

const CREDS = { tenantId: 'contoso.onmicrosoft.com', clientId: 'app-client-id', clientSecret: 'app-secret-value' };
const NOW = Date.parse('2026-12-18T10:00:00.000Z');
const HOUR = 3_600_000;
const TOKEN_URL = 'https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token';

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A fetch fake: answers the token endpoint itself and passes every other call to `handler`. */
function fakeFetch(handler: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const record: Seen = {
      url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    seen.push(record);
    if (url === TOKEN_URL) return json({ access_token: 'token-1', expires_in: 3599 });
    return handler(record);
  });
  return { fetch, seen };
}

describe('readGraphCredentials', () => {
  it('reads the three values and names a missing one without printing any value', () => {
    expect(
      readGraphCredentials({
        MSGRAPH_TENANT_ID: CREDS.tenantId,
        MSGRAPH_CLIENT_ID: CREDS.clientId,
        MSGRAPH_CLIENT_SECRET: CREDS.clientSecret,
      }),
    ).toEqual(CREDS);
    let message = '';
    try {
      readGraphCredentials({ MSGRAPH_TENANT_ID: CREDS.tenantId, MSGRAPH_CLIENT_ID: CREDS.clientId });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('MSGRAPH_CLIENT_SECRET is not set');
    expect(message).not.toContain(CREDS.clientId);
  });

  it('refuses a tenant id that is not a host-like name', () => {
    expect(() =>
      readGraphCredentials({ MSGRAPH_TENANT_ID: 'x/../y', MSGRAPH_CLIENT_ID: 'a', MSGRAPH_CLIENT_SECRET: 'b' }),
    ).toThrow(/MSGRAPH_TENANT_ID/);
  });
});

describe('Graph client', () => {
  it('takes one application token and sends it as a bearer on each call', async () => {
    const { fetch, seen } = fakeFetch(() => json({ value: [] }));
    const client = createGraphClient({ credentials: CREDS, fetch, now: () => NOW });
    await client.listSubscriptions();
    await client.listSubscriptions();

    const tokenCalls = seen.filter((s) => s.url === TOKEN_URL);
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0].method).toBe('POST');
    expect(tokenCalls[0].body).toContain('grant_type=client_credentials');
    expect(tokenCalls[0].body).toContain('scope=https%3A%2F%2Fgraph.microsoft.com%2F.default');
    expect(tokenCalls[0].body).toContain(`client_secret=${CREDS.clientSecret}`);

    const graphCalls = seen.filter((s) => s.url !== TOKEN_URL);
    expect(graphCalls).toHaveLength(2);
    expect(graphCalls.every((s) => s.headers.Authorization === 'Bearer token-1')).toBe(true);
  });

  it('asks for a new token once the old one has expired', async () => {
    let now = NOW;
    const { fetch, seen } = fakeFetch(() => json({ value: [] }));
    const client = createGraphClient({ credentials: CREDS, fetch, now: () => now });
    await client.listSubscriptions();
    now += 4 * HOUR;
    await client.listSubscriptions();
    expect(seen.filter((s) => s.url === TOKEN_URL)).toHaveLength(2);
  });

  it('creates a subscription with the notification URL, the client state and the expiry', async () => {
    const { fetch, seen } = fakeFetch(() =>
      json({ id: 'sub-1', resource: 'R', notificationUrl: 'https://hooks.example.com/msgraph', expirationDateTime: '2026-12-21T08:00:00Z' }, 201),
    );
    const client = createGraphClient({ credentials: CREDS, fetch, now: () => NOW });
    const subscription = await client.createSubscription({
      resource: 'communications/onlineMeetings/getAllTranscripts',
      notificationUrl: 'https://hooks.example.com/msgraph',
      lifecycleNotificationUrl: 'https://hooks.example.com/msgraph',
      clientState: 'state-1',
      expirationDateTime: '2026-12-21T08:00:00.000Z',
    });
    expect(subscription.id).toBe('sub-1');
    const post = seen.find((s) => s.method === 'POST' && s.url === 'https://graph.microsoft.com/v1.0/subscriptions');
    expect(post).toBeDefined();
    expect(JSON.parse(post?.body ?? '')).toEqual({
      changeType: 'created',
      notificationUrl: 'https://hooks.example.com/msgraph',
      lifecycleNotificationUrl: 'https://hooks.example.com/msgraph',
      resource: 'communications/onlineMeetings/getAllTranscripts',
      expirationDateTime: '2026-12-21T08:00:00.000Z',
      clientState: 'state-1',
    });
  });

  it('follows the next link when it lists subscriptions', async () => {
    const { fetch } = fakeFetch((seen) => {
      if (seen.url.endsWith('/subscriptions?page=2')) return json({ value: [{ id: 'sub-2' }] });
      return json({ value: [{ id: 'sub-1' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/subscriptions?page=2' });
    });
    const client = createGraphClient({ credentials: CREDS, fetch, now: () => NOW });
    expect((await client.listSubscriptions()).map((s) => s.id)).toEqual(['sub-1', 'sub-2']);
  });

  it('refuses a next link that is not a Graph URL, and sends the token to no other host', async () => {
    const { fetch, seen } = fakeFetch(() => json({ value: [{ id: 'sub-1' }], '@odata.nextLink': 'https://evil.example.com/steal' }));
    const client = createGraphClient({ credentials: CREDS, fetch, now: () => NOW });
    await expect(client.listSubscriptions()).rejects.toBeInstanceOf(GraphError);
    expect(seen.some((s) => s.url.includes('evil.example.com'))).toBe(false);
  });

  it('renews a subscription that expires within 24 hours with the new expiry', async () => {
    const soon = new Date(NOW + 10 * HOUR).toISOString();
    const { fetch, seen } = fakeFetch((call) => {
      if (call.method === 'GET') return json({ value: [{ id: 'soon', expirationDateTime: soon }] });
      return json({ id: 'soon', expirationDateTime: new Date(NOW + SUBSCRIPTION_LIFETIME_MS).toISOString() });
    });
    const client = createGraphClient({ credentials: CREDS, fetch, now: () => NOW });
    const { renewed } = await renewDueSubscriptions(client, NOW);
    expect(renewed.map((s) => s.id)).toEqual(['soon']);
    const patch = seen.find((s) => s.method === 'PATCH');
    expect(patch?.url).toBe('https://graph.microsoft.com/v1.0/subscriptions/soon');
    expect(JSON.parse(patch?.body ?? '')).toEqual({ expirationDateTime: new Date(NOW + SUBSCRIPTION_LIFETIME_MS).toISOString() });
  });

  it('leaves a subscription that lasts 60 more hours alone', async () => {
    const later = new Date(NOW + 60 * HOUR).toISOString();
    const { fetch, seen } = fakeFetch(() => json({ value: [{ id: 'later', expirationDateTime: later }] }));
    const client = createGraphClient({ credentials: CREDS, fetch, now: () => NOW });
    expect((await renewDueSubscriptions(client, NOW)).renewed).toEqual([]);
    expect(seen.some((s) => s.method === 'PATCH')).toBe(false);
  });

  it('fetches a transcript as VTT and returns null when Graph has none', async () => {
    const { fetch, seen } = fakeFetch((call) =>
      call.url.includes('/transcripts/TR-1/content') ? new Response('WEBVTT\n', { status: 200 }) : new Response('', { status: 404 }),
    );
    const client = createGraphClient({ credentials: CREDS, fetch, now: () => NOW });
    expect(await client.transcriptContent('user-1', 'MEET-1', 'TR-1')).toBe('WEBVTT\n');
    expect(seen.find((s) => s.url.includes('/transcripts/TR-1/content'))?.url).toBe(
      'https://graph.microsoft.com/v1.0/users/user-1/onlineMeetings/MEET-1/transcripts/TR-1/content?$format=text/vtt',
    );
    expect(await client.transcriptContent('user-1', 'MEET-1', 'TR-404')).toBeNull();
  });

  it('retries a transcript without $format when Graph refuses speaker attribution', async () => {
    const refusal = { error: { code: 'Forbidden', innerError: { code: 'SpeakerAttributionNotAllowed' } } };
    const { fetch, seen } = fakeFetch((call) =>
      call.url.includes('$format=text/vtt') ? json(refusal, 403) : new Response('plain transcript', { status: 200 }),
    );
    const client = createGraphClient({ credentials: CREDS, fetch, now: () => NOW });
    expect(await client.transcriptContent('user-1', 'MEET-1', 'TR-1')).toBe('plain transcript');
    const contents = seen.filter((s) => s.url.includes('/transcripts/TR-1/content'));
    expect(contents.map((s) => s.url)).toEqual([
      'https://graph.microsoft.com/v1.0/users/user-1/onlineMeetings/MEET-1/transcripts/TR-1/content?$format=text/vtt',
      'https://graph.microsoft.com/v1.0/users/user-1/onlineMeetings/MEET-1/transcripts/TR-1/content',
    ]);
    expect(contents[1]?.headers.Accept).toBe('application/vnd.microsoft.graph.transcript+text');
  });

  it('does not retry a 403 whose inner error is another code', async () => {
    const refusal = { error: { code: 'Forbidden', innerError: { code: 'AccessDenied' } } };
    const { fetch, seen } = fakeFetch(() => json(refusal, 403));
    const client = createGraphClient({ credentials: CREDS, fetch, now: () => NOW });
    const failure = await client.transcriptContent('user-1', 'MEET-1', 'TR-1').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GraphError);
    expect((failure as GraphError).status).toBe(403);
    expect(seen.filter((s) => s.url.includes('/transcripts/TR-1/content'))).toHaveLength(1);
  });

  it('turns a Graph refusal into a GraphError that carries the error code and no secret', async () => {
    const { fetch } = fakeFetch(() => json({ error: { code: 'Forbidden', message: 'Insufficient privileges' } }, 403));
    const client = createGraphClient({ credentials: CREDS, fetch, now: () => NOW });
    const failure = await client.createSubscription({
      resource: 'r',
      notificationUrl: 'https://hooks.example.com/msgraph',
      lifecycleNotificationUrl: 'https://hooks.example.com/msgraph',
      clientState: 'state-1',
      expirationDateTime: '2026-12-21T08:00:00.000Z',
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GraphError);
    expect((failure as GraphError).status).toBe(403);
    expect((failure as Error).message).toContain('Forbidden');
    expect((failure as Error).message).not.toContain(CREDS.clientSecret);
  });

  it('refuses a token request that the endpoint rejects, without echoing the secret', async () => {
    const fetch = vi.fn(async () => json({ error: 'invalid_client' }, 401));
    const client = createGraphClient({ credentials: CREDS, fetch, now: () => NOW });
    const failure = await client.tokenHealth().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GraphError);
    expect((failure as Error).message).toContain('401');
    expect((failure as Error).message).not.toContain(CREDS.clientSecret);
  });
});

describe('isPublicHttpsUrl', () => {
  it('accepts a public https host and refuses plain http, loopback, private and malformed addresses', () => {
    expect(isPublicHttpsUrl('https://hooks.example.com/msgraph')).toBe(true);
    expect(isPublicHttpsUrl('http://hooks.example.com/msgraph')).toBe(false);
    expect(isPublicHttpsUrl('https://localhost/msgraph')).toBe(false);
    expect(isPublicHttpsUrl('https://10.1.2.3/msgraph')).toBe(false);
    expect(isPublicHttpsUrl('https://192.168.1.5/msgraph')).toBe(false);
    expect(isPublicHttpsUrl('https://127.0.0.1/msgraph')).toBe(false);
    expect(isPublicHttpsUrl('https://[::1]/msgraph')).toBe(false);
    expect(isPublicHttpsUrl('not a url')).toBe(false);
  });
});
