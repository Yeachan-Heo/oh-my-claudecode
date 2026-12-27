import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildWebSearchTools } from '../../web-search-tools.js';
import { clearCache } from '../cache.js';
import type { FetchInit, FetchLike, WebEnv } from '../types.js';

interface FakeCall {
  url: string;
  init: FetchInit;
}

// A fetch stand-in: records every call and answers with the given body and status.
function fakeFetch(status: number, body: unknown): { calls: FakeCall[]; fetchImpl: FetchLike } {
  const calls: FakeCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return { ok: status >= 200 && status < 300, status, text: async () => text };
  };
  return { calls, fetchImpl };
}

const braveBody = {
  web: {
    results: [
      { title: 'One', url: 'https://example.com/one', description: 'First snippet', page_age: '2026-03-04T10:00:00' },
      { title: 'Two', url: 'https://example.com/two', description: 'Second snippet' },
      { title: 'Three', url: 'https://example.com/three', description: 'Third snippet' },
    ],
  },
};

async function search(env: WebEnv, fetchImpl: FetchLike, args: unknown) {
  const [tool] = buildWebSearchTools(env, fetchImpl);
  return tool.handler(args);
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

beforeEach(() => clearCache());

describe('web_search with Brave', () => {
  it('returns one results row per hit, tagged with the provider', async () => {
    const { calls, fetchImpl } = fakeFetch(200, braveBody);
    const result = await search({ BRAVE_API_KEY: 'k' }, fetchImpl, { query: 'rust async' });
    expect(result.isError).toBeFalsy();
    const text = textOf(result);
    expect(text.split('\n').filter((line) => line.includes('"kind":"results"'))).toHaveLength(3);
    expect(text).toContain('"provider":"brave"');
    expect(text).toContain('"published":"2026-03-04"');
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0].url);
    expect(url.origin + url.pathname).toBe('https://api.search.brave.com/res/v1/web/search');
    expect(url.searchParams.get('q')).toBe('rust async');
    expect(url.searchParams.get('count')).toBe('10');
    expect(calls[0].init.headers?.['X-Subscription-Token']).toBe('k');
  });

  it('answers a repeat of the same query within the cache window without calling the provider', async () => {
    const { calls, fetchImpl } = fakeFetch(200, braveBody);
    const env = { BRAVE_API_KEY: 'k' };
    await search(env, fetchImpl, { query: 'same' });
    const second = await search(env, fetchImpl, { query: 'same' });
    expect(calls).toHaveLength(1);
    expect(textOf(second)).toContain('"cached":true');
  });

  it('calls the provider every time when OMC_WEB_SEARCH_CACHE_MINUTES is 0', async () => {
    const { calls, fetchImpl } = fakeFetch(200, braveBody);
    const env = { BRAVE_API_KEY: 'k', OMC_WEB_SEARCH_CACHE_MINUTES: '0' };
    await search(env, fetchImpl, { query: 'same' });
    await search(env, fetchImpl, { query: 'same' });
    expect(calls).toHaveLength(2);
  });

  it('drops a row whose URL is not http or https', async () => {
    const body = {
      web: {
        results: [
          { title: 'Bad', url: 'javascript:alert(1)', description: 'x' },
          { title: 'Good', url: 'https://example.com/good', description: 'y' },
        ],
      },
    };
    const { fetchImpl } = fakeFetch(200, body);
    const text = textOf(await search({ BRAVE_API_KEY: 'k' }, fetchImpl, { query: 'q' }));
    expect(text).not.toContain('javascript');
    expect(text.split('\n').filter((line) => line.includes('"kind":"results"'))).toHaveLength(1);
  });

  it('reports an error that names the environment variables when no provider is configured', async () => {
    const { calls, fetchImpl } = fakeFetch(200, braveBody);
    const result = await search({}, fetchImpl, { query: 'q' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('BRAVE_API_KEY');
    expect(calls).toHaveLength(0);
  });

  it('calls the provider again once the cache window has passed', async () => {
    const start = Date.parse('2026-01-01T00:00:00Z');
    vi.useFakeTimers();
    try {
      vi.setSystemTime(start);
      const { calls, fetchImpl } = fakeFetch(200, braveBody);
      const env = { BRAVE_API_KEY: 'k' };
      await search(env, fetchImpl, { query: 'same' });
      vi.setSystemTime(start + 15 * 60_000 - 1);
      expect(textOf(await search(env, fetchImpl, { query: 'same' }))).toContain('"cached":true');
      vi.setSystemTime(start + 15 * 60_000);
      await search(env, fetchImpl, { query: 'same' });
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keys the cache by count, so another count calls the provider again', async () => {
    const { calls, fetchImpl } = fakeFetch(200, braveBody);
    const [tool] = buildWebSearchTools({ BRAVE_API_KEY: 'k' }, fetchImpl);
    await tool.handler({ query: 'same', count: 5 });
    const other = await tool.handler({ query: 'same', count: 10 });
    expect(calls).toHaveLength(2);
    expect(textOf(other)).toContain('"cached":false');
  });

  it('does not cache a failed search, so the next call asks the provider again', async () => {
    let attempts = 0;
    const fetchImpl: FetchLike = async () => {
      attempts += 1;
      const failed = attempts === 1;
      return { ok: !failed, status: failed ? 500 : 200, text: async () => (failed ? 'down' : JSON.stringify(braveBody)) };
    };
    const env = { BRAVE_API_KEY: 'k' };
    expect((await search(env, fetchImpl, { query: 'same' })).isError).toBe(true);
    const second = await search(env, fetchImpl, { query: 'same' });
    expect(second.isError).toBeFalsy();
    expect(textOf(second)).toContain('"cached":false');
    expect(attempts).toBe(2);
  });

  it('rejects an empty query before any request is sent', async () => {
    const { calls, fetchImpl } = fakeFetch(200, braveBody);
    const result = await search({ BRAVE_API_KEY: 'k' }, fetchImpl, { query: '' });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});
