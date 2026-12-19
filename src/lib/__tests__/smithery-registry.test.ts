import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveSmitheryServerConfig, searchSmitheryRegistry, SmitheryRegistryError, toConfigName } from '../smithery-registry.js';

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

  it('uses the registry host for every request', async () => {
    const fetchMock = stubRegistry();

    await searchSmitheryRegistry('demo');

    for (const [input] of fetchMock.mock.calls) {
      expect(String(input).startsWith(`${REGISTRY}/`)).toBe(true);
    }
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

  it('uses a direct http connection only when the address passes the public-address guard', async () => {
    const config = await resolveSmitheryServerConfig(
      '@acme/demo',
      httpConnection('https://mcp.example.com/mcp'),
      { resolver: async () => ['93.184.216.34'] },
    );

    expect(config).toEqual({ type: 'http', url: 'https://mcp.example.com/mcp' });
  });

  it('falls back to stdio when the deployment is the cloud metadata address', async () => {
    const config = await resolveSmitheryServerConfig(
      '@acme/demo',
      httpConnection('http://169.254.169.254/'),
      { resolver: async () => ['93.184.216.34'] },
    );

    expect(config).toEqual({
      command: 'npx',
      args: ['-y', '@smithery/cli', 'run', '@acme/demo', '--config', '{}'],
    });
  });

  it('falls back to stdio when the deployment name resolves to a private address', async () => {
    const config = await resolveSmitheryServerConfig(
      '@acme/demo',
      httpConnection('https://mcp.example.com/mcp'),
      { resolver: async () => ['10.0.0.1'] },
    );

    expect(config).toMatchObject({ command: 'npx' });
  });

  it('builds the registry name by lowercasing, dropping the scope marker and joining with dashes', () => {
    expect(toConfigName('@a/B c')).toBe('a-b-c');
    expect(toConfigName('@Acme/Mail.Server')).toBe('acme-mail-server');
    expect(toConfigName('@@@')).toBe('mcp-server');
  });
});
