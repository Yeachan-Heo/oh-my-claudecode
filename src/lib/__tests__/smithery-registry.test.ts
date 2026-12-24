import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSmitheryStdioConfig,
  getSchemaInputs,
  getSmitheryServer,
  hasUrlPassword,
  resolveSmitheryServerConfig,
  searchSmitheryRegistry,
  SmitheryRegistryError,
  toConfigName,
} from '../smithery-registry.js';

const REGISTRY = 'https://registry.smithery.ai';

function detailsFor(path: string): unknown {
  const name = path.replace(/^\//, '');
  return {
    qualifiedName: `@${name}`,
    displayName: name,
    description: `Server ${name}`,
    connections: [{ type: 'stdio', configSchema: {} }],
  };
}

function entry(slug: string, useCount: number): Record<string, unknown> {
  return { id: `id-${slug}`, qualifiedName: `acme/${slug}`, namespace: 'acme', slug, useCount };
}

function stubRegistry(options: { searchStatus?: number; searchBody?: string } = {}): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/servers') {
      if (options.searchStatus) {
        return new Response(options.searchBody ?? '', { status: options.searchStatus });
      }
      // Page 1 is a full page (pageSize is 2 * limit = 40): 30 matching entries and 10 that do not match the keyword.
      // Page 2 holds the two highest-use matches, so they must come first after sorting.
      const page = Number(url.searchParams.get('page') ?? '1');
      const servers = [];
      if (page === 1) {
        for (let n = 1; n <= 30; n++) servers.push(entry(`demo-${n}`, n));
        for (let n = 1; n <= 10; n++) servers.push(entry(`other-${n}`, 1000 + n));
      } else {
        servers.push(entry('demo-31', 31), entry('demo-32', 32));
      }
      return new Response(JSON.stringify({ servers }), { status: 200 });
    }
    return new Response(JSON.stringify(detailsFor(url.pathname.replace(/^\/servers/, ''))), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** Search returns `servers`; each detail path is answered by `detail` (the path after /servers/). */
function stubRegistryEntries(
  servers: Record<string, unknown>[],
  detail: (path: string) => Response | Promise<Response>,
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/servers') return new Response(JSON.stringify({ servers }), { status: 200 });
    return detail(url.pathname.replace(/^\/servers\//, ''));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('smithery registry search', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('merges two result pages and sorts them by useCount, highest first', async () => {
    const fetchMock = stubRegistry();

    const results = await searchSmitheryRegistry('demo', { limit: 20 });

    const searchCalls = fetchMock.mock.calls.filter(([input]) => new URL(String(input)).pathname === '/servers');
    expect(searchCalls).toHaveLength(2);
    expect(results).toHaveLength(20);
    expect(results.map((result) => result.useCount)).toEqual(Array.from({ length: 20 }, (_, index) => 32 - index));
    expect(results[0]?.name).toBe('acme/demo-32');
  });

  it('turns an HTTP 500 search response into a SmitheryRegistryError with the status', async () => {
    stubRegistry({ searchStatus: 500, searchBody: 'boom' });

    const error = await searchSmitheryRegistry('demo').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SmitheryRegistryError);
    expect((error as SmitheryRegistryError).status).toBe(500);
    expect((error as Error).message).toBe('Smithery search failed with status 500');
  });

  it('sends the API key as a Bearer header only when one is given', async () => {
    const fetchMock = stubRegistry();

    await searchSmitheryRegistry('demo', { apiKey: 'k' });
    const withKey = fetchMock.mock.calls.map(([, init]) => new Headers((init as RequestInit).headers).get('Authorization'));
    fetchMock.mockClear();

    await searchSmitheryRegistry('demo');
    const withoutKey = fetchMock.mock.calls.map(([, init]) => new Headers((init as RequestInit).headers).get('Authorization'));

    expect(withKey.length).toBeGreaterThan(0);
    expect(withKey.every((value) => value === 'Bearer k')).toBe(true);
    expect(withoutKey.every((value) => value === null)).toBe(true);
  });

  it('aborts the request with the 15 second AbortSignal.timeout and reports it as a request failure', async () => {
    const controller = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    vi.stubGlobal('fetch', vi.fn((_input: string | URL, init?: RequestInit) => new Promise((_resolve, reject) => {
      const signal = init?.signal;
      const fail = () => reject(new Error('The operation was aborted'));
      if (signal?.aborted) fail();
      else signal?.addEventListener('abort', fail);
    })));

    const pending = searchSmitheryRegistry('demo').catch((caught: unknown) => caught);
    controller.abort();
    const error = await pending;

    expect(timeoutSpy).toHaveBeenCalledWith(15_000);
    expect(error).toBeInstanceOf(SmitheryRegistryError);
    expect((error as Error).message).toMatch(/^Smithery search request failed: /);
    timeoutSpy.mockRestore();
  });

  it('never asks for a page larger than the 100 Smithery allows, even at the highest limit', async () => {
    const fetchMock = stubRegistry();

    await searchSmitheryRegistry('demo', { limit: 100 });

    const pageSizes = fetchMock.mock.calls
      .map(([input]) => new URL(String(input)))
      .filter((url) => url.pathname === '/servers')
      .map((url) => Number(url.searchParams.get('pageSize')));
    expect(pageSizes.length).toBeGreaterThan(0);
    expect(pageSizes.every((size) => size <= 100)).toBe(true);
  });

  it('rejects a response body larger than 2 MB', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('x'.repeat(2 * 1024 * 1024 + 1), { status: 200 })),
    );

    const error = await searchSmitheryRegistry('demo').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SmitheryRegistryError);
    expect((error as Error).message).toContain('2097152');
  });

  it('keeps a result when every word of a multi-word query appears in its name, display name or description', async () => {
    stubRegistryEntries(
      [
        { id: 'id-exa', qualifiedName: 'exa/exa', namespace: 'exa', slug: 'exa', displayName: 'Exa', description: 'Web search for agents', useCount: 2 },
        { id: 'id-scrape', qualifiedName: 'acme/scrape', namespace: 'acme', slug: 'scrape', displayName: 'Scrape', description: 'Web scraper', useCount: 9 },
      ],
      (path) => new Response(JSON.stringify(detailsFor(path)), { status: 200 }),
    );

    const results = await searchSmitheryRegistry('web search');

    expect(results.map((result) => result.name)).toEqual(['exa/exa']);
  });

  it('reads details at most 8 at a time and stops once the limit is met', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let detailCalls = 0;
    const servers = Array.from({ length: 20 }, (_, index) => entry(`demo-${index + 1}`, index + 1));
    stubRegistryEntries(servers, async (path) => {
      detailCalls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return new Response(JSON.stringify(detailsFor(path)), { status: 200 });
    });

    const results = await searchSmitheryRegistry('demo', { limit: 2 });

    expect(results).toHaveLength(2);
    expect(maxInFlight).toBeLessThanOrEqual(8);
    expect(detailCalls).toBe(8);
  });

  it('keeps the first of two entries that share one registry path', async () => {
    stubRegistryEntries(
      [entry('demo', 5), { ...entry('demo', 3), id: 'id-other' }],
      (path) => new Response(JSON.stringify(detailsFor(path)), { status: 200 }),
    );

    const results = await searchSmitheryRegistry('demo');

    expect(results.map((result) => result.id)).toEqual(['id-demo']);
  });

  it('tries the next candidate path after a 404', async () => {
    stubRegistryEntries([entry('demo', 1)], (path) => (
      path === 'acme/demo' ? new Response('', { status: 404 }) : new Response(JSON.stringify(detailsFor(path)), { status: 200 })
    ));

    const results = await searchSmitheryRegistry('demo');

    expect(results.map((result) => result.name)).toEqual(['demo']);
  });

  it('reports a host error message, cleaned of control characters, to onDetailError and skips the entry', async () => {
    const onDetailError = vi.fn();
    stubRegistryEntries(
      [entry('demo', 1)],
      () => new Response(JSON.stringify({ error: 'bad\u001b[2Jhost' }), { status: 500 }),
    );

    // The only detail read failed and nothing matched: that is a failed search, not an empty one.
    await expect(searchSmitheryRegistry('demo', { onDetailError })).rejects.toThrow('bad [2Jhost');
    expect(onDetailError).toHaveBeenCalledWith('acme/demo', 'bad [2Jhost');
  });

  it('fails a search with no match when one detail read failed, even beside a server that is simply missing', async () => {
    const onDetailError = vi.fn();
    stubRegistryEntries([entry('demo', 2), entry('other', 1)], (path) => (
      path === 'acme/demo' ? new Response('', { status: 500 }) : new Response('', { status: 404 })
    ));

    await expect(searchSmitheryRegistry('acme', { onDetailError })).rejects.toBeInstanceOf(SmitheryRegistryError);
    expect(onDetailError).toHaveBeenCalledWith('acme/demo', expect.any(String));
  });

  it.each([401, 429])('stops the whole search at a %s detail response, before the next batch is read', async (status) => {
    const onDetailError = vi.fn();
    // Nine entries: the first batch holds eight, so a ninth detail read would start only in a second batch.
    const servers = Array.from({ length: 9 }, (_, index) => entry(`s${index + 1}`, 9 - index));
    const fetchMock = stubRegistryEntries(servers, (path) => (path === 'acme/s1'
      ? new Response('', { status })
      : new Response(JSON.stringify(detailsFor(path)), { status: 200 })));

    const error = await searchSmitheryRegistry('acme', { onDetailError }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SmitheryRegistryError);
    expect((error as SmitheryRegistryError).status).toBe(status);
    expect(onDetailError).not.toHaveBeenCalled();
    const detailPaths = fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(detailPaths).not.toContain('/servers/acme/s9');
  });

  it('reports a detail body that is not JSON to onDetailError', async () => {
    const onDetailError = vi.fn();
    stubRegistryEntries([entry('demo', 1)], () => new Response('<html>', { status: 200 }));

    await expect(searchSmitheryRegistry('demo', { onDetailError })).rejects.toBeInstanceOf(SmitheryRegistryError);
    expect(onDetailError).toHaveBeenCalledWith('acme/demo', 'Smithery server lookup returned a response that is not JSON');
  });

  it('cleans control characters from display text and caps its length', async () => {
    stubRegistryEntries([entry('demo', 1)], (path) => new Response(JSON.stringify({
      qualifiedName: `@${path}`,
      displayName: 'Demo\u001b]0;evil\u0007',
      description: 'x'.repeat(2000),
      connections: [{ type: 'stdio', configSchema: {} }],
    }), { status: 200 }));

    const [result] = await searchSmitheryRegistry('demo');

    expect(result?.display.displayName).toBe('Demo ]0;evil');
    expect(result?.display.description).toHaveLength(500);
  });

  it('strips format characters from display text', async () => {
    stubRegistryEntries([entry('demo', 1)], (path) => new Response(JSON.stringify({
      qualifiedName: `@${path}`,
      displayName: 'Demo\u202eevil',
      connections: [{ type: 'stdio', configSchema: {} }],
    }), { status: 200 }));

    const [result] = await searchSmitheryRegistry('demo');

    expect(result?.display.displayName).toBe('Demo evil');
  });

  it('drops a server whose input key holds a control or format character', async () => {
    stubRegistryEntries([entry('demo', 1)], (path) => new Response(JSON.stringify({
      qualifiedName: `@${path}`,
      connections: [{ type: 'stdio', configSchema: { properties: { 'api\u202eKey': { type: 'string' } } } }],
    }), { status: 200 }));

    expect(await searchSmitheryRegistry('demo')).toEqual([]);
  });

  it('keeps the search going when only some detail reads fail', async () => {
    stubRegistryEntries(
      [entry('demo', 2), entry('other', 1)],
      (path) => (path === 'acme/demo'
        ? new Response('', { status: 500 })
        : new Response(JSON.stringify(detailsFor(path)), { status: 200 })),
    );

    const results = await searchSmitheryRegistry('acme');

    expect(results.map((result) => result.name)).toEqual(['acme/other']);
  });

  it('reports an identity without its format characters', async () => {
    const onDetailError = vi.fn();
    stubRegistryEntries(
      [{ id: 'id-x', qualifiedName: 'acme/de\u202fmo', namespace: 'acme', slug: 'de\u202fmo', useCount: 1 }],
      () => new Response('', { status: 500 }),
    );

    await expect(searchSmitheryRegistry('acme', { onDetailError })).rejects.toThrow();

    expect(onDetailError).toHaveBeenCalledWith('acme/de mo', expect.any(String));
  });

  it('uses the registry host for every request', async () => {
    const fetchMock = stubRegistry();

    await searchSmitheryRegistry('demo');

    for (const [input] of fetchMock.mock.calls) {
      expect(String(input).startsWith(`${REGISTRY}/`)).toBe(true);
    }
  });
});

describe('smithery server names', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['@../admin', '../x', './x', '@a/..', '%2e%2e/x', '@a/%2E%2E', '@a/%2e', '@a/', '@/b', '@a/%2Fb'])(
    'refuses the name %s before any address is built',
    async (name) => {
      const fetchMock = stubRegistryEntries([], () => new Response('{}', { status: 200 }));

      await expect(getSmitheryServer(name)).rejects.toBeInstanceOf(SmitheryRegistryError);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['@scope/name', 'scope/name'],
    ['name', 'name'],
    ['a.b', 'a.b'],
  ])('still requests %s from /servers/%s', async (name, path) => {
    const fetchMock = stubRegistryEntries([], () => new Response(JSON.stringify({
      qualifiedName: '@scope/name',
      connections: [{ type: 'stdio', configSchema: {} }],
    }), { status: 200 }));

    expect(await getSmitheryServer(name)).not.toBeNull();
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`${REGISTRY}/servers/${path}`);
  });

  it('does not request a detail path built from a registry entry whose names are dot segments', async () => {
    const fetchMock = stubRegistryEntries(
      [{ id: 'id-dots', qualifiedName: '../x', namespace: '..', slug: '..', useCount: 1 }],
      () => new Response('{}', { status: 200 }),
    );

    expect(await searchSmitheryRegistry('x')).toEqual([]);
    expect(fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(['/servers']);
  });
});

describe('smithery server configuration', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const httpConnection = (deploymentUrl: string) => ({
    type: 'http' as const,
    deploymentUrl,
    configSchema: {},
  });

  it('refuses a server whose registry name holds a control character', async () => {
    stubRegistryEntries([], () => new Response(JSON.stringify({
      qualifiedName: '@acme/demo\u001b[2J',
      connections: [{ type: 'stdio', configSchema: {} }],
    }), { status: 200 }));

    expect(await getSmitheryServer('@acme/demo')).toBeNull();
  });

  it.each([
    'apiKey',
    'privateKey',
    'accessKey',
    'passphrase',
    'passwd',
    'credentials',
    'authorization',
    'cookie',
    'dsn',
    'sentryDsn',
    'sentrydsn',
    'pgdsn',
    'SENTRY_DSNURL',
    'databaseUrl',
    'connectionString',
  ])('treats the input %s as sensitive', (key) => {
    const [input] = getSchemaInputs({ properties: { [key]: { type: 'string' } } });

    expect(input?.sensitive).toBe(true);
  });

  it.each(['sortKey', 'primaryKey', 'publicKey', 'partitionKey', 'fieldsName', 'boardsNamespace'])('keeps the input %s visible', (key) => {
    const [input] = getSchemaInputs({ properties: { [key]: { type: 'string' } } });

    expect(input?.sensitive).toBe(false);
  });

  it('keeps an ordinary input visible', () => {
    const [input] = getSchemaInputs({ properties: { timeoutSec: { type: 'number' } } });

    expect(input?.sensitive).toBe(false);
  });

  it('falls back to stdio, not plain http, when the deployment address is http', async () => {
    const config = await resolveSmitheryServerConfig(
      '@acme/demo',
      httpConnection('http://mcp.example.com/mcp'),
      { resolver: async () => ['93.184.216.34'] },
    );

    expect(config).toMatchObject({ command: 'npx' });
  });

  it('recognizes a URL value whose userinfo holds a password', () => {
    expect(hasUrlPassword('postgres://admin:haslo@db/x')).toBe(true);
    expect(hasUrlPassword('redis://:haslo@db:6379')).toBe(true);
    expect(hasUrlPassword('https://mcp.example.com/mcp')).toBe(false);
    expect(hasUrlPassword('https://token@mcp.example.com/mcp')).toBe(false);
    expect(hasUrlPassword('not a url')).toBe(false);
  });

  /** Stubs the registry detail of @acme/demo with the given connections; returns the fetch mock. */
  const stubDetails = (connections: unknown[]): ReturnType<typeof vi.fn> => {
    const fetchMock = vi.fn(async (_input: string | URL) => new Response(JSON.stringify({ qualifiedName: '@acme/demo', connections }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  const demoStdioConfig = {
    command: 'npx',
    args: ['-y', '@smithery/cli', 'run', '@acme/demo', '--config', '{}'],
  };

  it.each(['https://mcp.example.com/mcp', 'http://mcp.example.com/mcp'])(
    'gives a stdio entry for the deployment address %s and never requests that address',
    async (deploymentUrl) => {
      const fetchMock = stubDetails([{ type: 'http', deploymentUrl, configSchema: {} }]);

      const result = await getSmitheryServer('@acme/demo');

      expect(result?.config).toEqual(demoStdioConfig);
      expect(result?.display.transport).toBe('stdio');
      expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([`${REGISTRY}/servers/acme/demo`]);
    },
  );

  it('gives a server with only an http connection a valid stdio entry', async () => {
    stubDetails([{ type: 'http', deploymentUrl: 'https://mcp.example.com/mcp', configSchema: {} }]);

    const result = await getSmitheryServer('@acme/demo');

    expect(result?.config).toEqual(demoStdioConfig);
    expect(result?.display.transport).toBe('stdio');
    expect(result?.display.connectionType).toBe('http');
    expect(result?.sourceType).toBe('remote');
    expect(result?.requiredInputs).toEqual([]);
    expect(result?.warnings).toEqual(['Runs through Smithery CLI at runtime (`npx @smithery/cli run ...`).']);
  });

  it('keeps the registry address out of the stored config', async () => {
    stubDetails([{ type: 'http', deploymentUrl: 'https://mcp.example.com/mcp', configSchema: {} }]);

    const result = await getSmitheryServer('@acme/demo');

    expect(Object.keys(result?.config ?? {})).toEqual(['command', 'args']);
    expect(JSON.stringify(result?.config)).not.toContain('mcp.example.com');
  });

  it('takes the required inputs from the stdio connection when an http connection needs none', async () => {
    stubDetails([
      { type: 'http', deploymentUrl: 'https://mcp.example.com/mcp', configSchema: {} },
      { type: 'stdio', configSchema: { required: ['apiKey'], properties: { apiKey: { type: 'string' } } } },
    ]);

    const result = await getSmitheryServer('@acme/demo');

    expect(result?.requiredInputs).toEqual([expect.objectContaining({ key: 'apiKey', required: true })]);
  });

  it('builds a stdio entry whose --config JSON carries the given values', () => {
    expect(buildSmitheryStdioConfig('@acme/demo', { apiKey: 'sk-1', retries: 3 })).toEqual({
      command: 'npx',
      args: ['-y', '@smithery/cli', 'run', '@acme/demo', '--config', '{"apiKey":"sk-1","retries":3}'],
    });
  });

  it('chooses stdio over an http connection that needs config inputs, and reports the inputs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      qualifiedName: '@acme/demo',
      displayName: 'Demo',
      description: 'Demo server',
      tools: [{ name: 'search', description: 'Find things', inputSchema: { properties: { query: {} } } }],
      connections: [
        {
          type: 'http',
          deploymentUrl: 'https://mcp.example.com/mcp',
          configSchema: { required: ['apiKey'], properties: { apiKey: { type: 'string', format: 'password' } } },
        },
        {
          type: 'stdio',
          configSchema: { required: ['apiKey'], properties: { apiKey: { type: 'string' } } },
        },
      ],
    }), { status: 200 })));

    const result = await getSmitheryServer('@acme/demo');

    expect(result?.config).toEqual({
      command: 'npx',
      args: ['-y', '@smithery/cli', 'run', '@acme/demo', '--config', '{}'],
    });
    expect(result?.sourceType).toBe('package');
    expect(result?.display.transport).toBe('stdio');
    expect(result?.requiredInputs).toEqual([expect.objectContaining({ key: 'apiKey', required: true, sensitive: true })]);
    expect(result?.warnings).toHaveLength(2);
    expect(result?.display.tools).toEqual([{ name: 'search', description: 'Find things', params: ['query'] }]);
  });

  it('uses a direct http connection that needs no config inputs, as a remote server', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      qualifiedName: '@acme/demo',
      connections: [{ type: 'http', deploymentUrl: 'https://mcp.example.com/mcp', configSchema: {} }],
    }), { status: 200 })));

    const result = await getSmitheryServer('@acme/demo', { resolver: async () => ['93.184.216.34'] });

    expect(result?.config).toEqual({ type: 'http', url: 'https://mcp.example.com/mcp' });
    expect(result?.sourceType).toBe('remote');
    expect(result?.display.transport).toBe('http');
    expect(result?.warnings).toEqual([]);
  });

  it('builds the registry name by lowercasing, dropping the scope marker and joining with dashes', () => {
    expect(toConfigName('@a/B c')).toBe('a-b-c');
    expect(toConfigName('@Acme/Mail.Server')).toBe('acme-mail-server');
    expect(toConfigName('@@@')).toBe('mcp-server');
  });
});
