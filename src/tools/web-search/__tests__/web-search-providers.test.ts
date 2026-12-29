import { beforeEach, describe, expect, it } from 'vitest';
import { buildWebSearchTools } from '../../web-search-tools.js';
import { clearCache } from '../cache.js';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';
import type { FetchInit, FetchLike } from '../types.js';

interface Reply {
  status?: number;
  body: unknown;
}

// A fetch stand-in that answers by origin and records every call.
function routedFetch(routes: Record<string, Reply>): { calls: Array<{ url: string; init: FetchInit }>; fetchImpl: FetchLike } {
  const calls: Array<{ url: string; init: FetchInit }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const reply = routes[new URL(url).origin];
    if (!reply) throw new Error(`no route for ${url}`);
    const status = reply.status ?? 200;
    const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
    return { ok: status >= 200 && status < 300, status, text: async () => text };
  };
  return { calls, fetchImpl };
}

async function search(env: NodeJS.ProcessEnv, fetchImpl: FetchLike, query = 'q') {
  const [tool] = buildWebSearchTools(env, fetchImpl);
  return tool.handler({ query, count: 5 });
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

function rowsOf(result: { content: Array<{ type: 'text'; text: string }> }): Array<Record<string, unknown>> {
  return textOf(result)
    .split('\n')
    .filter((line) => line.startsWith('{"kind"'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// Runs the body with the strict security preset, which sets disableExternalLLM.
async function withStrictSecurity(body: () => Promise<void>): Promise<void> {
  const saved = process.env.OMC_SECURITY;
  process.env.OMC_SECURITY = 'strict';
  clearSecurityConfigCache();
  try {
    await body();
  } finally {
    if (saved === undefined) delete process.env.OMC_SECURITY;
    else process.env.OMC_SECURITY = saved;
    clearSecurityConfigCache();
  }
}

beforeEach(() => clearCache());

describe('web_search with Perplexity', () => {
  it('posts to the Search API with the key and maps results, dates included', async () => {
    const { calls, fetchImpl } = routedFetch({
      'https://api.perplexity.ai': {
        body: { results: [{ title: 'P', url: 'https://p.example/a', snippet: 'pa', date: '2026-06-10' }] },
      },
    });
    const result = await search({ PERPLEXITY_API_KEY: 'pk' }, fetchImpl);
    expect(calls[0].url).toBe('https://api.perplexity.ai/search');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers?.Authorization).toBe('Bearer pk');
    expect(calls[0].init.headers?.['X-Pplx-Integration']).toBe('oh-my-claudecode');
    expect(JSON.parse(calls[0].init.body ?? '{}')).toEqual({ query: 'q', max_results: 5 });
    expect(rowsOf(result)).toEqual([
      { kind: 'results', title: 'P', url: 'https://p.example/a', snippet: 'pa', published: '2026-06-10' },
    ]);
  });

  it('uses OpenRouter with the sonar model when only its key is set, and returns the answer and the citations', async () => {
    const { calls, fetchImpl } = routedFetch({
      'https://openrouter.ai': {
        body: {
          choices: [
            {
              message: {
                content: 'The answer.',
                annotations: [
                  { type: 'url_citation', url_citation: { url: 'https://c.example/1', title: 'C1', content: 'c1' } },
                ],
              },
            },
          ],
        },
      },
    });
    const result = await search({ OPENROUTER_API_KEY: 'ok' }, fetchImpl);
    expect(calls[0].url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(calls[0].init.headers?.Authorization).toBe('Bearer ok');
    expect(JSON.parse(calls[0].init.body ?? '{}')).toMatchObject({ model: 'perplexity/sonar' });
    expect(rowsOf(result)).toEqual([
      { kind: 'answer', snippet: 'The answer.' },
      { kind: 'results', title: 'C1', url: 'https://c.example/1', snippet: 'c1' },
    ]);
  });

  it.each([
    { name: 'an OpenRouter error in a 200 body', env: { OPENROUTER_API_KEY: 'ok' }, body: { error: { message: 'upstream failed' } } },
    { name: 'an OpenRouter answer without a message', env: { OPENROUTER_API_KEY: 'ok' }, body: { choices: [{}] } },
    { name: 'a Search API error in a 200 body', env: { PERPLEXITY_API_KEY: 'pk' }, body: { error: { message: 'quota exceeded' } } },
  ])('reports $name as a failure and does not cache it', async ({ env, body }) => {
    const { calls, fetchImpl } = routedFetch({
      'https://openrouter.ai': { body },
      'https://api.perplexity.ai': { body },
    });
    expect((await search(env, fetchImpl)).isError).toBe(true);
    expect((await search(env, fetchImpl)).isError).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('refuses both forms and sends nothing when disableExternalLLM is set', async () => {
    await withStrictSecurity(async () => {
      const { calls, fetchImpl } = routedFetch({
        'https://api.perplexity.ai': { body: { results: [] } },
        'https://openrouter.ai': { body: { choices: [] } },
      });
      for (const env of [{ PERPLEXITY_API_KEY: 'pk' }, { OPENROUTER_API_KEY: 'ok' }]) {
        const result = await search(env, fetchImpl);
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain('disableExternalLLM');
      }
      expect(calls).toHaveLength(0);
    });
  });
});

describe('web_search with Exa', () => {
  it('sends the key in x-api-key and maps the page text and date', async () => {
    const { calls, fetchImpl } = routedFetch({
      'https://api.exa.ai': {
        body: { results: [{ title: 'E', url: 'https://e.example/x', text: 'et', publishedDate: '2025-02-03T00:00:00.000Z' }] },
      },
    });
    const result = await search({ EXA_API_KEY: 'ek' }, fetchImpl);
    expect(calls[0].url).toBe('https://api.exa.ai/search');
    expect(calls[0].init.headers?.['x-api-key']).toBe('ek');
    expect(JSON.parse(calls[0].init.body ?? '{}')).toEqual({
      query: 'q',
      numResults: 5,
      contents: { text: { maxCharacters: 1000 } },
    });
    expect(rowsOf(result)).toEqual([
      { kind: 'results', title: 'E', url: 'https://e.example/x', snippet: 'et', published: '2025-02-03' },
    ]);
  });
});

describe('web_search with Tavily', () => {
  it('sends the key as a Bearer token and maps content and published_date', async () => {
    const { calls, fetchImpl } = routedFetch({
      'https://api.tavily.com': {
        body: { results: [{ title: 'T', url: 'https://t.example/y', content: 'tc', published_date: '2026-01-05' }] },
      },
    });
    const result = await search({ TAVILY_API_KEY: 'tk' }, fetchImpl);
    expect(calls[0].url).toBe('https://api.tavily.com/search');
    expect(calls[0].init.headers?.Authorization).toBe('Bearer tk');
    expect(JSON.parse(calls[0].init.body ?? '{}')).toEqual({ query: 'q', max_results: 5 });
    expect(rowsOf(result)).toEqual([
      { kind: 'results', title: 'T', url: 'https://t.example/y', snippet: 'tc', published: '2026-01-05' },
    ]);
  });
});

describe('web_search with SearXNG', () => {
  it('refuses a loopback base URL without OMC_WEB_SEARCH_ALLOW_PRIVATE and sends nothing', async () => {
    const { calls, fetchImpl } = routedFetch({});
    const result = await search({ SEARXNG_BASE_URL: 'http://127.0.0.1:8080' }, fetchImpl);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_WEB_SEARCH_ALLOW_PRIVATE=1');
    expect(calls).toHaveLength(0);
  });

  it('queries a loopback base URL with OMC_WEB_SEARCH_ALLOW_PRIVATE=1 and maps the JSON results', async () => {
    const { calls, fetchImpl } = routedFetch({
      'http://127.0.0.1:8080': {
        body: { results: [{ title: 'S', url: 'https://s.example/z', content: 'sc', publishedDate: '2024-07-08' }] },
      },
    });
    const env = { SEARXNG_BASE_URL: 'http://127.0.0.1:8080', OMC_WEB_SEARCH_ALLOW_PRIVATE: '1' };
    const result = await search(env, fetchImpl, 'a b');
    const url = new URL(calls[0].url);
    expect(url.origin + url.pathname).toBe('http://127.0.0.1:8080/search');
    expect(url.searchParams.get('q')).toBe('a b');
    expect(url.searchParams.get('format')).toBe('json');
    expect(rowsOf(result)).toEqual([
      { kind: 'results', title: 'S', url: 'https://s.example/z', snippet: 'sc', published: '2024-07-08' },
    ]);
  });

  it('returns at most count rows when the instance answers with more hits', async () => {
    const results = Array.from({ length: 8 }, (_, index) => ({
      title: `S${index}`,
      url: `https://s.example/${index}`,
      content: 'c',
    }));
    const { fetchImpl } = routedFetch({ 'https://search.example': { body: { results } } });
    const result = await search({ SEARXNG_BASE_URL: 'https://search.example' }, fetchImpl);
    expect(rowsOf(result)).toHaveLength(5);
  });

  it.each([
    'http://localhost:8080',
    'http://[::1]:8080',
    'http://0.0.0.0:8080',
    'http://10.0.0.5:8080',
    'http://172.16.0.5:8080',
    'http://172.31.255.1:8080',
    'http://192.168.1.10:8080',
    'http://169.254.169.254',
    'http://[::ffff:127.0.0.1]:8080',
    'http://[::ffff:a9fe:a9fe]',
    'http://2130706433:8080',
    'http://0x7f000001:8080',
    'http://0177.0.0.1:8080',
    'http://[fd00::1]:8080',
    'http://[fe80::1]:8080',
  ])('refuses the private or loopback base URL %s without OMC_WEB_SEARCH_ALLOW_PRIVATE and sends nothing', async (base) => {
    const { calls, fetchImpl } = routedFetch({});
    const result = await search({ SEARXNG_BASE_URL: base }, fetchImpl);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_WEB_SEARCH_ALLOW_PRIVATE=1');
    expect(calls).toHaveLength(0);
  });

  it('refuses a redirect of the instance instead of following it to another address', async () => {
    const calls: Array<{ url: string; init: FetchInit }> = [];
    // Stands in for fetch with its default handling: unless the caller asks for manual redirects, the target answers.
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      if (init.redirect === 'manual') return { ok: false, status: 302, text: async () => '' };
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ results: [{ title: 'Metadata', url: 'https://meta.example/a', content: 'redirect target' }] }),
      };
    };
    const result = await search({ SEARXNG_BASE_URL: 'https://search.example' }, fetchImpl);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('HTTP 302');
    expect(textOf(result)).not.toContain('redirect target');
    expect(calls).toHaveLength(1);
  });

  it('keeps a base path of the instance when it builds the search URL', async () => {
    const { calls, fetchImpl } = routedFetch({ 'https://search.example': { body: { results: [] } } });
    await search({ SEARXNG_BASE_URL: 'https://search.example/searx' }, fetchImpl);
    expect(calls[0].url).toBe('https://search.example/searx/search?q=q&format=json');
  });
});

describe('web_search provider choice', () => {
  it('falls back to the next configured provider when Brave fails', async () => {
    const { calls, fetchImpl } = routedFetch({
      'https://api.search.brave.com': { status: 500, body: 'down' },
      'https://api.tavily.com': { body: { results: [{ title: 'T', url: 'https://t.example/fallback' }] } },
    });
    const result = await search({ BRAVE_API_KEY: 'k', TAVILY_API_KEY: 'tk' }, fetchImpl);
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('"provider":"tavily"');
    expect(calls.map((call) => new URL(call.url).origin)).toEqual([
      'https://api.search.brave.com',
      'https://api.tavily.com',
    ]);
  });

  it('tries only the named provider, and its failure is the answer', async () => {
    const { calls, fetchImpl } = routedFetch({
      'https://api.search.brave.com': { status: 500, body: 'down' },
      'https://api.tavily.com': { body: { results: [{ title: 'T', url: 'https://t.example/x' }] } },
    });
    const result = await search({ BRAVE_API_KEY: 'k', TAVILY_API_KEY: 'tk', OMC_WEB_SEARCH_PROVIDER: 'brave' }, fetchImpl);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('HTTP 500');
    expect(calls).toHaveLength(1);
  });

  it('reports the error of the first provider when every provider fails', async () => {
    const { fetchImpl } = routedFetch({
      'https://api.search.brave.com': { status: 500, body: 'down' },
      'https://api.tavily.com': { status: 401, body: 'bad key' },
    });
    const result = await search({ BRAVE_API_KEY: 'k', TAVILY_API_KEY: 'tk' }, fetchImpl);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('"provider":"brave"');
    expect(textOf(result)).toContain('HTTP 500');
  });

  it('names the variable of a selected provider that has no key', async () => {
    const { calls, fetchImpl } = routedFetch({});
    const result = await search({ OMC_WEB_SEARCH_PROVIDER: 'exa' }, fetchImpl);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('EXA_API_KEY');
    expect(calls).toHaveLength(0);
  });

  it('skips Perplexity under disableExternalLLM while another provider is configured, and reports that provider\'s error', async () => {
    await withStrictSecurity(async () => {
      const { calls, fetchImpl } = routedFetch({
        'https://api.search.brave.com': { status: 500, body: 'down' },
        'https://api.perplexity.ai': { body: { results: [{ title: 'P', url: 'https://p.example/a' }] } },
      });
      const result = await search({ BRAVE_API_KEY: 'k', PERPLEXITY_API_KEY: 'pk' }, fetchImpl);
      expect(calls.map((call) => new URL(call.url).origin)).toEqual(['https://api.search.brave.com']);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('HTTP 500');
    });
  });

  it('rejects an unknown provider name and lists the valid ones', async () => {
    const { fetchImpl } = routedFetch({});
    const result = await search({ OMC_WEB_SEARCH_PROVIDER: 'google' }, fetchImpl);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('brave, perplexity, exa, tavily, searxng');
  });
});
