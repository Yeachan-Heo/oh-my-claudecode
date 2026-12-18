import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMcpSearch } from '../mcp-registry.js';

function stubSearch(status = 200): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname !== '/servers') {
      return new Response(JSON.stringify({ qualifiedName: '@acme/demo', displayName: 'Demo', connections: [{ type: 'stdio', configSchema: {} }] }), { status: 200 });
    }
    if (status !== 200) return new Response('boom', { status });
    const servers = [{ id: 'id-1', qualifiedName: 'acme/demo', namespace: 'acme', slug: 'demo', useCount: 7, verified: true }];
    return new Response(JSON.stringify({ servers }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('omc mcp search', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('sends Authorization Bearer with the key from OMC_SMITHERY_API_KEY', async () => {
    vi.stubEnv('OMC_SMITHERY_API_KEY', 'k');
    const fetchMock = stubSearch();

    await runMcpSearch('demo', {});

    const headers = fetchMock.mock.calls.map(([, init]) => new Headers((init as RequestInit).headers).get('Authorization'));
    expect(headers.length).toBeGreaterThan(0);
    expect(headers.every((value) => value === 'Bearer k')).toBe(true);
  });

  it('sends no Authorization header when OMC_SMITHERY_API_KEY is unset', async () => {
    vi.stubEnv('OMC_SMITHERY_API_KEY', undefined);
    const fetchMock = stubSearch();

    await runMcpSearch('demo', {});

    const headers = fetchMock.mock.calls.map(([, init]) => new Headers((init as RequestInit).headers).get('Authorization'));
    expect(headers.every((value) => value === null)).toBe(true);
  });

  it('prints a readable error and returns exit code 1 when the registry answers 500', async () => {
    stubSearch(500);

    const code = await runMcpSearch('demo', {});

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Smithery search failed with status 500'));
  });

  it('prints results as JSON with name, useCount, connection type and requiredInputs', async () => {
    stubSearch();

    const code = await runMcpSearch('demo', { json: true });

    expect(code).toBe(0);
    const printed = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as Array<Record<string, unknown>>;
    expect(printed).toHaveLength(1);
    expect(printed[0]).toMatchObject({
      name: 'acme/demo',
      requiredInputs: [],
      warnings: expect.any(Array),
      display: expect.objectContaining({ useCount: 7, connectionType: 'stdio' }),
    });
  });
});
