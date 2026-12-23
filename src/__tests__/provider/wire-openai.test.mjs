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
import { gzipSync } from 'node:zlib';
import { fakeKeyFile, makeTmp } from './_helpers.mjs';

const SCRIPT = fileURLToPath(new URL('../../../scripts/provider/provider-proxy.mjs', import.meta.url));
const KEY = 'FAKE-KEY-WIRE-0123456789';
// Keys of the two accounts of a pool profile; the fake provider tells the accounts apart by the key they carry.
const POOL_KEYS = { alpha: 'FAKE-KEY-WIRE-ALPHA-0001', beta: 'FAKE-KEY-WIRE-BETA-0002' };
// A profile translates all of its tiers or none (a mix is a profile error), so the translated fixture gives every tier a translated wireApi.
const MODELS = {
  opus: { id: 'chat-model', wireApi: 'chat-completions' },
  sonnet: { id: 'resp-model', wireApi: 'responses' },
  haiku: { id: 'plain-model', wireApi: 'chat-completions' },
};
// A profile without any wireApi: every tier is sent unchanged to the Anthropic route.
const PLAIN = { opus: { id: 'plain-model' }, sonnet: { id: 'plain-model' }, haiku: { id: 'plain-model' } };

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// Account of a request that reached the fake provider, by the key it carried.
const accountOf = (record) => Object.keys(POOL_KEYS).find((id) => record.headers.authorization === `Bearer ${POOL_KEYS[id]}`) ?? 'unknown';

// A chat-completions answer with one text part.
const chatOk = (text) => ({ id: 'c1', choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } });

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

  // One account of the account pool, with its own key file.
  function poolAccount(dir, id) {
    const file = join(dir, `key-${id}`);
    writeFileSync(file, `${POOL_KEYS[id]}\n`, { mode: 0o600 });
    return { id, label: `${id} label`, type: 'api-key', key: { file } };
  }

  // Profile file with one provider "acme" whose baseUrl is the fake provider (loopback http is allowed). With pool, the
  // provider has two accounts and the account pool is switched on instead of the single key.
  function newCase(name, { models = MODELS, baseUrl = 'https://llm.acme.example/v1', pool = false } = {}) {
    counter++;
    const dir = join(tmp.dir, `${name}-${counter}`);
    mkdirSync(join(dir, 'home'), { recursive: true });
    const keyFile = fakeKeyFile(dir, KEY);
    const file = join(dir, 'providers.jsonc');
    const source = pool
      ? { accounts: Object.keys(POOL_KEYS).map((id) => poolAccount(dir, id)), accountPool: { enabled: true } }
      : { apiKey: { file: keyFile } };
    const doc = { defaultProfile: 'acme', profiles: { acme: { baseUrl, ...source, models } } };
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
    // The pause spans three 1 s ping ticks, so at least one tick finds the stream idle for 1 s even when the first tick runs a few ms early.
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
      }, 3500);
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
  }, 15000);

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

  it('responses stream: text and a function call arrive as Anthropic events; the call id maps back in the next turn', async () => {
    const fake = await fakeProvider((rec, res, n) => {
      if (n > 1) {
        json(res, 200, { id: 'resp_2', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }], usage: { input_tokens: 3, output_tokens: 1 } });
        return;
      }
      sseHead(res);
      chunk(res, { type: 'response.output_text.delta', delta: 'Let me read.' });
      chunk(res, { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'call_r1', name: 'Read', arguments: '' } });
      chunk(res, { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"pa' });
      chunk(res, { type: 'response.function_call_arguments.delta', output_index: 1, delta: 'th":"a"}' });
      chunk(res, { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 4 } } });
      res.end();
    });
    const c = newCase('responses-stream');
    const port = await startProxy(c, fake.url);
    try {
      const schema = { type: 'object', properties: { path: { type: 'string' } } };
      const first = await post(port, '/v1/messages', {
        model: 'resp-model', max_tokens: 50, stream: true,
        tools: [{ name: 'Read', description: 'Read a file', input_schema: schema }],
        messages: [{ role: 'user', content: 'read a' }],
      });
      expect(first.status).toBe(200);
      expect(fake.requests[0].url).toBe('/responses');
      // strict: false, so the provider does not rewrite the schema into strict mode.
      expect(JSON.parse(fake.requests[0].body).tools).toEqual([{ type: 'function', name: 'Read', description: 'Read a file', parameters: schema, strict: false }]);
      const events = sseEvents(first.text);
      expect(events.filter((e) => e.event === 'content_block_delta' && e.data.delta.type === 'text_delta').map((e) => e.data.delta.text).join('')).toBe('Let me read.');
      const start = events.filter((e) => e.event === 'content_block_start').find((e) => e.data.content_block.type === 'tool_use');
      expect(start.data.content_block.name).toBe('Read');
      expect(start.data.content_block.id).toMatch(/^toolu_[0-9a-f]{24}$/);
      const input = events.filter((e) => e.event === 'content_block_delta' && e.data.delta.type === 'input_json_delta').map((e) => e.data.delta.partial_json).join('');
      expect(JSON.parse(input)).toEqual({ path: 'a' });
      expect(events.find((e) => e.event === 'message_delta').data.delta.stop_reason).toBe('tool_use');

      const second = await post(port, '/v1/messages', {
        model: 'resp-model',
        max_tokens: 50,
        messages: [
          { role: 'user', content: 'read a' },
          { role: 'assistant', content: [{ type: 'tool_use', id: start.data.content_block.id, name: 'Read', input: { path: 'a' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: start.data.content_block.id, content: 'file body' }] },
        ],
      });
      expect(second.status).toBe(200);
      expect(second.json().content).toEqual([{ type: 'text', text: 'done' }]);
      expect(JSON.parse(fake.requests[1].body).input).toEqual([
        { role: 'user', content: [{ type: 'input_text', text: 'read a' }] },
        { type: 'function_call', call_id: 'call_r1', name: 'Read', arguments: '{"path":"a"}' },
        { type: 'function_call_output', call_id: 'call_r1', output: 'file body' },
      ]);
    } finally {
      await c.stop();
    }
  });

  it('images: a user image reaches the chat and the responses provider as an image part; an image of a tool result follows its tool output', async () => {
    const fake = await fakeProvider((rec, res) => (rec.url === '/responses'
      ? json(res, 200, { id: 'resp_3', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 1, output_tokens: 1 } })
      : json(res, 200, chatOk('ok'))));
    const c = newCase('images');
    const port = await startProxy(c, fake.url);
    try {
      const base64 = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
      expect((await post(port, '/v1/messages', { model: 'chat-model', max_tokens: 50, messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, base64] }] })).status).toBe(200);
      expect(JSON.parse(fake.requests[0].body).messages).toEqual([{ role: 'user', content: [
        { type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ] }]);

      const url = { type: 'image', source: { type: 'url', url: 'https://img.example/a.png' } };
      expect((await post(port, '/v1/messages', { model: 'resp-model', max_tokens: 50, messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, url] }] })).status).toBe(200);
      expect(fake.requests[1].url).toBe('/responses');
      expect(JSON.parse(fake.requests[1].body).input).toEqual([{ role: 'user', content: [
        { type: 'input_text', text: 'what is this' }, { type: 'input_image', image_url: 'https://img.example/a.png' },
      ] }]);

      const shot = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBBB' } };
      const result = { type: 'tool_result', tool_use_id: 'toolu_none', content: [{ type: 'text', text: 'shot' }, shot] };
      expect((await post(port, '/v1/messages', { model: 'chat-model', max_tokens: 50, messages: [{ role: 'user', content: [result] }] })).status).toBe(200);
      expect(JSON.parse(fake.requests[2].body).messages).toEqual([
        { role: 'tool', tool_call_id: 'toolu_none', content: 'shot' },
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }] },
      ]);
      expect((await post(port, '/v1/messages', { model: 'resp-model', max_tokens: 50, messages: [{ role: 'user', content: [result] }] })).status).toBe(200);
      expect(JSON.parse(fake.requests[3].body).input).toEqual([
        { type: 'function_call_output', call_id: 'toolu_none', output: 'shot' },
        { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,BBBB' }] },
      ]);
    } finally {
      await c.stop();
    }
  });

  it('an image with an unknown source is refused with 400 and no provider request is made', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const c = newCase('image-unknown');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { model: 'chat-model', max_tokens: 50, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'file', file_id: 'f1' } }] }] });
      expect(reply.status).toBe(400);
      expect(reply.text).toContain('neither base64 nor url');
      expect(fake.requests).toHaveLength(0);
    } finally {
      await c.stop();
    }
  });

  it('a profile given by --profiles-file (no pool) is read by the server, with no profiles variable in its environment', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const c = newCase('profiles-file');
    const env = { PATH: process.env.PATH, HOME: join(c.dir, 'home') };
    const args = ['--profile', 'acme', '--profiles-file', c.file, '--upstream', fake.url, '--state-dir', c.stateDir];
    const started = await run(['start', ...args, '--port', '0', '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'], env);
    expect(started.code, started.err).toBe(0);
    const port = Number(readFileSync(join(c.stateDir, 'proxy.port'), 'utf8'));
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(200);
      expect(fake.requests[0].url).toBe('/chat/completions');
    } finally {
      await run(['stop', '--state-dir', c.stateDir], env);
    }
  });

  it('a running server is replaced when the wireApi of a tier changes; a start with the same translation leaves it alone', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const plain = { opus: { id: 'chat-model' }, sonnet: { id: 'resp-model' }, haiku: { id: 'plain-model' } };
    const c = newCase('identity', { models: plain });
    const args = ['start', '--profile', 'acme', '--upstream', fake.url, '--state-dir', c.stateDir, '--port', '0',
      '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'];
    const setModels = (models) => writeFileSync(c.file, `${JSON.stringify({ defaultProfile: 'acme', profiles: { acme: { baseUrl: 'https://llm.acme.example/v1', apiKey: { file: c.keyFile }, models } } }, null, 2)}\n`, { mode: 0o600 });
    const pid = () => readFileSync(join(c.stateDir, 'proxy.pid'), 'utf8').trim();
    try {
      const first = await run(args, c.env);
      expect(first.code, first.err).toBe(0);
      const plainPid = pid();
      setModels(MODELS);
      const translated = await run(args, c.env);
      expect(translated.code, translated.err).toBe(0);
      expect(translated.out).not.toContain('already running');
      const translatedPid = pid();
      expect(translatedPid).not.toBe(plainPid);
      const same = await run(args, c.env);
      expect(same.out).toContain('already running');
      expect(pid()).toBe(translatedPid);
      setModels(plain);
      const back = await run(args, c.env);
      expect(back.out).not.toContain('already running');
      expect(pid()).not.toBe(translatedPid);
    } finally {
      await run(['stop', '--state-dir', c.stateDir], c.env);
    }
  }, 60000);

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
    const c = newCase('disabled', { models: PLAIN });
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

  // Gzip-encoded answer of the provider, whatever the request asked for.
  const gzipped = (res, status, text) => {
    res.writeHead(status, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
    res.end(gzipSync(text));
  };

  it('a translated request asks the provider for an unencoded answer, whatever the client accepts', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const c = newCase('identity');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser, { 'accept-encoding': 'gzip, deflate' });
      expect(reply.status).toBe(200);
      expect(fake.requests[0].headers['accept-encoding']).toBe('identity');
    } finally {
      await c.stop();
    }
  });

  it('a gzip-encoded JSON answer of a translated request is decoded and translated', async () => {
    const fake = await fakeProvider((rec, res) => gzipped(res, 200, JSON.stringify(chatOk('ok'))));
    const c = newCase('gzip-json');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser, { 'accept-encoding': 'gzip, deflate' });
      expect(reply.status).toBe(200);
      expect(reply.json().content).toEqual([{ type: 'text', text: 'ok' }]);
    } finally {
      await c.stop();
    }
  });

  it('a gzip-encoded error of a translated request keeps its text and the capability token; it is not retried', async () => {
    const fake = await fakeProvider((rec, res) => gzipped(res, 400, JSON.stringify({ error: { code: 'context_length_exceeded', message: 'too long' } })));
    const c = newCase('gzip-error');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(400);
      expect(reply.json().error.type).toBe('invalid_request_error');
      expect(reply.json().error.message).toContain('capability_rejected: prompt_too_long');
      expect(fake.requests.length).toBe(1);
    } finally {
      await c.stop();
    }
  });

  it('a gzip-encoded stream of a translated request is refused with 502 instead of being read as text', async () => {
    const fake = await fakeProvider((rec, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
      res.end(gzipSync(`data: ${JSON.stringify(chatOk('a'))}\n\ndata: [DONE]\n\n`));
    });
    const c = newCase('gzip-stream');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...chatUser, stream: true });
      expect(reply.status).toBe(502);
      expect(reply.json().error.type).toBe('api_error');
    } finally {
      await c.stop();
    }
  });

  it('pool: a translated answer of the first account reaches the client as a message, and the request carries that account key', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const c = newCase('pool-message', { pool: true });
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(200);
      expect(reply.json().content).toEqual([{ type: 'text', text: 'ok' }]);
      expect(fake.requests.map((r) => r.url)).toEqual(['/chat/completions']);
      expect(fake.requests.map(accountOf)).toEqual(['alpha']);
    } finally {
      await c.stop();
    }
  });

  it('pool: a translated stream of the account reaches the client as Anthropic events', async () => {
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      chunk(res, { id: 'c1', choices: [{ delta: { content: 'pooled' }, finish_reason: null }] });
      chunk(res, { id: 'c1', choices: [{ delta: {}, finish_reason: 'stop' }] });
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const c = newCase('pool-stream', { pool: true });
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...chatUser, stream: true });
      expect(reply.status).toBe(200);
      const events = sseEvents(reply.text);
      expect(events.filter((e) => e.event === 'content_block_delta').map((e) => e.data.delta.text).join('')).toBe('pooled');
      expect(events.some((e) => e.event === 'message_stop')).toBe(true);
      expect(fake.requests.map(accountOf)).toEqual(['alpha']);
    } finally {
      await c.stop();
    }
  });

  it('pool: a quota answer benches the first account; the same translated body goes to the second account, and the client gets 200', async () => {
    const fake = await fakeProvider((rec, res) => {
      if (accountOf(rec) === 'alpha') return json(res, 429, { error: { message: 'quota used up' } }, { 'retry-after': '251000' });
      return json(res, 200, chatOk('ok'));
    });
    const c = newCase('pool-quota', { pool: true });
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(200);
      expect(reply.json().content).toEqual([{ type: 'text', text: 'ok' }]);
      expect(fake.requests.map(accountOf)).toEqual(['alpha', 'beta']);
      expect(fake.requests[1].body).toBe(fake.requests[0].body);
      expect(fake.requests[1].url).toBe('/chat/completions');
    } finally {
      await c.stop();
    }
  });

  it('pool: a held 400 that is not a context overflow is sent in the Anthropic envelope, and is not retried', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 400, { error: { message: 'unsupported tool schema' } }));
    const c = newCase('pool-400', { pool: true });
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(400);
      expect(reply.json()).toEqual({ type: 'error', error: { type: 'invalid_request_error', message: 'unsupported tool schema' } });
      expect(fake.requests.map(accountOf)).toEqual(['alpha']);
    } finally {
      await c.stop();
    }
  });

  it('pool: 5xx on the first account is retried there twice, then the second account answers the translated request', async () => {
    const fake = await fakeProvider((rec, res) => (accountOf(rec) === 'alpha' ? json(res, 500, { error: { message: 'boom' } }) : json(res, 200, chatOk('ok'))));
    const c = newCase('pool-infra', { pool: true });
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(200);
      expect(reply.json().content).toEqual([{ type: 'text', text: 'ok' }]);
      expect(fake.requests.map(accountOf)).toEqual(['alpha', 'alpha', 'alpha', 'beta']);
    } finally {
      await c.stop();
    }
  }, 20000);

  it('pool: when both accounts end in 5xx, the last held answer is sent in the Anthropic envelope', async () => {
    const fake = await fakeProvider((rec, res) => json(res, accountOf(rec) === 'alpha' ? 500 : 502, { error: { message: `${accountOf(rec)} is down` } }));
    const c = newCase('pool-infra-final', { pool: true });
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(502);
      expect(reply.json()).toEqual({ type: 'error', error: { type: 'api_error', message: 'beta is down' } });
      expect(fake.requests.map(accountOf)).toEqual(['alpha', 'alpha', 'alpha', 'beta']);
    } finally {
      await c.stop();
    }
  }, 20000);

  it('pool: with every account benched, a translated request is answered in the Anthropic envelope and no provider request is made', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 429, { error: { message: `${accountOf(rec)} quota used up` } }, { 'retry-after': accountOf(rec) === 'alpha' ? '251000' : '7200' }));
    const c = newCase('pool-exhausted', { pool: true });
    const port = await startProxy(c, fake.url);
    try {
      const first = await post(port, '/v1/messages', chatUser);
      expect(first.status).toBe(429);
      expect(first.json()).toEqual({ type: 'error', error: { type: 'rate_limit_error', message: 'beta quota used up' } });
      expect(Number(first.headers['retry-after'])).toBeGreaterThan(7190);
      expect(Number(first.headers['retry-after'])).toBeLessThanOrEqual(7200);
      expect(fake.requests).toHaveLength(2);

      const second = await post(port, '/v1/messages', chatUser);
      expect(second.status).toBe(429);
      expect(fake.requests).toHaveLength(2);
    } finally {
      await c.stop();
    }
  });

  // Tool shim: a model without native tool calling. The provider gets the tools in its system prompt and no tools field;
  // a call written as <tool_call>{json}</tool_call> in its answer becomes a tool_use block for the client.
  // A profile translates all of its tiers or none (a mix is a profile error), so haiku gets a translated wireApi too.
  const SHIM_MODELS = {
    opus: { id: 'shim-model', wireApi: 'chat-completions', toolShim: true },
    sonnet: { id: 'resp-model', wireApi: 'responses' },
    haiku: { id: 'plain-model', wireApi: 'chat-completions' },
  };
  const SHIM_CALL = '<tool_call>{"name":"Read","arguments":{"file_path":"/a"}}</tool_call>';
  const SHIM_TOOLS = [{ name: 'Read', description: 'read a file', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } }];
  const shimUser = { model: 'shim-model', max_tokens: 50, messages: [{ role: 'user', content: 'read a' }], tools: SHIM_TOOLS };

  it('tool shim switch: a running server is replaced when the switch changes, both ways', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const c = newCase('shim-switch', { models: SHIM_MODELS });
    const args = ['start', '--profile', 'acme', '--upstream', fake.url, '--state-dir', c.stateDir, '--port', '0',
      '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'];
    const pid = () => readFileSync(join(c.stateDir, 'proxy.pid'), 'utf8').trim();
    try {
      const off = await run(args, c.env);
      expect(off.code, off.err).toBe(0);
      const offPid = pid();
      const on = await run(args, { ...c.env, OMC_PROVIDER_TOOL_SHIM: '1' });
      expect(on.code, on.err).toBe(0);
      expect(on.out).not.toContain('already running');
      expect(pid()).not.toBe(offPid);
      const onPid = pid();
      const back = await run(args, c.env);
      expect(back.out).not.toContain('already running');
      expect(pid()).not.toBe(onPid);
    } finally {
      await run(['stop', '--state-dir', c.stateDir], c.env);
    }
  }, 60000);

  it('tool shim: code is text by the CommonMark fence and span rules, and a call outside code is a call', async () => {
    const readUse = expect.objectContaining({ type: 'tool_use', name: 'Read', input: { file_path: '/a' } });
    const quoted = 'Format:\n```\n<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>\n```\nThat is the format.';
    const writing = '<tool_call>{"name":"Write","arguments":{"file_path":"/a","content":"a </tool_call> b"}}</tool_call>';
    const twoTicks = '<tool_call>{"name":"Bash","arguments":{"command":"echo a`b"}}</tool_call>'
      + '<tool_call>{"name":"Read","arguments":{"file_path":"/c`d"}}</tool_call>';
    const text = (answer) => [{ type: 'text', text: answer }];
    const cases = [
      { answer: quoted, content: text(quoted), stop: 'end_turn' },
      { answer: writing, content: [expect.objectContaining({ type: 'tool_use', name: 'Write', input: { file_path: '/a', content: 'a </tool_call> b' } })], stop: 'tool_use' },
      { answer: `Format: \`${SHIM_CALL}\` is the format.`, content: text(`Format: \`${SHIM_CALL}\` is the format.`), stop: 'end_turn' },
      { answer: `Format: \`\`${SHIM_CALL}\`\` is the format.`, content: text(`Format: \`\`${SHIM_CALL}\`\` is the format.`), stop: 'end_turn' },
      { answer: `\`\`\`\`\n\`\`\`\n${SHIM_CALL}\n\`\`\`\``, content: text(`\`\`\`\`\n\`\`\`\n${SHIM_CALL}\n\`\`\`\``), stop: 'end_turn' },
      { answer: `~~~\n\`\`\`\n${SHIM_CALL}\n~~~`, content: text(`~~~\n\`\`\`\n${SHIM_CALL}\n~~~`), stop: 'end_turn' },
      { answer: `- \`\`\`\n  ${SHIM_CALL}\n  \`\`\``, content: text(`- \`\`\`\n  ${SHIM_CALL}\n  \`\`\``), stop: 'end_turn' },
      { answer: `> \`\`\`\n> ${SHIM_CALL}\n> \`\`\``, content: text(`> \`\`\`\n> ${SHIM_CALL}\n> \`\`\``), stop: 'end_turn' },
      { answer: `- \`\`\`\n  x\n  \`\`\`\n${SHIM_CALL}`, content: [...text('- ```\n  x\n  ```'), readUse], stop: 'tool_use' },
      { answer: `\`\`\`npm test\`\`\` runs the tests.\n${SHIM_CALL}`, content: [...text('```npm test``` runs the tests.'), readUse], stop: 'tool_use' },
      { answer: `1. Format:\n\n    ~~~\n    ${SHIM_CALL}\n    ~~~`, content: text(`1. Format:\n\n    ~~~\n    ${SHIM_CALL}\n    ~~~`), stop: 'end_turn' },
      { answer: `10. Format:\n\n     ~~~\n     ${SHIM_CALL}\n  ~~~`, content: text(`10. Format:\n\n     ~~~\n     ${SHIM_CALL}\n  ~~~`), stop: 'end_turn' },
      { answer: `1. Format:\n\n    ~~~\n    x\n    ~~~\n${SHIM_CALL}`, content: [...text('1. Format:\n\n    ~~~\n    x\n    ~~~'), readUse], stop: 'tool_use' },
      { answer: `> \`\`\`\n> x\n${SHIM_CALL}`, content: [...text('> ```\n> x'), readUse], stop: 'tool_use' },
      { answer: `\`\`\`\n${SHIM_CALL}`, content: text(`\`\`\`\n${SHIM_CALL}`), stop: 'end_turn' },
      { answer: twoTicks, content: [expect.objectContaining({ type: 'tool_use', name: 'Bash', input: { command: 'echo a`b' } }), expect.objectContaining({ type: 'tool_use', name: 'Read', input: { file_path: '/c`d' } })], stop: 'tool_use' },
    ];
    const fake = await fakeProvider((rec, res, n) => json(res, 200, {
      id: `chatcmpl-q${n}`,
      choices: [{ message: { role: 'assistant', content: cases[n - 1].answer }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
    const c = newCase('shim-parse', { models: SHIM_MODELS });
    c.env.OMC_PROVIDER_TOOL_SHIM = '1';
    const port = await startProxy(c, fake.url);
    try {
      for (const { answer, content, stop } of cases) {
        const reply = await post(port, '/v1/messages', shimUser);
        expect(reply.json().content, answer).toEqual(content);
        expect(reply.json().stop_reason, answer).toBe(stop);
      }
      expect(JSON.parse(fake.requests[0].body).messages[0].content).toContain('A call inside a fenced code block or inside backticks is only an example');
    } finally {
      await c.stop();
    }
  });

  it('tool shim: 20 000 code spans in one paragraph are paired in one pass, and the call after them is read in time', async () => {
    const readUse = expect.objectContaining({ type: 'tool_use', name: 'Read', input: { file_path: '/a' } });
    const prose = '`a` '.repeat(20000).trim();
    const fake = await fakeProvider((rec, res) => json(res, 200, {
      id: 'chatcmpl-spans',
      choices: [{ message: { role: 'assistant', content: `${prose} ${SHIM_CALL}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
    const c = newCase('shim-spans', { models: SHIM_MODELS });
    c.env.OMC_PROVIDER_TOOL_SHIM = '1';
    const port = await startProxy(c, fake.url);
    try {
      const started = Date.now();
      const reply = await post(port, '/v1/messages', shimUser);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(reply.json().content).toEqual([{ type: 'text', text: prose }, readUse]);
      expect(reply.json().stop_reason).toBe('tool_use');
    } finally {
      await c.stop();
    }
  });

  it('tool shim: with tool_choice none or no tools the prompt lists no tools and the answer is not read for calls; any and tool ask for a call', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, {
      id: 'chatcmpl-c',
      choices: [{ message: { role: 'assistant', content: SHIM_CALL }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
    const c = newCase('shim-choice', { models: SHIM_MODELS });
    c.env.OMC_PROVIDER_TOOL_SHIM = '1';
    const port = await startProxy(c, fake.url);
    try {
      const none = await post(port, '/v1/messages', { ...shimUser, tool_choice: { type: 'none' } });
      expect(none.json().content).toEqual([{ type: 'text', text: SHIM_CALL }]);
      expect(none.json().stop_reason).toBe('end_turn');
      expect(fake.requests[0].body).not.toContain('file_path');
      const noTools = await post(port, '/v1/messages', { model: 'shim-model', max_tokens: 50, messages: [{ role: 'user', content: 'read a' }] });
      expect(noTools.json().content).toEqual([{ type: 'text', text: SHIM_CALL }]);
      expect(noTools.json().stop_reason).toBe('end_turn');
      const forced = await post(port, '/v1/messages', { ...shimUser, tool_choice: { type: 'tool', name: 'Read' } });
      expect(forced.json().stop_reason).toBe('tool_use');
      expect(JSON.parse(fake.requests[2].body).messages[0].content).toContain('You must call the tool Read in this answer.');
      const any = await post(port, '/v1/messages', { ...shimUser, tool_choice: { type: 'any' } });
      expect(any.json().stop_reason).toBe('tool_use');
      expect(JSON.parse(fake.requests[3].body).messages[0].content).toContain('You must call one of the tools below in this answer.');
    } finally {
      await c.stop();
    }
  });

  it('tool shim stream: an answer without a call streams its whole text; a responses model with the shim streams its call', async () => {
    const fake = await fakeProvider((rec, res, n) => {
      sseHead(res);
      if (n === 1) {
        chunk(res, { id: 'c7', choices: [{ delta: { content: 'All done.' }, finish_reason: null }] });
        chunk(res, { id: 'c7', choices: [{ delta: {}, finish_reason: 'stop' }] });
        res.write('data: [DONE]\n\n');
      } else {
        chunk(res, { type: 'response.output_text.delta', delta: SHIM_CALL });
        chunk(res, { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 4 } } });
      }
      res.end();
    });
    const models = { ...SHIM_MODELS, sonnet: { id: 'resp-model', wireApi: 'responses', toolShim: true } };
    const c = newCase('shim-stream-plain', { models });
    c.env.OMC_PROVIDER_TOOL_SHIM = '1';
    const port = await startProxy(c, fake.url);
    try {
      const plain = await post(port, '/v1/messages', { ...shimUser, stream: true });
      const plainEvents = sseEvents(plain.text);
      expect(plainEvents.filter((e) => e.event === 'content_block_delta' && e.data.delta.type === 'text_delta').map((e) => e.data.delta.text).join('')).toBe('All done.');
      expect(plainEvents.find((e) => e.event === 'message_delta').data.delta.stop_reason).toBe('end_turn');
      const call = await post(port, '/v1/messages', { ...shimUser, model: 'resp-model', stream: true });
      const callEvents = sseEvents(call.text);
      expect(callEvents.find((e) => e.event === 'content_block_start').data.content_block).toMatchObject({ type: 'tool_use', name: 'Read' });
      expect(callEvents.some((e) => e.event === 'content_block_delta' && e.data.delta.type === 'text_delta')).toBe(false);
      expect(callEvents.find((e) => e.event === 'message_delta').data.delta.stop_reason).toBe('tool_use');
    } finally {
      await c.stop();
    }
  });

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

  it('tool shim on: a tier without toolShim keeps its tools and its answer text', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, {
      id: 'chatcmpl-s4',
      choices: [{ message: { role: 'assistant', content: SHIM_CALL }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
    const c = newCase('shim-plain', { models: SHIM_MODELS });
    c.env.OMC_PROVIDER_TOOL_SHIM = '1';
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...shimUser, model: 'plain-model' });
      expect(JSON.parse(fake.requests[0].body).tools[0].function.name).toBe('Read');
      expect(reply.json().content).toEqual([{ type: 'text', text: SHIM_CALL }]);
    } finally {
      await c.stop();
    }
  });

  it('tool shim stream: an unclosed fence hides the call in the stream too: the whole text streams as text', async () => {
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      chunk(res, { id: 'c8', choices: [{ delta: { content: 'Format:\n```\n' }, finish_reason: null }] });
      chunk(res, { id: 'c8', choices: [{ delta: { content: SHIM_CALL }, finish_reason: null }] });
      chunk(res, { id: 'c8', choices: [{ delta: {}, finish_reason: 'stop' }] });
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const c = newCase('shim-stream-fence', { models: SHIM_MODELS });
    c.env.OMC_PROVIDER_TOOL_SHIM = '1';
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...shimUser, stream: true });
      const events = sseEvents(reply.text);
      expect(events.some((e) => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use')).toBe(false);
      expect(events.filter((e) => e.event === 'content_block_delta' && e.data.delta.type === 'text_delta').map((e) => e.data.delta.text).join('')).toBe(`Format:\n\`\`\`\n${SHIM_CALL}`);
      expect(events.find((e) => e.event === 'message_delta').data.delta.stop_reason).toBe('end_turn');
    } finally {
      await c.stop();
    }
  });

  it('tool shim stream: text before the call and a tag split across two chunks give one tool_use block', async () => {
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      chunk(res, { id: 'c6', choices: [{ delta: { content: 'Reading now. <tool_' }, finish_reason: null }] });
      chunk(res, { id: 'c6', choices: [{ delta: { content: 'call>{"name":"Read","arguments":{"file_path":"/a"}}</tool_call>' }, finish_reason: null }] });
      chunk(res, { id: 'c6', choices: [{ delta: {}, finish_reason: 'stop' }] });
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const c = newCase('shim-stream-split', { models: SHIM_MODELS });
    c.env.OMC_PROVIDER_TOOL_SHIM = '1';
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...shimUser, stream: true });
      expect(reply.status).toBe(200);
      const events = sseEvents(reply.text);
      const start = events.find((e) => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use');
      expect(start.data.content_block).toMatchObject({ name: 'Read' });
      const text = events
        .filter((e) => e.event === 'content_block_delta' && e.data.delta.text !== undefined)
        .map((e) => e.data.delta.text)
        .join('');
      expect(text).toBe('Reading now.');
      const input = events
        .filter((e) => e.event === 'content_block_delta' && e.data.delta.partial_json !== undefined)
        .map((e) => e.data.delta.partial_json)
        .join('');
      expect(JSON.parse(input)).toEqual({ file_path: '/a' });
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
    const c = newCase('shim-anthropic', { models: { ...PLAIN, haiku: { id: 'plain-model', toolShim: true } } });
    const result = await run(['start', '--profile', 'acme', '--upstream', 'http://127.0.0.1:9', '--state-dir', c.stateDir, '--port', '0'], c.env);
    expect(result.code).toBe(2);
    expect(result.err).toContain('models.haiku.toolShim');
  });
});
