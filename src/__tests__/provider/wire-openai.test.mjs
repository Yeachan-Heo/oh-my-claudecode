/* global process, Buffer, URL, setTimeout, clearTimeout */
// Acceptance tests of the wire translation in the local provider proxy. A profile model whose
// wireApi is "chat-completions" or "responses" is answered by a fake OpenAI-compatible provider on
// 127.0.0.1; the client side always sees Anthropic Messages answers. A model without wireApi (or with
// "anthropic") must reach the provider byte for byte unchanged.
import { describe, expect, it, beforeAll, afterAll, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeKeyFile, makeTmp } from './_helpers.mjs';

const SCRIPT = fileURLToPath(new URL('../../../scripts/provider/provider-proxy.mjs', import.meta.url));
const KEY = 'FAKE-KEY-WIRE-0123456789';
const MODELS = {
  opus: { id: 'chat-model', wireApi: 'chat-completions' },
  sonnet: { id: 'resp-model', wireApi: 'responses' },
  haiku: { id: 'plain-model' },
};

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

describe.skipIf(process.platform === 'win32')('wire translation (OpenAI-compatible providers)', () => {
  let tmp;
  let counter = 0;
  const fakes = [];

  beforeAll(() => {
    tmp = makeTmp('wire-openai-');
  });
  afterEach(async () => {
    while (fakes.length) await fakes.pop().close();
  });
  afterAll(() => {
    tmp.cleanup();
  });

  // Control command in a child process; the detached server it starts outlives the command.
  function run(args, env, timeoutMs = 40000) {
    return new Promise((done) => {
      const child = spawn(process.execPath, [SCRIPT, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.on('close', (code) => {
        clearTimeout(timer);
        done({ code, out, err });
      });
    });
  }

  // Profile file with one provider "acme" whose baseUrl is the fake provider (loopback http is allowed).
  function newCase(name, { models = MODELS, baseUrl = 'https://llm.acme.example/v1' } = {}) {
    counter++;
    const dir = join(tmp.dir, `${name}-${counter}`);
    mkdirSync(join(dir, 'home'), { recursive: true });
    const keyFile = fakeKeyFile(dir, KEY);
    const file = join(dir, 'providers.jsonc');
    const doc = { defaultProfile: 'acme', profiles: { acme: { baseUrl, apiKey: { file: keyFile }, models } } };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: join(dir, 'home'), OMC_PROVIDER_PROFILES_FILE: file };
    return { dir, file, env, stateDir: join(dir, 'state'), keyFile };
  }

  async function startProxy(c, upstream) {
    const args = ['start', '--profile', 'acme', '--upstream', upstream, '--state-dir', c.stateDir, '--port', '0',
      '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'];
    const started = await run(args, c.env);
    expect(started.code, started.err).toBe(0);
    c.stop = () => run(['stop', '--state-dir', c.stateDir], c.env);
    return Number(readFileSync(join(c.stateDir, 'proxy.port'), 'utf8'));
  }

  // Fake OpenAI-compatible provider. handler(record, res, n) answers request n (1-based).
  function fakeProvider(handler) {
    const requests = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const record = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
        requests.push(record);
        handler(record, res, requests.length);
      });
    });
    return new Promise((done) => {
      server.listen(0, '127.0.0.1', () => {
        const fake = {
          url: `http://127.0.0.1:${server.address().port}`,
          requests,
          close: () => new Promise((closed) => { server.closeAllConnections(); server.close(() => closed()); }),
        };
        fakes.push(fake);
        done(fake);
      });
    });
  }

  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const chunk = (res, data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
  const sseHead = (res) => res.writeHead(200, { 'content-type': 'text/event-stream' });

  // Client request through the proxy. body is an object (serialized) or a raw string.
  function post(port, path, body, headers = {}) {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    return new Promise((done, fail) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          done({ status: res.statusCode, headers: res.headers, text: raw, json: () => JSON.parse(raw) });
        });
        res.on('error', fail);
      });
      req.on('error', fail);
      req.end(payload);
    });
  }

  // Server-sent events of a client answer: [{event, data}] with data parsed (null when absent).
  function sseEvents(text) {
    const events = [];
    for (const block of text.split('\n\n')) {
      const lines = block.split('\n');
      const event = (lines.find((l) => l.startsWith('event: ')) ?? '').slice(7);
      const data = (lines.find((l) => l.startsWith('data: ')) ?? '').slice(6);
      if (event) events.push({ event, data: data ? JSON.parse(data) : null });
    }
    return events;
  }

  const chatUser = { model: 'chat-model', max_tokens: 50, messages: [{ role: 'user', content: 'hi' }] };

  it('chat-completions: the request becomes an OpenAI chat request without Anthropic-only fields, the answer an Anthropic message', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, {
      id: 'chatcmpl-1',
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    }));
    const c = newCase('chat');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', {
        ...chatUser,
        system: 'S',
        thinking: { type: 'enabled', budget_tokens: 1024 },
        output_config: { effort: 'high' },
        metadata: { user_id: 'u' },
        tools: [{ name: 'Read', description: 'read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } }, cache_control: { type: 'ephemeral' } }],
      });
      expect(reply.status).toBe(200);
      const upstream = fake.requests[0];
      expect(upstream.url).toBe('/chat/completions');
      const body = JSON.parse(upstream.body);
      expect(body.messages[0]).toEqual({ role: 'system', content: 'S' });
      expect(body.tools[0].function.name).toBe('Read');
      for (const field of ['thinking', 'cache_control', 'output_config', 'metadata', 'wireApi']) expect(upstream.body).not.toContain(`"${field}"`);
      const answer = reply.json();
      expect(answer.type).toBe('message');
      expect(answer.content).toEqual([{ type: 'text', text: 'ok' }]);
      expect(answer.stop_reason).toBe('end_turn');
      expect(answer.usage.input_tokens).toBe(10);
      expect(answer.usage.output_tokens).toBe(2);
    } finally {
      await c.stop();
    }
  });

  it('chat-completions stream: the full Anthropic event sequence arrives, with pings during a pause', async () => {
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      chunk(res, { id: 'c1', choices: [{ delta: { content: 'a' }, finish_reason: null }] });
      setTimeout(() => {
        chunk(res, { id: 'c1', choices: [{ delta: { content: 'b' }, finish_reason: null }] });
        chunk(res, { id: 'c1', choices: [{ delta: { content: 'c' }, finish_reason: null }] });
        chunk(res, { id: 'c1', choices: [{ delta: {}, finish_reason: 'stop' }] });
        chunk(res, { id: 'c1', choices: [], usage: { prompt_tokens: 4, completion_tokens: 3 } });
        res.write('data: [DONE]\n\n');
        res.end();
      }, 1500);
    });
    const c = newCase('stream');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...chatUser, stream: true });
      expect(reply.status).toBe(200);
      const events = sseEvents(reply.text);
      const types = events.filter((e) => e.event !== 'ping').map((e) => e.event);
      expect(types).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_delta',
        'content_block_stop', 'message_delta', 'message_stop']);
      expect(events.filter((e) => e.event === 'content_block_delta').map((e) => e.data.delta.text).join('')).toBe('abc');
      expect(events.filter((e) => e.event === 'ping').length).toBeGreaterThanOrEqual(1);
      expect(events.find((e) => e.event === 'message_delta').data.delta.stop_reason).toBe('end_turn');
    } finally {
      await c.stop();
    }
  });

  it('chat-completions tools: split argument fragments join into the input; the tool id is mapped and maps back in tool_result', async () => {
    const fake = await fakeProvider((rec, res, n) => {
      if (n === 1) {
        sseHead(res);
        chunk(res, { id: 'c2', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'Read', arguments: '' } }] }, finish_reason: null }] });
        chunk(res, { id: 'c2', choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] }, finish_reason: null }] });
        chunk(res, { id: 'c2', choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] }, finish_reason: null }] });
        chunk(res, { id: 'c2', choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      json(res, 200, { id: 'c3', choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    });
    const c = newCase('tools');
    const port = await startProxy(c, fake.url);
    try {
      const first = await post(port, '/v1/messages', { ...chatUser, stream: true, tools: [{ name: 'Read', input_schema: { type: 'object' } }] });
      const events = sseEvents(first.text);
      const start = events.find((e) => e.event === 'content_block_start');
      expect(start.data.content_block.type).toBe('tool_use');
      expect(start.data.content_block.name).toBe('Read');
      expect(start.data.content_block.id).toMatch(/^toolu_[0-9a-f]{24}$/);
      const input = events.filter((e) => e.event === 'content_block_delta').map((e) => e.data.delta.partial_json).join('');
      expect(JSON.parse(input)).toEqual({ path: 'a' });
      expect(events.find((e) => e.event === 'message_delta').data.delta.stop_reason).toBe('tool_use');

      const toolId = start.data.content_block.id;
      const second = await post(port, '/v1/messages', {
        model: 'chat-model',
        max_tokens: 50,
        messages: [
          { role: 'user', content: 'read a' },
          { role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Read', input: { path: 'a' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'file body' }] },
        ],
      });
      expect(second.status).toBe(200);
      const body = JSON.parse(fake.requests[1].body);
      expect(body.messages[1].tool_calls[0].id).toBe('call_abc');
      expect(body.messages[2]).toEqual({ role: 'tool', tool_call_id: 'call_abc', content: 'file body' });
    } finally {
      await c.stop();
    }
  });

  it('responses: the request goes to /responses with max_output_tokens and reasoning effort; the answer becomes an Anthropic message', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, {
      id: 'resp_1',
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'hello' }] }],
      usage: { input_tokens: 7, output_tokens: 1 },
    }));
    const c = newCase('responses');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', {
        model: 'resp-model', max_tokens: 64, system: 'S', output_config: { effort: 'high' },
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(reply.status).toBe(200);
      expect(fake.requests[0].url).toBe('/responses');
      const body = JSON.parse(fake.requests[0].body);
      expect(body.max_output_tokens).toBe(64);
      expect(body.reasoning).toEqual({ effort: 'high' });
      expect(body.instructions).toBe('S');
      expect(reply.json().content).toEqual([{ type: 'text', text: 'hello' }]);
      expect(reply.json().usage.input_tokens).toBe(7);
    } finally {
      await c.stop();
    }
  });

  it('an unknown wireApi value is refused with the name of the field', async () => {
    const c = newCase('bogus', { models: { ...MODELS, sonnet: { id: 'resp-model', wireApi: 'bogus' } } });
    const result = await run(['start', '--profile', 'acme', '--upstream', 'http://127.0.0.1:9', '--state-dir', c.stateDir, '--port', '0'], c.env);
    expect(result.code).toBe(2);
    expect(result.err).toContain('models.sonnet.wireApi');
  });

  it('two 429 answers with retry-after 1 are retried with the same translated body; then the client gets 200', async () => {
    const fake = await fakeProvider((rec, res, n) => {
      if (n <= 2) return json(res, 429, { error: { message: 'slow down' } }, { 'retry-after': '1' });
      return json(res, 200, { id: 'c9', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } });
    });
    const c = newCase('retry');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(200);
      expect(fake.requests.length).toBe(3);
      expect(new Set(fake.requests.map((r) => r.body)).size).toBe(1);
      expect(reply.json().content).toEqual([{ type: 'text', text: 'ok' }]);
    } finally {
      await c.stop();
    }
  }, 20000);

  it('a context overflow becomes a 400 invalid_request_error with the capability token; the request is not retried', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 400, { error: { code: 'context_length_exceeded', message: 'too long' } }));
    const c = newCase('overflow');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(400);
      expect(reply.json().type).toBe('error');
      expect(reply.json().error.type).toBe('invalid_request_error');
      expect(reply.json().error.message).toContain('capability_rejected: prompt_too_long');
      expect(fake.requests.length).toBe(1);
    } finally {
      await c.stop();
    }
  });

  it('an other provider error keeps its status and its text', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 401, { error: { message: 'bad token for model' } }));
    const c = newCase('other-error');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(401);
      expect(reply.json().error.type).toBe('authentication_error');
      expect(reply.json().error.message).toBe('bad token for model');
    } finally {
      await c.stop();
    }
  });

  it('a model without wireApi reaches the provider byte for byte unchanged', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, { id: 'msg_1', type: 'message' }));
    const c = newCase('disabled');
    const port = await startProxy(c, fake.url);
    try {
      const payload = JSON.stringify({ model: 'plain-model', max_tokens: 5, thinking: { type: 'enabled', budget_tokens: 1024 }, messages: [{ role: 'user', content: 'hi' }] });
      await post(port, '/v1/messages', payload);
      expect(fake.requests[0].url).toBe('/v1/messages');
      expect(sha256(fake.requests[0].body)).toBe(sha256(payload));
    } finally {
      await c.stop();
    }
  });

  it('count_tokens is not available through a translated profile (404)', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, {}));
    const c = newCase('count');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages/count_tokens', chatUser);
      expect(reply.status).toBe(404);
      expect(fake.requests.length).toBe(0);
    } finally {
      await c.stop();
    }
  });

  it('the key never appears in the proxy log, the server output or /health', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 400, { error: { message: 'bad request' } }));
    const c = newCase('secrets');
    const port = await startProxy(c, fake.url);
    try {
      await post(port, '/v1/messages', chatUser);
      const health = await new Promise((done, fail) => {
        http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
          let text = '';
          res.on('data', (d) => { text += d; });
          res.on('end', () => done(text));
        }).on('error', fail);
      });
      const files = readdirSync(c.stateDir).filter((f) => /\.(log|out)$/.test(f)).map((f) => readFileSync(join(c.stateDir, f), 'utf8'));
      for (const text of [health, ...files]) expect(text).not.toContain(KEY);
    } finally {
      await c.stop();
    }
  });

  it('callModel answers through the wire format of its tier without the gateway', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, {
      id: 'chatcmpl-9',
      choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 1 },
    }));
    const c = newCase('call', { baseUrl: `${fake.url}/v1` });
    const { loadProfile } = await import('../../../scripts/provider/lib/profile.cjs');
    const { callModel } = await import('../../../scripts/provider/lib/model-call.cjs');
    const profile = loadProfile(c.env, { name: 'acme' }).profile;
    const answer = await callModel(profile, 'opus', { max_tokens: 10, messages: [{ role: 'user', content: 'ping' }] }, { env: c.env });
    expect(fake.requests[0].url).toBe('/v1/chat/completions');
    expect(fake.requests[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(answer.content).toEqual([{ type: 'text', text: 'pong' }]);
    expect(answer.stop_reason).toBe('end_turn');
  });

  // Tool shim: a model without native tool calling. The provider gets the tools in its system prompt and no tools field;
  // a call written as <tool_call>{json}</tool_call> in its answer becomes a tool_use block for the client.
  const SHIM_MODELS = {
    opus: { id: 'shim-model', wireApi: 'chat-completions', toolShim: true },
    sonnet: { id: 'resp-model', wireApi: 'responses' },
    haiku: { id: 'plain-model' },
  };
  const SHIM_CALL = '<tool_call>{"name":"Read","arguments":{"file_path":"/a"}}</tool_call>';
  const SHIM_TOOLS = [{ name: 'Read', description: 'read a file', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } }];
  const shimUser = { model: 'shim-model', max_tokens: 50, messages: [{ role: 'user', content: 'read a' }], tools: SHIM_TOOLS };

  it('tool shim: a <tool_call> in the answer text becomes a tool_use block; the provider gets no tools field', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, {
      id: 'chatcmpl-s1',
      choices: [{ message: { role: 'assistant', content: `Reading it. ${SHIM_CALL}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 5 },
    }));
    const c = newCase('shim', { models: SHIM_MODELS });
    c.env.OMC_PROVIDER_TOOL_SHIM = '1';
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', shimUser);
      expect(reply.status).toBe(200);
      const body = JSON.parse(fake.requests[0].body);
      expect(body.tools).toBeUndefined();
      expect(body.messages[0].role).toBe('system');
      expect(body.messages[0].content).toContain('file_path');
      const answer = reply.json();
      expect(answer.content[0]).toEqual({ type: 'text', text: 'Reading it.' });
      expect(answer.content[1].type).toBe('tool_use');
      expect(answer.content[1].name).toBe('Read');
      expect(answer.content[1].input).toEqual({ file_path: '/a' });
      expect(answer.content[1].id).toMatch(/^toolu_[0-9a-f]{24}$/);
      expect(answer.stop_reason).toBe('tool_use');
    } finally {
      await c.stop();
    }
  });

  it('tool shim stream: the call streams as a tool_use block and no text delta is sent for it', async () => {
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      chunk(res, { id: 'c5', choices: [{ delta: { content: '<tool_call>{"name":"Read",' }, finish_reason: null }] });
      chunk(res, { id: 'c5', choices: [{ delta: { content: '"arguments":{"file_path":"/a"}}</tool_call>' }, finish_reason: null }] });
      chunk(res, { id: 'c5', choices: [{ delta: {}, finish_reason: 'stop' }] });
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const c = newCase('shim-stream', { models: SHIM_MODELS });
    c.env.OMC_PROVIDER_TOOL_SHIM = '1';
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...shimUser, stream: true });
      expect(reply.status).toBe(200);
      const events = sseEvents(reply.text);
      const start = events.find((e) => e.event === 'content_block_start');
      expect(start.data.content_block).toMatchObject({ type: 'tool_use', name: 'Read', input: {} });
      expect(events.some((e) => e.event === 'content_block_delta' && e.data.delta.type === 'text_delta')).toBe(false);
      const input = events.filter((e) => e.event === 'content_block_delta').map((e) => e.data.delta.partial_json).join('');
      expect(JSON.parse(input)).toEqual({ file_path: '/a' });
      expect(events.find((e) => e.event === 'message_delta').data.delta.stop_reason).toBe('tool_use');
      expect(events.at(-1).event).toBe('message_stop');
    } finally {
      await c.stop();
    }
  });

  it('tool shim: a call whose JSON does not parse stays plain text with no tool_use', async () => {
    const broken = '<tool_call>{"name": Read}</tool_call>';
    const fake = await fakeProvider((rec, res) => json(res, 200, {
      id: 'chatcmpl-s2',
      choices: [{ message: { role: 'assistant', content: broken }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
    const c = newCase('shim-bad', { models: SHIM_MODELS });
    c.env.OMC_PROVIDER_TOOL_SHIM = '1';
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', shimUser);
      expect(reply.json().content).toEqual([{ type: 'text', text: broken }]);
      expect(reply.json().stop_reason).toBe('end_turn');
    } finally {
      await c.stop();
    }
  });

  it('tool shim off (switch unset): the request keeps its tools and the call stays text', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, {
      id: 'chatcmpl-s3',
      choices: [{ message: { role: 'assistant', content: SHIM_CALL }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
    const c = newCase('shim-off', { models: SHIM_MODELS });
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', shimUser);
      expect(JSON.parse(fake.requests[0].body).tools[0].function.name).toBe('Read');
      expect(reply.json().content).toEqual([{ type: 'text', text: SHIM_CALL }]);
    } finally {
      await c.stop();
    }
  });

  it('tool shim: earlier calls and results of the turn reach the provider as text', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, {
      id: 'chatcmpl-s4',
      choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
    const c = newCase('shim-history', { models: SHIM_MODELS });
    c.env.OMC_PROVIDER_TOOL_SHIM = '1';
    const port = await startProxy(c, fake.url);
    const toolId = 'toolu_0123456789abcdef01234567';
    try {
      const reply = await post(port, '/v1/messages', {
        ...shimUser,
        messages: [
          { role: 'user', content: 'read a' },
          { role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Read', input: { file_path: '/a' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'file body' }] },
        ],
      });
      expect(reply.status).toBe(200);
      const body = JSON.parse(fake.requests[0].body);
      expect(JSON.stringify(body)).not.toContain('tool_calls');
      expect(body.messages[2].content).toBe(SHIM_CALL);
      expect(body.messages[3].content).toBe(`<tool_result tool_use_id="${toolId}">\nfile body\n</tool_result>`);
    } finally {
      await c.stop();
    }
  });

  it('tool shim on a model whose wireApi is anthropic is refused with the name of the field', async () => {
    const c = newCase('shim-anthropic', { models: { ...MODELS, haiku: { id: 'plain-model', toolShim: true } } });
    const result = await run(['start', '--profile', 'acme', '--upstream', 'http://127.0.0.1:9', '--state-dir', c.stateDir, '--port', '0'], c.env);
    expect(result.code).toBe(2);
    expect(result.err).toContain('models.haiku.toolShim');
  });
});
