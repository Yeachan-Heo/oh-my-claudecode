/**
 * The x_read tool (OMC_ENABLE_TOOLS=x), its URL reading and its xAI client, against a local HTTP server that stands in
 * for the Responses API. No network and no real key: the key used here is a made-up value.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { xReadTools } from '../x-read-tools.js';
import { parseXUrl } from '../x-read/target.js';
import { answer } from '../x-read/client.js';
import { buildOptInTools } from '../opt-in-tools.js';
import { clearSecurityConfigCache } from '../../lib/security-config.js';
import { TOOL_CATEGORIES } from '../../constants/index.js';

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  body: string;
}

const ENV_KEYS = ['OMC_X_API_KEY', 'XAI_API_KEY', 'OMC_X_MODEL', 'OMC_X_BASE_URL', 'OMC_SECURITY'];
const KEY = 'test-key';
const MIB = 1024 * 1024;

let server: Server;
let port: number;
let requests: RecordedRequest[];
let respond: (req: IncomingMessage, res: ServerResponse) => void;
let saved: Record<string, string | undefined>;

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** A reply whose final answer is `text`, as the hosted tool returns it. */
function finalAnswer(text: string, extra: Record<string, unknown> = {}): unknown {
  return {
    output: [{ type: 'message', phase: 'final_answer', content: [{ type: 'output_text', text }] }],
    ...extra,
  };
}

function tool(name: string) {
  const found = xReadTools.find((t) => t.name === name);
  if (!found) throw new Error(`no tool named ${name}`);
  return found;
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

/** The prompt of the system message of the last request. */
function promptOfLastRequest(): string {
  const body = JSON.parse(requests[requests.length - 1].body) as { input: Array<{ content: string }> };
  return body.input[0].content;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        path: req.url ?? '',
        authorization: req.headers.authorization,
        body,
      });
      respond(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.OMC_X_API_KEY = KEY;
  process.env.OMC_X_BASE_URL = `http://127.0.0.1:${port}/v1`;
  clearSecurityConfigCache();
  requests = [];
  respond = (_req, res) => json(res, 200, finalAnswer('Post text'));
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  clearSecurityConfigCache();
});

describe('registration', () => {
  it('registers nothing while the group is off', () => {
    expect(buildOptInTools({}).map((t) => t.name)).not.toContain('x_read');
  });

  it('registers x_read under the x category when the group is on', () => {
    const registered = buildOptInTools({ OMC_ENABLE_TOOLS: 'x' });
    expect(registered.map((t) => t.name)).toEqual(['x_read']);
    expect(registered[0].category).toBe(TOOL_CATEGORIES.X);
  });

  it('marks the tool read-only and open-world', () => {
    expect(tool('x_read').annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
  });
});

describe('parseXUrl', () => {
  it.each([
    'https://x.com/jack/status/20',
    'https://twitter.com/i/status/20',
    'https://mobile.twitter.com/i/web/status/20',
    'https://www.x.com/jack/status/20/photo/1',
  ])('reads the post in %s', (url) => {
    expect(parseXUrl(url)).toEqual({ kind: 'post', id: '20' });
  });

  it('refuses a post id longer than 20 digits or not made of digits', () => {
    expect(parseXUrl(`https://x.com/jack/status/${'1'.repeat(21)}`)).toBeUndefined();
    expect(parseXUrl('https://x.com/i/status/abc')).toBeUndefined();
  });

  it('reads a profile with its replies filter', () => {
    expect(parseXUrl('https://x.com/jack')).toEqual({ kind: 'profile', handle: 'jack', filter: ' -filter:replies' });
    expect(parseXUrl('https://x.com/jack/with_replies')).toEqual({ kind: 'profile', handle: 'jack', filter: '' });
    expect(parseXUrl('https://mobile.twitter.com/Jack/media')).toEqual({
      kind: 'profile',
      handle: 'Jack',
      filter: ' filter:media',
    });
  });

  it('reads a search by its mode and a user search by f=user', () => {
    expect(parseXUrl('https://x.com/search?q=hello+%22world%22&f=live')).toEqual({
      kind: 'search',
      query: 'hello "world"',
      latest: true,
    });
    expect(parseXUrl('https://x.com/search?q=rust')).toEqual({ kind: 'search', query: 'rust', latest: false });
    expect(parseXUrl('https://x.com/search?q=jack&f=user')).toEqual({ kind: 'users', query: 'jack' });
    expect(parseXUrl('https://x.com/search?q=cats&f=media')).toEqual({
      kind: 'search',
      query: 'cats filter:media',
      latest: true,
    });
  });

  it('reads a hashtag as a search for #tag', () => {
    expect(parseXUrl('https://x.com/hashtag/rust?f=live')).toEqual({ kind: 'search', query: '#rust', latest: true });
  });

  it('decodes a non-ASCII hashtag from its percent-encoding', () => {
    expect(parseXUrl('https://x.com/hashtag/%E6%97%A5%E6%9C%AC')).toEqual({ kind: 'search', query: '#日本', latest: false });
    expect(parseXUrl('https://x.com/hashtag/za%C5%BC%C3%B3%C5%82%C4%87')).toEqual({ kind: 'search', query: '#zażółć', latest: false });
  });

  it('refuses a hashtag whose decoded text would add search operators', () => {
    expect(parseXUrl('https://x.com/hashtag/a%20from:someone')).toBeUndefined();
    expect(parseXUrl('https://x.com/hashtag/%E0%A4%A')).toBeUndefined();
  });

  it.each([
    'https://x.com/Settings',
    'https://x.com/jack/followers',
    'https://x.com/search?q=%20',
    'https://x.com/abcdefghijklmnop',
    'https://api.x.ai/jack',
    'ftp://x.com/jack',
    'not a url',
  ])('refuses %s', (url) => {
    expect(parseXUrl(url)).toBeUndefined();
  });
});

describe('x_read', () => {
  it('sends a post to the responses endpoint with the x_search tool and the post id in the prompt', async () => {
    const result = await tool('x_read').handler({ url: 'https://x.com/jack/status/20' });
    expect(result.isError).toBeFalsy();
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('POST');
    expect(requests[0].path).toBe('/v1/responses');
    expect(requests[0].authorization).toBe('Bearer test-key');

    const body = JSON.parse(requests[0].body);
    expect(body.model).toBe('grok-4.5');
    expect(body.tools).toEqual([{ type: 'x_search' }]);
    expect(body.max_turns).toBe(2);
    expect(body.reasoning).toEqual({ effort: 'low' });
    expect(body.input[1]).toEqual({ role: 'user', content: 'https://x.com/jack/status/20' });
    const prompt = promptOfLastRequest();
    expect(prompt).toContain('x_thread_fetch');
    expect(prompt).toContain('{"post_id": "20"}');
    expect(prompt).not.toContain('{{');
  });

  it('frames the answer as untrusted and names the model and the counts in its first line', async () => {
    respond = (_req, res) =>
      json(res, 200, finalAnswer('Post text', { usage: { server_side_tool_usage_details: { x_posts_fetched: 4, x_users_fetched: 2 } } }));
    const text = textOf(await tool('x_read').handler({ url: 'https://x.com/jack/status/20' }));
    const [note] = text.split('\n');
    expect(note).toContain('xai/grok-4.5');
    expect(note).toContain('4 posts and 2 profiles fetched');
    expect(text).toContain('Post text');
    expect(text).toContain('UNTRUSTED CLI RESPONSE');
  });

  it('does not follow a redirect: the key and the prompt are sent once, to the configured URL', async () => {
    respond = (_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${port}/elsewhere/responses` });
      res.end();
    };
    const result = await tool('x_read').handler({ url: 'https://x.com/jack/status/20' });
    expect(result.isError).toBe(true);
    expect(requests.map((request) => request.path)).toEqual(['/v1/responses']);
  });

  it('keeps only the final answer for a profile and limits x_search to that handle', async () => {
    respond = (_req, res) =>
      json(res, 200, {
        output: [
          { type: 'message', phase: 'commentary', content: [{ type: 'output_text', text: 'I am searching.' }] },
          { type: 'message', phase: 'final_answer', content: [{ type: 'output_text', text: '## Profile\nJack' }] },
        ],
      });
    const result = await tool('x_read').handler({ url: 'https://mobile.twitter.com/Jack/media' });
    const text = textOf(result);
    expect(result.isError).toBeFalsy();
    expect(text).toContain('## Profile\nJack');
    expect(text).not.toContain('I am searching.');
    const body = JSON.parse(requests[0].body);
    expect(body.tools).toEqual([{ type: 'x_search', allowed_x_handles: ['Jack'] }]);
    const prompt = promptOfLastRequest();
    expect(prompt).toContain('`x_user_search` with `{"query": "Jack", "count": 1}`');
    expect(prompt).toContain('`x_keyword_search` with `{"query": "from:Jack filter:media", "mode": "Latest", "limit": 10}`');
    expect(prompt).not.toContain('x_thread_fetch');
  });

  it('quotes a search query as JSON in the prompt', async () => {
    const result = await tool('x_read').handler({ url: 'https://x.com/search?q=hello+%22world%22&f=live' });
    expect(result.isError).toBeFalsy();
    expect(promptOfLastRequest()).toContain('{"query": "hello \\"world\\"", "mode": "Latest", "limit": 10}');
    expect(JSON.parse(requests[0].body).tools).toEqual([{ type: 'x_search' }]);
  });

  it('asks for a user search with a count of ten', async () => {
    await tool('x_read').handler({ url: 'https://x.com/search?q=jack&f=user' });
    expect(promptOfLastRequest()).toContain('`x_user_search` with `{"query": "jack", "count": 10}`');
  });

  it('is an error when the final answer is empty, and says so', async () => {
    respond = (_req, res) =>
      json(res, 200, { output: [{ type: 'message', phase: 'final_answer', content: [] }] });
    const result = await tool('x_read').handler({ url: 'https://x.com/search?q=hello&f=live' });
    expect(result.isError).toBe(true);
  });

  it('is an error when the reply has no output at all', async () => {
    respond = (_req, res) => json(res, 200, { output: [] });
    const result = await tool('x_read').handler({ url: 'https://x.com/jack/status/20' });
    expect(result.isError).toBe(true);
  });

  it('caps a long answer to 24 KB and says how many bytes were cut', async () => {
    respond = (_req, res) => json(res, 200, finalAnswer('a'.repeat(30 * 1024)));
    const text = textOf(await tool('x_read').handler({ url: 'https://x.com/jack/status/20' }));
    expect(text).toContain('bytes cut');
    expect(Buffer.byteLength(text)).toBeLessThan(25 * 1024);
  });

  it('refuses an X URL it does not read, without a request', async () => {
    for (const url of ['https://x.com/Settings', 'https://api.x.ai/jack', 'https://x.com/jack/followers']) {
      const result = await tool('x_read').handler({ url });
      expect(result.isError, url).toBe(true);
    }
    expect(requests).toHaveLength(0);
  });

  it('is an error without a URL', async () => {
    const result = await tool('x_read').handler({});
    expect(result.isError).toBe(true);
    expect(requests).toHaveLength(0);
  });

  it('names OMC_X_API_KEY when no key is set, without a request', async () => {
    delete process.env.OMC_X_API_KEY;
    const result = await tool('x_read').handler({ url: 'https://x.com/jack/status/20' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_X_API_KEY');
    expect(requests).toHaveLength(0);
  });

  it('uses XAI_API_KEY when OMC_X_API_KEY is not set', async () => {
    delete process.env.OMC_X_API_KEY;
    process.env.XAI_API_KEY = KEY;
    const result = await tool('x_read').handler({ url: 'https://x.com/jack/status/20' });
    expect(result.isError).toBeFalsy();
    expect(requests[0].authorization).toBe('Bearer test-key');
  });

  it('reports an HTTP error with its code and does not show the key', async () => {
    respond = (_req, res) => json(res, 500, { error: `rejected key ${KEY}` });
    const result = await tool('x_read').handler({ url: 'https://x.com/jack/status/20' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('HTTP 500');
    expect(textOf(result)).not.toContain(KEY);
  });

  it('refuses every call under OMC_SECURITY=strict, without a request', async () => {
    process.env.OMC_SECURITY = 'strict';
    clearSecurityConfigCache();
    const result = await tool('x_read').handler({ url: 'https://x.com/jack/status/20' });
    expect(result.isError).toBe(true);
    expect(requests).toHaveLength(0);
  });

  it('sends the model named in OMC_X_MODEL', async () => {
    process.env.OMC_X_MODEL = 'grok-test';
    await tool('x_read').handler({ url: 'https://x.com/jack/status/20' });
    expect(JSON.parse(requests[0].body).model).toBe('grok-test');
  });

  it('refuses a plain http base URL that is not loopback, without a request', async () => {
    process.env.OMC_X_BASE_URL = 'http://example.com/v1';
    const result = await tool('x_read').handler({ url: 'https://x.com/jack/status/20' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_X_BASE_URL');
    expect(requests).toHaveLength(0);
  });

  it('is an error when the reply is larger than 4 MiB', async () => {
    respond = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('x'.repeat(4 * MIB + 1));
    };
    const result = await tool('x_read').handler({ url: 'https://x.com/jack/status/20' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('larger than 4 MiB');
  });

  it('refuses a valid JSON reply above 4 MiB, so only the size cap can fail it', async () => {
    respond = (_req, res) => json(res, 200, finalAnswer('x'.repeat(4 * MIB + 1)));
    const result = await tool('x_read').handler({ url: 'https://x.com/jack/status/20' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('larger than 4 MiB');
  });
});

describe('answer', () => {
  it('keeps the last message when no message has a phase', () => {
    expect(
      answer({
        output: [
          { type: 'message', content: [{ text: 'first' }] },
          { type: 'message', content: [{ text: 'last' }] },
        ],
      }),
    ).toBe('last');
  });

  it('keeps a long message that is not the last one', () => {
    const long = 'a'.repeat(300);
    expect(
      answer({
        output: [
          { type: 'message', content: [{ text: long }] },
          { type: 'message', content: [{ text: 'last' }] },
        ],
      }),
    ).toBe(`${long}\nlast`);
  });

  it('falls back to output_text when the reply has no messages', () => {
    expect(answer({ output_text: 'top' })).toBe('top');
  });
});
