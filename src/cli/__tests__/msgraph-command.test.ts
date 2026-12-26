import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { msgraphCommand } from '../commands/msgraph.js';

const CLIENT_STATE = 'state-cli-value';
const SECRET = 'app-secret-value';
const ENV = {
  MSGRAPH_TENANT_ID: 'contoso.onmicrosoft.com',
  MSGRAPH_CLIENT_ID: 'app-client-id',
  MSGRAPH_CLIENT_SECRET: SECRET,
  OMC_MSGRAPH_CLIENT_STATE: CLIENT_STATE,
  OMC_MSGRAPH_ACCEPTED_RESOURCES: 'communications/onlineMeetings*',
  OMC_MSGRAPH_PORT: '8787',
};
const NOW = Date.parse('2026-12-18T10:00:00.000Z');
const HOUR = 3_600_000;
const TOKEN_URL = 'https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token';

let saved: NodeJS.ProcessEnv;
let out: string[];
let err: string[];

beforeEach(() => {
  saved = { ...process.env };
  Object.assign(process.env, ENV);
  delete process.env.OMC_MSGRAPH_BIND;
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    err.push(args.map(String).join(' '));
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
  for (const name of Object.keys(process.env)) {
    if (!(name in saved)) delete process.env[name];
  }
  Object.assign(process.env, saved);
});

function graphFetch(routes: (url: string, init?: RequestInit) => Response) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === TOKEN_URL) return new Response(JSON.stringify({ access_token: 'token-1', expires_in: 3599 }), { status: 200 });
    return routes(url, init);
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function run(args: string[]) {
  return msgraphCommand().parseAsync(args, { from: 'user' });
}

describe('omc msgraph', () => {
  it('subscribe sends the notification URL and the client state to Graph and prints the subscription without the state', async () => {
    const fetch = graphFetch(() =>
      new Response(JSON.stringify({ id: 'sub-cli', resource: 'R', expirationDateTime: '2026-12-21T10:00:00Z' }), { status: 201 }),
    );
    await run(['subscribe', '--resource', 'communications/onlineMeetings/getAllTranscripts', '--url', 'https://hooks.example.com/msgraph']);

    const post = fetch.mock.calls.find(([url]) => String(url).endsWith('/subscriptions'));
    expect(JSON.parse(String((post?.[1] as RequestInit | undefined)?.body ?? ''))).toMatchObject({
      notificationUrl: 'https://hooks.example.com/msgraph',
      lifecycleNotificationUrl: 'https://hooks.example.com/msgraph',
      clientState: CLIENT_STATE,
      changeType: 'created',
    });
    const printed = out.join('\n');
    expect(printed).toContain('sub-cli');
    expect(printed).not.toContain(CLIENT_STATE);
    expect(process.exitCode).toBeUndefined();
  });

  it('subscribe refuses a notification URL that is not public https, and calls nothing', async () => {
    const fetch = graphFetch(() => new Response('{}', { status: 201 }));
    await run(['subscribe', '--resource', 'communications/onlineMeetings/getAllTranscripts', '--url', 'http://hooks.example.com/msgraph']);
    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toMatch(/public https/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('maintain renews each subscription that expires within 24 hours, whatever its resource', async () => {
    const fetch = graphFetch((url, init) => {
      if (init?.method === 'PATCH') return new Response(JSON.stringify({ id: 'soon' }), { status: 200 });
      if (url.endsWith('/subscriptions')) {
        return new Response(
          JSON.stringify({
            value: [
              {
                id: 'soon',
                resource: 'communications/onlineMeetings/getAllTranscripts',
                expirationDateTime: new Date(NOW + 10 * HOUR).toISOString(),
              },
              {
                id: 'other',
                resource: 'chats/1/messages',
                expirationDateTime: new Date(NOW + 5 * HOUR).toISOString(),
              },
              {
                id: 'later',
                resource: 'communications/onlineMeetings/getAllTranscripts',
                expirationDateTime: new Date(NOW + 60 * HOUR).toISOString(),
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    });
    await run(['maintain']);
    const patches = fetch.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');
    expect(patches.map(([url]) => String(url))).toEqual([
      'https://graph.microsoft.com/v1.0/subscriptions/soon',
      'https://graph.microsoft.com/v1.0/subscriptions/other',
    ]);
    expect(out.join('\n')).toContain('soon');
    expect(out.join('\n')).not.toContain('later');
  });

  it('maintain names a failed renewal and exits 1', async () => {
    graphFetch((url, init) => {
      if (init?.method === 'PATCH') return new Response(JSON.stringify({ error: { code: 'NotFound' } }), { status: 404 });
      return new Response(JSON.stringify({ value: [{ id: 'soon', expirationDateTime: new Date(NOW + HOUR).toISOString() }] }), {
        status: 200,
      });
    });
    await run(['maintain']);
    expect(process.exitCode).toBe(1);
    expect(out.join('\n')).toContain('soon');
  });

  it('list prints the subscriptions and never the client state', async () => {
    graphFetch(() => new Response(JSON.stringify({ value: [{ id: 'sub-l', resource: 'R', expirationDateTime: '2026-12-21T10:00:00Z' }] }), { status: 200 }));
    await run(['list']);
    expect(out.join('\n')).toContain('sub-l');
    expect(out.join('\n')).not.toContain(CLIENT_STATE);
  });

  it('token-health prints when the token expires and no token', async () => {
    graphFetch(() => new Response('{}', { status: 404 }));
    await run(['token-health']);
    const printed = out.join('\n');
    expect(printed).toContain('expiresAt');
    expect(printed).not.toContain('token-1');
    expect(process.exitCode).toBeUndefined();
  });

  it('validate reports a missing client state and sets a failing exit code', async () => {
    delete process.env.OMC_MSGRAPH_CLIENT_STATE;
    const fetch = graphFetch(() => new Response('{}', { status: 404 }));
    await run(['validate']);
    expect(process.exitCode).toBe(1);
    expect(err.join('\n')).toContain('OMC_MSGRAPH_CLIENT_STATE');
    expect(fetch).not.toHaveBeenCalled();
  });
});
