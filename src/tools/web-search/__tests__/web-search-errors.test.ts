import { beforeEach, describe, expect, it } from 'vitest';
import { buildWebSearchTools } from '../../web-search-tools.js';
import { clearCache } from '../cache.js';
import type { FetchLike } from '../types.js';

function replying(status: number, body: string): FetchLike {
  return async () => ({ ok: status >= 200 && status < 300, status, text: async () => body });
}

async function brave(fetchImpl: FetchLike, env: NodeJS.ProcessEnv = { BRAVE_API_KEY: 'brave-secret-key' }) {
  const [tool] = buildWebSearchTools({ OMC_WEB_SEARCH_CACHE_MINUTES: '0', ...env }, fetchImpl);
  return tool.handler({ query: 'q' });
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

beforeEach(() => clearCache());

describe('web_search errors', () => {
  it('reports the HTTP status and the error body, and masks a key that the body echoes', async () => {
    const result = await brave(replying(401, '{"error":"invalid key brave-secret-key"}'));
    const text = textOf(result);
    expect(result.isError).toBe(true);
    expect(text).toContain('HTTP 401');
    expect(text).toContain('[redacted]');
    expect(text).not.toContain('brave-secret-key');
    expect(text).toContain('"provider":"brave"');
    expect(text).toContain('"status":401');
  });

  it('shows at most 200 characters of the error body', async () => {
    const result = await brave(replying(500, 'e'.repeat(1000)));
    const text = textOf(result);
    expect(text).toContain('HTTP 500: ');
    expect(text).not.toMatch(/e{201}/);
  });

  it('masks a key that a network error message carries', async () => {
    const fetchImpl: FetchLike = async () => {
      throw new Error('connect failed for brave-secret-key');
    };
    const result = await brave(fetchImpl);
    const text = textOf(result);
    expect(result.isError).toBe(true);
    expect(text).toContain('request failed: connect failed for [redacted]');
    expect(text).not.toContain('brave-secret-key');
  });

  it('reports a 200 body that is not JSON as an error', async () => {
    const result = await brave(replying(200, '<html>not json</html>'));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('the response is not JSON');
  });

  it('reports an HTTP error without a body as the status alone', async () => {
    const result = await brave(replying(503, ''));
    expect(textOf(result)).toContain('"message":"HTTP 503"');
  });
});
