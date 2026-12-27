/**
 * The x_search tool (OMC_ENABLE_TOOLS=x with an xAI key): argument checks, the call to the xAI client and the degraded
 * flag. The client is replaced by a fake, so no request leaves the test and no real key is used.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callXSearch } from '../x-read/client.js';
import { buildOptInTools } from '../opt-in-tools.js';
import { xSearchPayload, xSearchTools } from '../x-search-tools.js';
import { checkXSearchArgs } from '../x-search/params.js';
import { TOOL_CATEGORIES } from '../../constants/index.js';

vi.mock('../x-read/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../x-read/client.js')>();
  return { ...actual, callXSearch: vi.fn() };
});

const call = vi.mocked(callXSearch);
const xSearch = xSearchTools[0];
const TODAY = new Date().toISOString().slice(0, 10);
const TOMORROW = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

/** A reply whose final answer is `text`, with top-level `citations` as the hosted tool returns them. */
function finalReply(citations: unknown[], text = 'Answer text', body: Record<string, unknown> = {}): unknown {
  return {
    output: [{ type: 'message', phase: 'final_answer', content: [{ type: 'output_text', text }] }],
    citations,
    ...body,
  };
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

beforeEach(() => {
  call.mockReset();
  call.mockResolvedValue(finalReply([]));
});

describe('registration', () => {
  it('registers x_read only, without a key', () => {
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'x' }).map((t) => t.name)).toEqual(['x_read']);
  });

  it('registers x_search next to x_read when OMC_X_API_KEY is set', () => {
    const registered = buildOptInTools({ OMC_ENABLE_TOOLS: 'x', OMC_X_API_KEY: 'key' });
    expect(registered.map((t) => t.name)).toEqual(['x_read', 'x_search']);
    expect(registered.every((t) => t.category === TOOL_CATEGORIES.X)).toBe(true);
  });

  it('registers x_search when only XAI_API_KEY is set', () => {
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'x', XAI_API_KEY: 'key' }).map((t) => t.name)).toContain('x_search');
  });

  it('registers nothing while the group is off, even with a key', () => {
    expect(buildOptInTools({ OMC_X_API_KEY: 'key' }).map((t) => t.name)).not.toContain('x_search');
  });

  it('marks the tool read-only and open-world', () => {
    expect(xSearch.annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
  });
});

describe('argument checks', () => {
  it('refuses a from_date after today (UTC) without a call', async () => {
    const result = await xSearch.handler({ query: 'news', from_date: TOMORROW });
    expect(result.isError).toBe(true);
    expect(call).not.toHaveBeenCalled();
  });

  it('refuses allowed_x_handles together with excluded_x_handles without a call', async () => {
    const result = await xSearch.handler({ query: 'news', allowed_x_handles: ['a'], excluded_x_handles: ['b'] });
    expect(result.isError).toBe(true);
    expect(call).not.toHaveBeenCalled();
  });

  it('refuses more than 10 handles without a call', async () => {
    const handles = Array.from({ length: 11 }, (_, i) => `user${i}`);
    const result = await xSearch.handler({ query: 'news', allowed_x_handles: handles });
    expect(result.isError).toBe(true);
    expect(call).not.toHaveBeenCalled();
  });

  it('strips a leading @ from a handle', async () => {
    await xSearch.handler({ query: 'news', allowed_x_handles: ['@xai'] });
    expect(call.mock.calls[0][0].tools).toEqual([{ type: 'x_search', allowed_x_handles: ['xai'] }]);
  });

  it('refuses a to_date before from_date and a date that is not a calendar day', async () => {
    expect((await xSearch.handler({ query: 'q', from_date: '2026-05-10', to_date: '2026-05-09' })).isError).toBe(true);
    expect((await xSearch.handler({ query: 'q', from_date: '2026-02-30' })).isError).toBe(true);
    expect((await xSearch.handler({ query: 'q', to_date: '10.05.2026' })).isError).toBe(true);
    expect(call).not.toHaveBeenCalled();
  });

  it('refuses an empty query without a call', async () => {
    expect((await xSearch.handler({ query: '  ' })).isError).toBe(true);
    expect((await xSearch.handler({})).isError).toBe(true);
    expect(call).not.toHaveBeenCalled();
  });

  it('sends the x_search tool with its filters and a 180 s timeout', async () => {
    await xSearch.handler({
      query: 'news',
      from_date: TODAY,
      enable_image_understanding: true,
      enable_video_understanding: false,
    });
    const sent = call.mock.calls[0][0];
    expect(sent.tools).toEqual([
      {
        type: 'x_search',
        from_date: TODAY,
        enable_image_understanding: true,
        enable_video_understanding: false,
      },
    ]);
    expect(sent.timeoutMs).toBe(180_000);
  });
});

describe('handler', () => {
  it('frames the answer and the flags as untrusted text', async () => {
    call.mockResolvedValue(finalReply([{ url: 'https://x.com/a/status/1' }, { url: 'https://x.com/b/status/2' }]));
    const result = await xSearch.handler({ query: 'news' });
    const text = textOf(result);
    expect(result.isError).toBeFalsy();
    expect(text).toContain('"answer": "Answer text"');
    expect(text).toContain('"degraded": false');
    expect(text).toContain('--- UNTRUSTED CLI RESPONSE (x_search:x) ---');
    expect(text).toContain('--- END UNTRUSTED CLI RESPONSE ---');
  });

  it('is an error when the final answer is empty, and says so', async () => {
    call.mockResolvedValue({ output: [{ type: 'message', phase: 'final_answer', content: [] }], citations: [] });
    const result = await xSearch.handler({ query: 'news' });
    expect(result.isError).toBe(true);
  });

  it('caps a long answer and says how many bytes were cut', async () => {
    call.mockResolvedValue(finalReply([], 'a'.repeat(20 * 1024)));
    const text = textOf(await xSearch.handler({ query: 'news' }));
    expect(text).toContain('bytes cut');
    expect(Buffer.byteLength(text)).toBeLessThan(10 * 1024);
  });

  it('returns a client error as an error result', async () => {
    call.mockRejectedValue(new Error('xAI returned HTTP 500: boom'));
    const result = await xSearch.handler({ query: 'news' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('HTTP 500');
  });
});

describe('xSearchPayload', () => {
  const filtered = { allowed_x_handles: ['jack'], from_date: TODAY };

  it('keeps the two citations and is not degraded', () => {
    const payload = xSearchPayload(finalReply([{ url: 'a' }, { url: 'b' }]), filtered, 'grok', 'text');
    expect(payload.citations).toHaveLength(2);
    expect(payload.degraded).toBe(false);
    expect(payload.degraded_reason).toBeNull();
  });

  it('is degraded when a narrowing filter was set and no citation came back, and names the filters', () => {
    const payload = xSearchPayload(finalReply([]), filtered, 'grok', 'text');
    expect(payload.degraded).toBe(true);
    expect(payload.degraded_reason).toContain('allowed_x_handles');
    expect(payload.degraded_reason).toContain('from_date');
  });

  it('is not degraded without a narrowing filter, even with no citation', () => {
    const payload = xSearchPayload(finalReply([]), { enable_image_understanding: true }, 'grok', 'text');
    expect(payload.degraded).toBe(false);
    expect(payload.degraded_reason).toBeNull();
  });

  it('is not degraded when only the answer body carries a citation', () => {
    const body = {
      output: [
        {
          type: 'message',
          phase: 'final_answer',
          content: [
            {
              type: 'output_text',
              text: 'x',
              annotations: [{ type: 'url_citation', url: 'https://x.com/a/status/1', title: 't', start_index: 0, end_index: 1 }],
            },
          ],
        },
      ],
      citations: [],
    };
    const payload = xSearchPayload(body, filtered, 'grok', 'x');
    expect(payload.inline_citations).toEqual([
      { url: 'https://x.com/a/status/1', title: 't', start_index: 0, end_index: 1 },
    ]);
    expect(payload.degraded).toBe(false);
  });
});

describe('x_search argument checks', () => {
  it('refuses a handle that is not an X username', () => {
    const check = checkXSearchArgs({ query: 'news', allowed_x_handles: ['foo bar'] });
    expect(check.ok).toBe(false);
    expect(check.ok ? '' : check.error).toContain('not a valid handle');
  });

  it('keeps one copy of a handle given twice, with and without @', () => {
    const check = checkXSearchArgs({ query: 'news', allowed_x_handles: ['alpha', '@alpha'] });
    expect(check.ok).toBe(true);
    expect(check.ok ? check.filters.allowed_x_handles : undefined).toEqual(['alpha']);
  });

  it('does not tell the model to put from:handle into the query', () => {
    expect(xSearchTools[0].description).not.toContain('from:handle');
  });
});

describe('callXSearch timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('keeps a call with a 180 s timeout open past 60 s, and gives up at 180 s', async () => {
    vi.useFakeTimers();
    vi.stubEnv('OMC_X_API_KEY', 'test-key');
    // A fetch that never answers: it fails only when its signal aborts.
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const real = await vi.importActual<typeof import('../x-read/client.js')>('../x-read/client.js');
    let outcome: string | undefined;
    const pending = real
      .callXSearch({ input: 'q', tools: [], model: 'grok-test', timeoutMs: 180_000 })
      .then(
        () => {
          outcome = 'resolved';
        },
        (error: Error) => {
          outcome = error.message;
        },
      );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(120_000);
    await pending;
    expect(outcome).toBe('xAI did not answer within 180 s');
  });
});
