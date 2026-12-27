import { describe, expect, it, vi } from 'vitest';
import {
  createGraphClient,
  type GraphClient,
  GraphError,
  isPublicHttpsUrl,
  renewDueSubscriptions,
  type GraphSubscription,
} from '../client.js';

const CREDENTIALS = { tenantId: 'tenant.example', clientId: 'client-1', clientSecret: 'secret-1' };
const TOKEN_JSON = JSON.stringify({ access_token: 'token-1', expires_in: 3600 });

describe('isPublicHttpsUrl refuses every non-public range', () => {
  it.each([
    ['https://172.16.0.1/hook', false],
    ['https://172.31.255.255/hook', false],
    ['https://172.15.0.1/hook', true],
    ['https://172.32.0.1/hook', true],
    ['https://169.254.169.254/latest', false],
    ['https://100.64.0.1/hook', false],
    ['https://[fc00::1]/hook', false],
    ['https://[fe80::1]/hook', false],
    ['https://[::ffff:10.0.0.1]/hook', false],
    ['https://host.local/hook', false],
  ])('%s is public: %s', (url, expected) => {
    expect(isPublicHttpsUrl(url)).toBe(expected);
  });
});

describe('Graph client requests and downloads', () => {
  it('gives every Graph request a signal, so a connection that never answers ends', async () => {
    const seen: RequestInit[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push(init ?? {});
      return url.includes('login.microsoftonline.com')
        ? new Response(TOKEN_JSON, { status: 200 })
        : new Response(JSON.stringify({ value: [] }), { status: 200 });
    });
    const client = createGraphClient({ credentials: CREDENTIALS, fetch });
    await client.listSubscriptions();
    expect(seen).toHaveLength(2);
    for (const init of seen) expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('refuses a recording whose declared size is over the limit, before reading it', async () => {
    const fetch = vi.fn(async (url: string) =>
      url.includes('login.microsoftonline.com')
        ? new Response(TOKEN_JSON, { status: 200 })
        : new Response('x', { status: 200, headers: { 'content-length': String(4 * 1024 ** 3) } }),
    );
    const client = createGraphClient({ credentials: CREDENTIALS, fetch });
    await expect(client.recordingContent({ userId: 'USER-1', meetingId: 'MEET-1' }, 'REC-1')).rejects.toThrow(/too large/);
  });
});

describe('renewDueSubscriptions', () => {
  it('renews the rest when one update fails, skips other resources, and reports both lists', async () => {
    const now = Date.parse('2026-12-20T10:00:00Z');
    const soon = new Date(now + 3_600_000).toISOString();
    const subscriptions: GraphSubscription[] = [
      { id: 'a', resource: 'communications/onlineMeetings/getAllTranscripts', expirationDateTime: soon },
      { id: 'b', resource: 'communications/onlineMeetings/getAllTranscripts', expirationDateTime: soon },
      { id: 'c', resource: 'communications/onlineMeetings/getAllRecordings', expirationDateTime: soon },
      { id: 'x', resource: 'chats/1/messages', expirationDateTime: soon },
    ];
    const client = {
      listSubscriptions: vi.fn(async () => subscriptions),
      updateSubscriptionExpiration: vi.fn(async (id: string, expirationDateTime: string) => {
        if (id === 'b') throw new GraphError('renew subscription: HTTP 404', 404);
        return { id, expirationDateTime };
      }),
    } as unknown as GraphClient;
    const result = await renewDueSubscriptions(client, now, ['communications/*']);
    expect(result.renewed.map((item) => item.id)).toEqual(['a', 'c']);
    expect(result.failed.map((item) => item.id)).toEqual(['b']);
    expect(client.updateSubscriptionExpiration).toHaveBeenCalledTimes(3);
  });
});
