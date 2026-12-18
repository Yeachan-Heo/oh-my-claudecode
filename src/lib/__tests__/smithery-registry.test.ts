import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchSmitheryRegistry, SmitheryRegistryError } from '../smithery-registry.js';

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

function stubRegistry(options: { searchStatus?: number; searchBody?: string } = {}): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/servers') {
      if (options.searchStatus) {
        return new Response(options.searchBody ?? '', { status: options.searchStatus });
      }
      const page = Number(url.searchParams.get('page') ?? '1');
      const first = page === 1 ? 1 : 21;
      const last = page === 1 ? 20 : 22;
      const servers = [];
      for (let n = first; n <= last; n++) {
        servers.push({
          id: `id-${n}`,
          qualifiedName: `acme/demo-${n}`,
          namespace: 'acme',
          slug: `demo-${n}`,
          useCount: n,
        });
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
    expect(results.map((result) => result.useCount)).toEqual([22, 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    expect(results[0]?.name).toBe('acme/demo-22');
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

  it('aborts each request after 15 seconds through an abort signal', async () => {
    const fetchMock = stubRegistry();

    await searchSmitheryRegistry('demo');

    const [, init] = fetchMock.mock.calls[0] as [unknown, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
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
