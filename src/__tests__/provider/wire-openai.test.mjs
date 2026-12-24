/* global process, Buffer, URL, setTimeout, clearTimeout */
// Acceptance tests of the wire translation in the local provider proxy. A profile model whose
// wireApi is "chat-completions" or "responses" is answered by a fake OpenAI-compatible provider on
// 127.0.0.1; the client side always sees Anthropic Messages answers. A model without wireApi (or with
// "anthropic") must reach the provider byte for byte unchanged.
import { describe, expect, it, beforeAll, afterAll, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { fakeKeyFile, makeTmp } from './_helpers.mjs';
import { streamTranslated } from '../../../scripts/provider/provider-proxy.mjs';

const SCRIPT = fileURLToPath(new URL('../../../scripts/provider/provider-proxy.mjs', import.meta.url));
const KEY = 'FAKE-KEY-WIRE-0123456789';
// Keys of the two accounts of a pool profile; the fake provider tells the accounts apart by the key they carry.
const POOL_KEYS = { alpha: 'FAKE-KEY-WIRE-ALPHA-0001', beta: 'FAKE-KEY-WIRE-BETA-0002' };
// Key of the one account of a fallback profile.
const BACKUP_KEY = 'FAKE-KEY-WIRE-GAMMA-0003';
// A profile translates all of its tiers or none (a mix is a profile error), so the translated fixture gives every tier a translated wireApi.
const MODELS = {
  opus: { id: 'chat-model', wireApi: 'chat-completions' },
  sonnet: { id: 'resp-model', wireApi: 'responses' },
  haiku: { id: 'plain-model', wireApi: 'chat-completions' },
};
// A profile without any wireApi: every tier is sent unchanged to the Anthropic route.
const PLAIN = { opus: { id: 'plain-model' }, sonnet: { id: 'plain-model' }, haiku: { id: 'plain-model' } };

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// The proxy's server.out and proxy.log of a case: the message of a failed assertion names what the server printed. An uncaught error
// in the proxy is logged to proxy.log (provider-proxy.mjs, uncaughtException), not to server.out.
const serverOut = (c) => ['server.out', 'proxy.log']
  .map((name) => `--- ${name}\n${existsSync(join(c.stateDir, name)) ? readFileSync(join(c.stateDir, name), 'utf8') : '<none>'}`)
  .join('\n');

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
  function poolAccount(dir, id, key = POOL_KEYS[id]) {
    const file = join(dir, `key-${id}`);
    writeFileSync(file, `${key}\n`, { mode: 0o600 });
    return { id, label: `${id} label`, type: 'api-key', key: { file } };
  }

  // Profile file with one provider "acme" whose baseUrl is the fake provider (loopback http is allowed). With pool, the
  // provider has two accounts and the account pool is switched on instead of the single key.
  // With fallback ({ baseUrl, models }), the pool profile falls back to a profile "backup" with one account; pool must be true.
  function newCase(name, { models = MODELS, baseUrl = 'https://llm.acme.example/v1', pool = false, fallback = null } = {}) {
    counter++;
    const dir = join(tmp.dir, `${name}-${counter}`);
    mkdirSync(join(dir, 'home'), { recursive: true });
    const keyFile = fakeKeyFile(dir, KEY);
    const file = join(dir, 'providers.jsonc');
    const source = pool
      ? { accounts: Object.keys(POOL_KEYS).map((id) => poolAccount(dir, id)), accountPool: { enabled: true } }
      : { apiKey: { file: keyFile } };
    const doc = { defaultProfile: 'acme', profiles: { acme: { baseUrl, ...source, models } } };
    if (fallback !== null) {
      doc.profiles.acme.accountPool.fallbackProfile = 'backup';
      doc.profiles.backup = {
        baseUrl: fallback.baseUrl,
        stateDir: join(dir, 'state-backup'),
        accounts: [poolAccount(dir, 'gamma', BACKUP_KEY)],
        accountPool: { enabled: true },
        models: fallback.models,
      };
    }
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: join(dir, 'home'), OMC_PROVIDER_PROFILES_FILE: file };
    return { dir, file, env, stateDir: join(dir, 'state'), keyFile };
  }

  // retryMaxAttempts is passed when a test needs a bounded retry count; the proxy default (0) retries without end.
  async function startProxy(c, upstream, retryMaxAttempts = null) {
    const args = ['start', '--profile', 'acme', '--upstream', upstream, '--state-dir', c.stateDir, '--port', '0',
      '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'];
    if (retryMaxAttempts !== null) args.push('--retry-max-attempts', String(retryMaxAttempts));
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
      // Effort reaches the provider only through Responses: a chat-completions request carries no effort field.
      expect(body).not.toHaveProperty('reasoning_effort');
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

  // The provider breaks the connection after one chunk. The client gets an error event and never a message_stop.
  async function brokenStream(model, frame) {
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      res.write(`data: ${JSON.stringify(frame)}\n\n`, () => res.destroy());
    });
    const c = newCase('broken');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...chatUser, model, stream: true });
      expect(reply.status).toBe(200);
      const events = sseEvents(reply.text).filter((e) => e.event !== 'ping');
      expect(events[0].event).toBe('message_start');
      expect(events.at(-1)).toMatchObject({ event: 'error', data: { type: 'error', error: { type: 'api_error' } } });
      expect(events.map((e) => e.event)).not.toContain('message_stop');
    } finally {
      await c.stop();
    }
  }

  it('chat-completions stream broken by the provider: the client gets an error event and no message_stop', async () => {
    await brokenStream('chat-model', { id: 'c4', choices: [{ delta: { content: 'a' }, finish_reason: null }] });
  }, 15000);

  it('responses stream broken by the provider: the client gets an error event and no message_stop', async () => {
    await brokenStream('resp-model', { type: 'response.output_text.delta', delta: 'a' });
  }, 15000);

  it('a document block in a user turn goes out as a text block that names it, without its content, and the session goes on', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const c = newCase('document');
    const port = await startProxy(c, fake.url);
    try {
      const document = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } };
      const reply = await post(port, '/v1/messages', { model: 'chat-model', max_tokens: 50, messages: [{ role: 'user', content: [document] }] });
      expect(reply.status).toBe(200);
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0].body).toContain('content block of type document was not passed on because the model cannot read it');
      expect(fake.requests[0].body).not.toContain('JVBERi0=');
    } finally {
      await c.stop();
    }
  });

  it('a responses answer with status failed is an error in the Anthropic envelope, not an empty message', async () => {
    let answer = { status: 'failed', error: { message: 'boom' }, output: [] };
    const fake = await fakeProvider((rec, res) => json(res, 200, { id: 'resp_f', usage: { input_tokens: 1, output_tokens: 0 }, ...answer }));
    const c = newCase('responses-failed');
    const port = await startProxy(c, fake.url);
    try {
      const failed = await post(port, '/v1/messages', { ...chatUser, model: 'resp-model' });
      expect(failed.status).toBe(502);
      expect(failed.json()).toEqual({ type: 'error', error: { type: 'api_error', message: 'boom' } });
      answer = { status: 'failed', error: { code: 'context_length_exceeded', message: 'too long' }, output: [] };
      const overflow = await post(port, '/v1/messages', { ...chatUser, model: 'resp-model' });
      expect(overflow.status).toBe(400);
      expect(overflow.json()).toEqual({ type: 'error', error: { type: 'invalid_request_error', message: 'capability_rejected: prompt_too_long. too long' } });
    } finally {
      await c.stop();
    }
  });

  it('a context overflow reported inside a responses stream is an overflow error event with the capability token', async () => {
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      chunk(res, { type: 'response.failed', response: { id: 'resp_s', status: 'failed', error: { code: 'context_length_exceeded', message: 'too long' } } });
      res.end();
    });
    const c = newCase('stream-overflow');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...chatUser, model: 'resp-model', stream: true });
      const events = sseEvents(reply.text).filter((e) => e.event !== 'ping');
      expect(events.at(-1)).toEqual({ event: 'error', data: { type: 'error', error: { type: 'invalid_request_error', message: 'capability_rejected: prompt_too_long. too long' } } });
    } finally {
      await c.stop();
    }
  });

  it('a profile model with the one-million marker matches a request without it, and the provider gets the id without the marker', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const models = { opus: { id: 'chat-model[1m]', wireApi: 'chat-completions' }, sonnet: { id: 'resp-model', wireApi: 'responses' }, haiku: { id: 'plain-model', wireApi: 'chat-completions' } };
    const c = newCase('marker', { models });
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(200);
      expect(fake.requests[0].url).toBe('/chat/completions');
      expect(JSON.parse(fake.requests[0].body).model).toBe('chat-model');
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
      expect(body.store).toBe(false);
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

  it('a server tool (a type other than custom) is refused with 400 and the tool name; no provider request is made', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const c = newCase('server-tool');
    const port = await startProxy(c, fake.url);
    try {
      const tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }];
      for (const model of ['chat-model', 'resp-model']) {
        const reply = await post(port, '/v1/messages', { model, max_tokens: 50, tools, messages: [{ role: 'user', content: 'search' }] });
        expect(reply.status).toBe(400);
        expect(reply.text).toContain('web_search');
      }
      expect(fake.requests).toHaveLength(0);
    } finally {
      await c.stop();
    }
  });

  it('a content block the translation cannot carry becomes a text notice in its place, also inside a tool_result; tool_reference names its tool; thinking blocks are dropped', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const c = newCase('blocks');
    const port = await startProxy(c, fake.url);
    try {
      const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AAAA' } };
      const top = await post(port, '/v1/messages', { model: 'chat-model', max_tokens: 50, messages: [{ role: 'user', content: [pdf, { type: 'text', text: 'summarize' }] }] });
      expect(top.status).toBe(200);
      expect(fake.requests[0].body).toContain('[content block of type document was not passed on because the model cannot read it]');
      const nested = await post(port, '/v1/messages', { model: 'resp-model', max_tokens: 50, messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: [{ type: 'tool_reference', tool_name: 'Read' }, pdf] }] }] });
      expect(nested.status).toBe(200);
      expect(fake.requests[1].body).toContain('[content block of type document was not passed on because the model cannot read it]');
      expect(fake.requests[1].body).toContain('[tool reference: Read]');

      const kept = await post(port, '/v1/messages', { model: 'chat-model', max_tokens: 50, messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm', signature: 'sig' }, { type: 'redacted_thinking', data: 'enc' }, { type: 'text', text: 'hello' }] },
        { role: 'user', content: 'again' },
      ] });
      expect(kept.status).toBe(200);
      expect(JSON.parse(fake.requests[2].body).messages).toEqual([
        { role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'again' },
      ]);
    } finally {
      await c.stop();
    }
  });

  it('a content block that became a notice stays a notice in the next turn of the same history, in both formats', async () => {
    const fake = await fakeProvider((rec, res) => (rec.url === '/responses'
      ? json(res, 200, { id: 'resp_t', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 1, output_tokens: 1 } })
      : json(res, 200, chatOk('ok'))));
    const c = newCase('two-turns');
    const port = await startProxy(c, fake.url);
    try {
      const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AAAA' } };
      const history = [
        { role: 'user', content: [pdf, { type: 'text', text: 'summarize' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Reading.' }, { type: 'tool_use', id: 'toolu_x', name: 'Read', input: { path: 'a' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: [{ type: 'tool_reference', tool_name: 'Read' }, pdf] }] },
      ];
      for (const model of ['chat-model', 'resp-model']) {
        const first = await post(port, '/v1/messages', { model, max_tokens: 50, messages: history });
        expect(first.status, `${model} turn 1`).toBe(200);
        const next = [...history, { role: 'assistant', content: [{ type: 'text', text: 'Summary.' }] }, { role: 'user', content: 'again' }];
        const second = await post(port, '/v1/messages', { model, max_tokens: 50, messages: next });
        expect(second.status, `${model} turn 2`).toBe(200);
        for (const request of fake.requests.slice(-2)) {
          expect(request.body).toContain('[content block of type document was not passed on because the model cannot read it]');
          expect(request.body).toContain('[tool reference: Read]');
        }
      }
    } finally {
      await c.stop();
    }
  });

  it('an answer cut at the output limit without a stream leaves out a call whose arguments are not complete, in both formats', async () => {
    const fake = await fakeProvider((rec, res) => (rec.url === '/responses'
      ? json(res, 200, { id: 'resp_cut', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [
        { type: 'message', content: [{ type: 'output_text', text: 'part' }] },
        { type: 'function_call', call_id: 'call_ok', name: 'Read', arguments: '{"path":"a"}' },
        { type: 'function_call', call_id: 'call_cut', name: 'Read', arguments: '{"pa' },
        { type: 'function_call', call_id: 'call_empty', name: 'Read', arguments: '' },
      ], usage: { input_tokens: 3, output_tokens: 9 } })
      : json(res, 200, { id: 'c_cut', choices: [{ message: { role: 'assistant', content: 'part', tool_calls: [
        { id: 'call_ok', type: 'function', function: { name: 'Read', arguments: '{"path":"a"}' } },
        { id: 'call_cut', type: 'function', function: { name: 'Read', arguments: '{"pa' } },
        { id: 'call_empty', type: 'function', function: { name: 'Read', arguments: '' } },
      ] }, finish_reason: 'length' }], usage: { prompt_tokens: 3, completion_tokens: 9 } })));
    const c = newCase('cut');
    const port = await startProxy(c, fake.url);
    try {
      for (const model of ['chat-model', 'resp-model']) {
        const reply = await post(port, '/v1/messages', { model, max_tokens: 50, messages: [{ role: 'user', content: 'read a' }] });
        expect(reply.status, model).toBe(200);
        expect(reply.json().stop_reason, model).toBe('max_tokens');
        expect(reply.json().content, model).toEqual([{ type: 'text', text: 'part' }, { type: 'tool_use', id: expect.any(String), name: 'Read', input: { path: 'a' } }]);
      }
    } finally {
      await c.stop();
    }
  });

  it('an answer that is not cut and holds a call with incomplete arguments is refused with 502, in both formats', async () => {
    const fake = await fakeProvider((rec, res) => (rec.url === '/responses'
      ? json(res, 200, { id: 'resp_bad', status: 'completed', output: [{ type: 'function_call', call_id: 'call_bad', name: 'Read', arguments: '{"pa' }], usage: { input_tokens: 1, output_tokens: 1 } })
      : json(res, 200, { id: 'c_bad', choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_bad', type: 'function', function: { name: 'Read', arguments: '{"pa' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })));
    const c = newCase('bad-args');
    const port = await startProxy(c, fake.url);
    try {
      for (const model of ['chat-model', 'resp-model']) {
        const reply = await post(port, '/v1/messages', { model, max_tokens: 50, messages: [{ role: 'user', content: 'read a' }] });
        expect(reply.status, model).toBe(502);
      }
    } finally {
      await c.stop();
    }
  });

  it('a context overflow inside a stream carries the capability token of an HTTP overflow, with its type and message', async () => {
    const error = { code: 'context_length_exceeded', message: 'Your input exceeds the context window of this model.' };
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      if (rec.url === '/responses') chunk(res, { type: 'response.failed', response: { status: 'failed', error } });
      else chunk(res, { id: 'c1', error });
      res.end();
    });
    const c = newCase('stream-overflow');
    const port = await startProxy(c, fake.url);
    try {
      for (const model of ['resp-model', 'chat-model']) {
        const reply = await post(port, '/v1/messages', { model, max_tokens: 50, stream: true, messages: [{ role: 'user', content: 'hi' }] });
        expect(reply.status).toBe(200);
        const failure = sseEvents(reply.text).find((e) => e.event === 'error');
        expect(failure.data.error).toEqual({ type: 'invalid_request_error', message: `capability_rejected: prompt_too_long. ${error.message}` });
      }
    } finally {
      await c.stop();
    }
  });

  it('chat-completions stream: tool calls without index are told apart by their ids', async () => {
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      chunk(res, { id: 'c4', choices: [{ delta: { tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'Read', arguments: '{"a":1}' } }] }, finish_reason: null }] });
      chunk(res, { id: 'c4', choices: [{ delta: { tool_calls: [{ id: 'call_b', type: 'function', function: { name: 'Read', arguments: '{"b":2}' } }] }, finish_reason: null }] });
      chunk(res, { id: 'c4', choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const c = newCase('tools-no-index');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...chatUser, stream: true, tools: [{ name: 'Read', input_schema: { type: 'object' } }] });
      const events = sseEvents(reply.text);
      expect(events.filter((e) => e.event === 'content_block_start').map((e) => e.data.content_block.name)).toEqual(['Read', 'Read']);
      const inputOf = (index) => JSON.parse(events.filter((e) => e.event === 'content_block_delta' && e.data.index === index).map((e) => e.data.delta.partial_json).join(''));
      expect(inputOf(0)).toEqual({ a: 1 });
      expect(inputOf(1)).toEqual({ b: 2 });
      expect(events.find((e) => e.event === 'message_delta').data.delta.stop_reason).toBe('tool_use');
    } finally {
      await c.stop();
    }
  });

  it('responses stream: an answer cut at max_output_tokens ends with max_tokens, also when a function call was open', async () => {
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      chunk(res, { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_m', name: 'Read', arguments: '' } });
      chunk(res, { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"pa' });
      chunk(res, { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 2, output_tokens: 50 } } });
      res.end();
    });
    const c = newCase('responses-cut');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { model: 'resp-model', max_tokens: 50, stream: true, tools: [{ name: 'Read', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: 'read' }] });
      expect(sseEvents(reply.text).find((e) => e.event === 'message_delta').data.delta.stop_reason).toBe('max_tokens');
    } finally {
      await c.stop();
    }
  });

  it('tool ids of two answers that both number their call call_0 differ; a later tool_result maps back to the provider id', async () => {
    const fake = await fakeProvider((rec, res, n) => json(res, 200, { id: `c${n}`, choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'Read', arguments: '{"path":"a"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const c = newCase('tool-ids');
    const port = await startProxy(c, fake.url);
    try {
      const tools = [{ name: 'Read', input_schema: { type: 'object' } }];
      const first = (await post(port, '/v1/messages', { ...chatUser, tools })).json();
      const second = (await post(port, '/v1/messages', { ...chatUser, tools })).json();
      const idSecond = second.content[0].id;
      expect(first.content[0].id).not.toBe(idSecond);
      const reply = await post(port, '/v1/messages', { model: 'chat-model', max_tokens: 50, messages: [
        { role: 'user', content: 'read' },
        { role: 'assistant', content: [{ type: 'tool_use', id: idSecond, name: 'Read', input: { path: 'a' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: idSecond, content: 'B' }] },
      ] });
      expect(reply.status).toBe(200);
      expect(JSON.parse(fake.requests[2].body).messages[2]).toEqual({ role: 'tool', tool_call_id: 'call_0', content: 'B' });
    } finally {
      await c.stop();
    }
  });

  it('the window probe runs without CLAUDE_CONFIG_DIR: its launcher sees it unset and never the owner config directory', async () => {
    const dir = join(tmp.dir, 'probe');
    mkdirSync(dir, { recursive: true });
    const launcher = join(dir, 'launcher.sh');
    writeFileSync(launcher, 'printf "config=%s\\n" "${CLAUDE_CONFIG_DIR-unset}"\n');
    const probe = fileURLToPath(new URL('../../../scripts/provider/probe-model-window.sh', import.meta.url));
    const owner = join(dir, 'owner-config');
    const result = await new Promise((done) => {
      const child = spawn('bash', [probe], { env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: owner, PROVIDER_LAUNCH: `bash ${launcher}` }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('close', (code) => done({ code, out }));
    });
    expect(result.code).toBe(0);
    expect(result.out.match(/config=\S*/g)).toEqual(['config=unset', 'config=unset']);
  }, 15000);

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

  it('chat-completions stream: usage, a 40-character commit id in text and in tool arguments reach the client unchanged', async () => {
    const sha = sha256('commit').slice(0, 40);
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      chunk(res, { id: 'c1', choices: [{ delta: { content: `commit ${sha}` }, finish_reason: null }] });
      chunk(res, { id: 'c1', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Read', arguments: '{"ref":"' } }] }, finish_reason: null }] });
      chunk(res, { id: 'c1', choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: `${sha}"}` } }] }, finish_reason: null }] });
      chunk(res, { id: 'c1', choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      chunk(res, { id: 'c1', choices: [], usage: { prompt_tokens: 4, completion_tokens: 3 } });
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const c = newCase('stream-frames');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...chatUser, stream: true });
      expect(reply.status).toBe(200);
      const events = sseEvents(reply.text);
      expect(events.find((e) => e.event === 'message_delta').data.usage).toEqual({ input_tokens: 4, output_tokens: 3 });
      expect(events.filter((e) => e.event === 'content_block_delta' && e.data.delta.type === 'text_delta').map((e) => e.data.delta.text).join('')).toBe(`commit ${sha}`);
      const input = events.filter((e) => e.event === 'content_block_delta' && e.data.delta.type === 'input_json_delta').map((e) => e.data.delta.partial_json).join('');
      expect(JSON.parse(input)).toEqual({ ref: sha });
    } finally {
      await c.stop();
    }
  }, 15000);

  it('a translator that throws when the provider stream ends answers with one translation failure and closes the answer', async () => {
    const translator = {
      binary: false,
      finished: false,
      stopKnown: false,
      start: () => 'start;',
      push: (text) => text,
      end: () => { throw new Error('translator end failed'); },
      fail: (message) => `fail:${message};`,
    };
    const written = [];
    const res = { writeHead() {}, write: (text) => { written.push(text); return true; }, once() {}, end() { written.push('<end>'); } };
    const upstreamRes = Object.assign(new EventEmitter(), { pause() {}, resume() {}, destroy() {}, complete: true });
    const answered = streamTranslated(res, upstreamRes, translator, 120000);
    upstreamRes.emit('data', Buffer.from('partial'));
    upstreamRes.emit('end');
    await answered;
    expect(written).toEqual(['start;', 'partial', 'fail:translation failed;', '<end>']);
  });

  it('a provider that goes silent after its headers ends the stream with an error event naming the silence', async () => {
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      // Node sends the headers only with the first body write. Flush them so the proxy sees the answer and the silence bound applies,
      // not the response header timeout.
      res.flushHeaders();
    });
    const c = newCase('silent');
    const args = ['start', '--profile', 'acme', '--upstream', fake.url, '--state-dir', c.stateDir, '--port', '0', '--client-token', 'none',
      '--idle-timeout', '120', '--response-header-timeout-ms', '1500'];
    const started = await run(args, c.env);
    expect(started.code, started.err).toBe(0);
    c.stop = () => run(['stop', '--state-dir', c.stateDir], c.env);
    const port = Number(readFileSync(join(c.stateDir, 'proxy.port'), 'utf8'));
    try {
      // A silent stream should end within about 2 s (silence bound 1.5 s, checked each second). A reply that does not end is named with the
      // proxy's output instead of waiting for the test timeout.
      let timer = null;
      const reply = await Promise.race([
        post(port, '/v1/messages', { ...chatUser, stream: true }),
        new Promise((_, rejectAfter) => { timer = setTimeout(() => rejectAfter(new Error(`no end of the stream 10 s after the request; ${serverOut(c)}`)), 10000); }),
      ]).finally(() => clearTimeout(timer));
      expect(reply.status, serverOut(c)).toBe(200);
      const errors = sseEvents(reply.text).filter((e) => e.event === 'error');
      expect(errors, serverOut(c)).toHaveLength(1);
      expect(errors[0].data.error.message, serverOut(c)).toBe('upstream stream went silent');
    } finally {
      await c.stop();
    }
  }, 20000);

  it('a start with other model ids on the same target and wire API keeps the running server, warns on stderr and exits 0', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const c = newCase('keep', { models: PLAIN });
    const args = ['start', '--profile', 'acme', '--upstream', fake.url, '--state-dir', c.stateDir, '--port', '0',
      '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'];
    const setModels = (models) => writeFileSync(c.file, `${JSON.stringify({ defaultProfile: 'acme', profiles: { acme: { baseUrl: 'https://llm.acme.example/v1', apiKey: { file: c.keyFile }, models } } }, null, 2)}\n`, { mode: 0o600 });
    const pid = () => readFileSync(join(c.stateDir, 'proxy.pid'), 'utf8').trim();
    try {
      const first = await run(args, c.env);
      expect(first.code, first.err).toBe(0);
      const running = pid();
      setModels({ opus: { id: 'other-model' }, sonnet: { id: 'other-model' }, haiku: { id: 'other-model' } });
      const changed = await run(args, c.env);
      expect(changed.code, changed.err).toBe(0);
      expect(changed.out).toContain('already running');
      expect(changed.err).toContain('other models');
      expect(changed.err).toContain('stop');
      expect(pid()).toBe(running);
    } finally {
      await run(['stop', '--state-dir', c.stateDir], c.env);
    }
  }, 60000);

  it('a start that changes the model id of a translated tier replaces the running server', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const c = newCase('translated-id');
    const args = ['start', '--profile', 'acme', '--upstream', fake.url, '--state-dir', c.stateDir, '--port', '0',
      '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'];
    const pid = () => readFileSync(join(c.stateDir, 'proxy.pid'), 'utf8').trim();
    try {
      const first = await run(args, c.env);
      expect(first.code, first.err).toBe(0);
      const running = pid();
      const doc = JSON.parse(readFileSync(c.file, 'utf8'));
      doc.profiles.acme.models.opus.id = 'chat-model-2';
      writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
      const changed = await run(args, c.env);
      expect(changed.code, changed.err).toBe(0);
      expect(changed.out).not.toContain('already running');
      expect(pid()).not.toBe(running);
    } finally {
      await run(['stop', '--state-dir', c.stateDir], c.env);
    }
  }, 60000);

  it('a start with a fallback profile that has extra headers keeps a running server without a fallback, replaces one whose fallback headers differ, and keeps one whose fallback disappears', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const c = newCase('fallback-values', { pool: true, models: PLAIN });
    const args = ['start', '--profile', 'acme', '--upstream', fake.url, '--state-dir', c.stateDir, '--port', '0',
      '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'];
    const pid = () => readFileSync(join(c.stateDir, 'proxy.pid'), 'utf8').trim();
    const editDoc = (edit) => {
      const doc = JSON.parse(readFileSync(c.file, 'utf8'));
      edit(doc);
      writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    };
    const setBackup = (extraHeaders) => editDoc((doc) => {
      doc.profiles.acme.accountPool.fallbackProfile = 'backup';
      doc.profiles.backup = {
        baseUrl: fake.url, stateDir: join(c.dir, 'state-backup'), accounts: [poolAccount(c.dir, 'gamma', BACKUP_KEY)],
        accountPool: { enabled: true }, models: PLAIN, extraHeaders,
      };
    });
    try {
      const first = await run(args, c.env);
      expect(first.code, first.err).toBe(0);
      const running = pid();
      // The fallback profile appears with extra headers: the running server keeps its settings and values, with a warning.
      setBackup({ 'x-zapas': 'one' });
      const appeared = await run(args, c.env);
      expect(appeared.code, appeared.err).toBe(0);
      expect(appeared.out).toContain('already running');
      expect(appeared.err).toContain('other fallback');
      expect(appeared.err).not.toContain('other request values');
      expect(pid()).toBe(running);
      // The running server has no fallback values. It is stopped and started again, so it runs with the fallback profile that has extra headers.
      const stopped = await run(['stop', '--state-dir', c.stateDir], c.env);
      expect(stopped.code, stopped.err).toBe(0);
      const restarted = await run(args, c.env);
      expect(restarted.code, restarted.err).toBe(0);
      expect(restarted.out).not.toContain('already running');
      const withOne = pid();
      expect(withOne).not.toBe(running);
      // Both profiles have a fallback and its extra headers differ: the server is replaced.
      setBackup({ 'x-zapas': 'two' });
      const changed = await run(args, c.env);
      expect(changed.code, changed.err).toBe(0);
      expect(changed.out).not.toContain('already running');
      expect(pid()).not.toBe(withOne);
      const withTwo = pid();
      // The main profile gets an extra body: the server is replaced for the request values, the fallback stays.
      editDoc((doc) => { doc.profiles.acme.extraBody = { top_k: 20 }; });
      const bodyChanged = await run(args, c.env);
      expect(bodyChanged.code, bodyChanged.err).toBe(0);
      expect(bodyChanged.out).not.toContain('already running');
      expect(pid()).not.toBe(withTwo);
      const withBody = pid();
      // The fallback profile disappears: the running server is kept with a warning and keeps its pid.
      editDoc((doc) => { delete doc.profiles.acme.accountPool.fallbackProfile; });
      const disappeared = await run(args, c.env);
      expect(disappeared.code, disappeared.err).toBe(0);
      expect(disappeared.out).toContain('already running');
      expect(disappeared.err).toContain('other fallback');
      expect(pid()).toBe(withBody);
    } finally {
      await run(['stop', '--state-dir', c.stateDir], c.env);
    }
  }, 120000);

  it('a start that changes the model ids of a fallback profile replaces the server for a translated tier and keeps it for an anthropic one', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    // Every tier of the backup carries the same id and wireApi; undefined wireApi is the anthropic route.
    const backup = (id, wireApi) => ({ opus: { id, wireApi }, sonnet: { id, wireApi }, haiku: { id, wireApi } });
    const c = newCase('fallback-ids', { pool: true, models: PLAIN, fallback: { baseUrl: fake.url, models: backup('backup-a') } });
    const args = ['start', '--profile', 'acme', '--upstream', fake.url, '--state-dir', c.stateDir, '--port', '0',
      '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'];
    const pid = () => readFileSync(join(c.stateDir, 'proxy.pid'), 'utf8').trim();
    const setBackup = (models) => {
      const doc = JSON.parse(readFileSync(c.file, 'utf8'));
      doc.profiles.backup.models = models;
      writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    };
    try {
      const first = await run(args, c.env);
      expect(first.code, first.err).toBe(0);
      const running = pid();
      setBackup(backup('backup-b'));
      const anthropicId = await run(args, c.env);
      expect(anthropicId.code, anthropicId.err).toBe(0);
      expect(anthropicId.out).toContain('already running');
      expect(anthropicId.err).toContain('other fallback');
      expect(pid()).toBe(running);
      setBackup(backup('backup-c', 'chat-completions'));
      const translated = await run(args, c.env);
      expect(translated.code, translated.err).toBe(0);
      expect(translated.out).not.toContain('already running');
      expect(pid()).not.toBe(running);
      const translatedPid = pid();
      setBackup(backup('backup-d', 'chat-completions'));
      const translatedId = await run(args, c.env);
      expect(translatedId.code, translatedId.err).toBe(0);
      expect(translatedId.out).not.toContain('already running');
      expect(pid()).not.toBe(translatedPid);
    } finally {
      await run(['stop', '--state-dir', c.stateDir], c.env);
    }
  }, 120000);

  it('a start that translates replaces a running server that reports no settings', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, { limit: 16 }));
    const c = newCase('no-settings');
    const args = ['start', '--profile', 'acme', '--upstream', fake.url, '--state-dir', c.stateDir, '--port', '0',
      '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'];
    // An older server: a process with the proxy's command-line markers (PROXY_MARKER in proxy-state.cjs) that answers /health without settings.
    const old = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'provider-proxy', '_serve'], { stdio: 'ignore' });
    mkdirSync(c.stateDir, { recursive: true });
    writeFileSync(join(c.stateDir, 'proxy.pid'), `${old.pid}\n`);
    writeFileSync(join(c.stateDir, 'proxy.port'), `${new URL(fake.url).port}\n`);
    writeFileSync(join(c.stateDir, 'proxy.target'), `${fake.url}\n`);
    try {
      const started = await run(args, c.env);
      expect(started.code, started.err).toBe(0);
      expect(started.out).not.toContain('already running');
      expect(old.exitCode !== null || old.signalCode !== null).toBe(true);
    } finally {
      old.kill('SIGKILL');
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

  it('a local/ prefix is removed from the model of a translated request; the client keeps the profile id; an anthropic model is sent unchanged', async () => {
    const LOCAL = 'local/Qwen/Qwen2.5-Coder-7B-Instruct';
    const answer = { id: 'c1', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
    const fake = await fakeProvider((rec, res) => json(res, 200, answer));
    const c = newCase('local-prefix', { models: { ...MODELS, opus: { id: LOCAL, wireApi: 'chat-completions' } } });
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...chatUser, model: LOCAL });
      expect(reply.status).toBe(200);
      expect(JSON.parse(fake.requests[0].body).model).toBe('Qwen/Qwen2.5-Coder-7B-Instruct');
      expect(reply.json().model).toBe(LOCAL);
    } finally {
      await c.stop();
    }
    const plain = JSON.stringify({ model: 'local/x', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] });
    const fakePlain = await fakeProvider((rec, res) => json(res, 200, { id: 'msg_2', type: 'message' }));
    const cPlain = newCase('local-plain', { models: { ...PLAIN, haiku: { id: 'local/x' } } });
    const portPlain = await startProxy(cPlain, fakePlain.url);
    try {
      await post(portPlain, '/v1/messages', plain);
      expect(sha256(fakePlain.requests[0].body)).toBe(sha256(plain));
    } finally {
      await cPlain.stop();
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

  it('a provider error event in a stream: one error frame, the key never reaches the client, the message carries [REDACTED]', async () => {
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      res.write(`data: ${JSON.stringify({ error: { message: `bad key ${KEY}` } })}\n\n`);
      res.end();
    });
    const c = newCase('stream-error-key');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...chatUser, stream: true });
      expect(reply.status).toBe(200);
      expect(reply.text).not.toContain(KEY);
      const errors = sseEvents(reply.text).filter((e) => e.event === 'error');
      expect(errors).toHaveLength(1);
      expect(errors[0].data.error.message).toBe('bad key [REDACTED]');
    } finally {
      await c.stop();
    }
  }, 15000);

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

  // The text of every file the server wrote to its state directory: the proxy log and the output files.
  const stateText = (c) => readdirSync(c.stateDir).filter((f) => /\.(log|out)$/.test(f)).map((f) => readFileSync(join(c.stateDir, f), 'utf8')).join('\n');
  // A provider error that echoes the request's authorization header, which carries the key.
  const echoed = (rec) => `rejected ${rec.headers.authorization}`;
  const respUser = { ...chatUser, model: 'resp-model' };

  it('a 400 answer that echoes the key reaches the client and the log without the key', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 400, { error: { message: echoed(rec) } }));
    const c = newCase('mask-400');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(400);
      expect(reply.json().error.message).toContain('[REDACTED]');
      expect(reply.text).not.toContain(KEY);
      expect(stateText(c)).not.toContain(KEY);
    } finally {
      await c.stop();
    }
  });

  it('a 200 answer with status failed that echoes the key reaches the client and the log without the key', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, { id: 'r1', status: 'failed', error: { message: echoed(rec) }, output: [] }));
    const c = newCase('mask-failed');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', respUser);
      expect(reply.status).toBe(502);
      expect(reply.json().error.message).toContain('[REDACTED]');
      expect(reply.text).not.toContain(KEY);
      expect(stateText(c)).not.toContain(KEY);
    } finally {
      await c.stop();
    }
  });

  it('an error event of a stream that echoes the key reaches the client without the key', async () => {
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      chunk(res, { error: { message: echoed(rec) } });
      res.end();
    });
    const c = newCase('mask-stream');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...chatUser, stream: true });
      const error = sseEvents(reply.text).find((e) => e.event === 'error');
      expect(error.data.error.message).toContain('[REDACTED]');
      expect(reply.text).not.toContain(KEY);
      expect(stateText(c)).not.toContain(KEY);
    } finally {
      await c.stop();
    }
  });

  it('pool: 429 answers that echo the account keys reach the client without them, held and exhausted alike', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 429, { error: { message: echoed(rec) } }, { 'retry-after': accountOf(rec) === 'alpha' ? '251000' : '7200' }));
    const c = newCase('mask-pool-429', { pool: true });
    const port = await startProxy(c, fake.url);
    try {
      const held = await post(port, '/v1/messages', chatUser);
      const exhausted = await post(port, '/v1/messages', chatUser);
      expect(fake.requests.map(accountOf)).toEqual(['alpha', 'beta']);
      for (const reply of [held, exhausted]) {
        expect(reply.status).toBe(429);
        expect(reply.text).toContain('[REDACTED]');
        for (const key of Object.values(POOL_KEYS)) expect(reply.text).not.toContain(key);
      }
      for (const key of Object.values(POOL_KEYS)) expect(stateText(c)).not.toContain(key);
    } finally {
      await c.stop();
    }
  }, 20000);

  it('without a pool, a final 503 answer reaches the client in the Anthropic envelope, with its retry-after', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 503, { error: { message: 'overloaded' } }, { 'retry-after': '1' }));
    const c = newCase('final-503');
    const port = await startProxy(c, fake.url, 1);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(503);
      expect(fake.requests).toHaveLength(2);
      expect(reply.json().type).toBe('error');
      expect(reply.json().error.message).toBe('overloaded');
      expect(reply.headers['retry-after']).toBe('1');
    } finally {
      await c.stop();
    }
  }, 30000);

  it('without a pool, a final 429 answer reaches the client in the Anthropic envelope, with its retry-after', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 429, { error: { message: 'slow down' } }, { 'retry-after': '1' }));
    const c = newCase('final-429');
    const port = await startProxy(c, fake.url, 1);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(429);
      expect(fake.requests).toHaveLength(2);
      expect(reply.json().type).toBe('error');
      expect(reply.json().error.message).toBe('slow down');
      expect(reply.headers['retry-after']).toBe('1');
    } finally {
      await c.stop();
    }
  }, 30000);

  it('count_tokens is 404 when the fallback profile of a pool is translated, though the profile itself is not', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, {}));
    const c = newCase('count-fallback', { pool: true, models: PLAIN, fallback: { baseUrl: fake.url, models: CHAT_BACKUP } });
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages/count_tokens', chatUser);
      expect(reply.status).toBe(404);
      expect(fake.requests.length).toBe(0);
    } finally {
      await c.stop();
    }
  });

  it('a start that changes only the translation of the fallback profile replaces the running server', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const c = newCase('fallback-translation', { pool: true, models: PLAIN, fallback: { baseUrl: fake.url, models: CHAT_BACKUP } });
    const args = ['start', '--profile', 'acme', '--upstream', fake.url, '--state-dir', c.stateDir, '--port', '0',
      '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20'];
    const pid = () => readFileSync(join(c.stateDir, 'proxy.pid'), 'utf8').trim();
    try {
      const first = await run(args, c.env);
      expect(first.code, first.err).toBe(0);
      const translatedPid = pid();
      const doc = JSON.parse(readFileSync(c.file, 'utf8'));
      doc.profiles.backup.models = PLAIN;
      writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
      const plainBackup = await run(args, c.env);
      expect(plainBackup.code, plainBackup.err).toBe(0);
      expect(plainBackup.out).not.toContain('already running');
      expect(pid()).not.toBe(translatedPid);
    } finally {
      await run(['stop', '--state-dir', c.stateDir], c.env);
    }
  }, 60000);

  // The content blocks of an Anthropic event list: per index the start block, the joined input_json fragments and the
  // positions of its start and stop events in the list.
  function blocksOf(events) {
    const blocks = new Map();
    events.forEach((e, at) => {
      const d = e.data;
      if (e.event === 'content_block_start') blocks.set(d.index, { block: d.content_block, args: '', start: at, stop: -1 });
      if (e.event === 'content_block_delta' && d.delta.type === 'input_json_delta') blocks.get(d.index).args += d.delta.partial_json;
      if (e.event === 'content_block_stop') blocks.get(d.index).stop = at;
    });
    return blocks;
  }

  it('two tool calls in one JSON answer keep their own names, arguments and ids', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, {
      id: 'c2',
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'read_a', arguments: '{"p":1}' } },
        { id: 'call_b', type: 'function', function: { name: 'read_b', arguments: '{"q":2}' } },
      ] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 2, completion_tokens: 1 },
    }));
    const c = newCase('parallel-json');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(200);
      const [a, b] = reply.json().content;
      expect(a).toMatchObject({ type: 'tool_use', name: 'read_a', input: { p: 1 } });
      expect(b).toMatchObject({ type: 'tool_use', name: 'read_b', input: { q: 2 } });
      expect(a.id).not.toBe(b.id);
    } finally {
      await c.stop();
    }
  });

  it('two tool calls in one chat stream with interleaved fragments: each block keeps its arguments and id, and the second starts after the first stops', async () => {
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      chunk(res, { id: 'c3', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read_a', arguments: '{"p":' } }] }, finish_reason: null }] });
      chunk(res, { id: 'c3', choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'read_b', arguments: '{"q":' } }] }, finish_reason: null }] });
      chunk(res, { id: 'c3', choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, finish_reason: null }] });
      chunk(res, { id: 'c3', choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '2}' } }] }, finish_reason: null }] });
      chunk(res, { id: 'c3', choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      res.end('data: [DONE]\n\n');
    });
    const c = newCase('parallel-chat-stream');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...chatUser, stream: true });
      const events = sseEvents(reply.text);
      const blocks = blocksOf(events);
      const a = blocks.get(0);
      const b = blocks.get(1);
      expect(a.block).toMatchObject({ type: 'tool_use', name: 'read_a' });
      expect(b.block).toMatchObject({ type: 'tool_use', name: 'read_b' });
      expect(a.block.id).not.toBe(b.block.id);
      expect(JSON.parse(a.args)).toEqual({ p: 1 });
      expect(JSON.parse(b.args)).toEqual({ q: 2 });
      expect(b.start).toBeGreaterThan(a.stop);
      expect(events.at(-1).event).toBe('message_stop');
    } finally {
      await c.stop();
    }
  });

  it('two function calls in one responses stream with interleaved fragments: each block keeps its arguments and id, and the second starts after the first stops', async () => {
    const fake = await fakeProvider((rec, res) => {
      sseHead(res);
      chunk(res, { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_a', name: 'read_a' } });
      chunk(res, { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'call_b', name: 'read_b' } });
      chunk(res, { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"p":' });
      chunk(res, { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"q":' });
      chunk(res, { type: 'response.function_call_arguments.delta', output_index: 0, delta: '1}' });
      chunk(res, { type: 'response.function_call_arguments.delta', output_index: 1, delta: '2}' });
      chunk(res, { type: 'response.completed', response: { id: 'resp_p', status: 'completed', output: [], usage: { input_tokens: 2, output_tokens: 1 } } });
      res.end();
    });
    const c = newCase('parallel-responses-stream');
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...respUser, stream: true });
      const events = sseEvents(reply.text);
      const blocks = blocksOf(events);
      const a = blocks.get(0);
      const b = blocks.get(1);
      expect(a.block).toMatchObject({ type: 'tool_use', name: 'read_a' });
      expect(b.block).toMatchObject({ type: 'tool_use', name: 'read_b' });
      expect(a.block.id).not.toBe(b.block.id);
      expect(JSON.parse(a.args)).toEqual({ p: 1 });
      expect(JSON.parse(b.args)).toEqual({ q: 2 });
      expect(b.start).toBeGreaterThan(a.stop);
      expect(events.at(-1).event).toBe('message_stop');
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

  // Both accounts of the pool answer a quota 429 with a long reset, so the pool is exhausted and the request goes to "backup".
  const QUOTA = (res) => json(res, 429, { error: { message: 'quota used up' } }, { 'retry-after': '251000' });
  const ANTHROPIC_BACKUP = { opus: { id: 'anth-model' }, sonnet: { id: 'anth-model' }, haiku: { id: 'anth-small' } };
  const CHAT_BACKUP = {
    opus: { id: 'backup-chat', wireApi: 'chat-completions' },
    sonnet: { id: 'backup-chat', wireApi: 'chat-completions' },
    haiku: { id: 'backup-chat', wireApi: 'chat-completions' },
  };
  const anthropicAnswer = {
    id: 'msg_b', type: 'message', role: 'assistant', model: 'anth-model', content: [{ type: 'text', text: 'from backup' }],
    stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
  };

  it('fallback: a translated request that falls back to an Anthropic profile is sent as the client body with only the model changed', async () => {
    const fake = await fakeProvider((rec, res) => QUOTA(res));
    const backup = await fakeProvider((rec, res) => json(res, 200, anthropicAnswer));
    const c = newCase('fallback-anthropic', { pool: true, fallback: { baseUrl: backup.url, models: ANTHROPIC_BACKUP } });
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', chatUser);
      expect(reply.status).toBe(200);
      expect(reply.json().content).toEqual([{ type: 'text', text: 'from backup' }]);
      expect(fake.requests).toHaveLength(2);
      expect(backup.requests).toHaveLength(1);
      expect(backup.requests[0].url).toBe('/v1/messages');
      expect(backup.requests[0].body).toBe(JSON.stringify(chatUser).replace('"chat-model"', '"anth-model"'));
    } finally {
      await c.stop();
    }
  });

  it('fallback: a translated request that falls back to a translated profile is translated once; the system prompt stays a system message', async () => {
    const fake = await fakeProvider((rec, res) => QUOTA(res));
    const backup = await fakeProvider((rec, res) => json(res, 200, chatOk('from backup')));
    const c = newCase('fallback-chat', { pool: true, fallback: { baseUrl: backup.url, models: CHAT_BACKUP } });
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...chatUser, system: 'be brief' });
      expect(reply.status).toBe(200);
      expect(reply.json().content).toEqual([{ type: 'text', text: 'from backup' }]);
      expect(backup.requests).toHaveLength(1);
      expect(backup.requests[0].url).toBe('/chat/completions');
      expect(JSON.parse(backup.requests[0].body)).toEqual({
        model: 'backup-chat', stream: false, max_tokens: 50,
        messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }],
      });
    } finally {
      await c.stop();
    }
  });

  it('fallback: a translated stream of the fallback profile reaches the client as Anthropic events', async () => {
    const fake = await fakeProvider((rec, res) => QUOTA(res));
    const backup = await fakeProvider((rec, res) => {
      sseHead(res);
      chunk(res, { id: 'c3', choices: [{ delta: { content: 'from backup' }, finish_reason: null }] });
      chunk(res, { id: 'c3', choices: [{ delta: {}, finish_reason: 'stop' }] });
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const c = newCase('fallback-stream', { pool: true, fallback: { baseUrl: backup.url, models: CHAT_BACKUP } });
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...chatUser, stream: true });
      expect(reply.status).toBe(200);
      const events = sseEvents(reply.text).filter((e) => e.event !== 'ping');
      expect(events.filter((e) => e.event === 'content_block_delta').map((e) => e.data.delta.text).join('')).toBe('from backup');
      expect(events.at(-1).event).toBe('message_stop');
      expect(backup.requests[0].url).toBe('/chat/completions');
      expect(JSON.parse(backup.requests[0].body).stream).toBe(true);
    } finally {
      await c.stop();
    }
  });

  it('fallback: an Anthropic profile whose pool is exhausted falls back to a translated profile, which translates the request', async () => {
    const fake = await fakeProvider((rec, res) => QUOTA(res));
    const backup = await fakeProvider((rec, res) => json(res, 200, chatOk('from backup')));
    const c = newCase('fallback-reverse', { pool: true, models: PLAIN, fallback: { baseUrl: backup.url, models: CHAT_BACKUP } });
    const port = await startProxy(c, fake.url);
    try {
      const reply = await post(port, '/v1/messages', { ...chatUser, model: 'plain-model' });
      expect(reply.status).toBe(200);
      expect(reply.json().content).toEqual([{ type: 'text', text: 'from backup' }]);
      expect(backup.requests[0].url).toBe('/chat/completions');
      expect(JSON.parse(backup.requests[0].body)).toEqual({ model: 'backup-chat', stream: false, max_tokens: 50, messages: [{ role: 'user', content: 'hi' }] });
    } finally {
      await c.stop();
    }
  });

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
      const same = await run(args, { ...c.env, OMC_PROVIDER_TOOL_SHIM: '1' });
      expect(same.out).toContain('already running');
      expect(pid()).toBe(onPid);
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
      { answer: `\`\`\`\n    \`\`\`\n${SHIM_CALL}\n    \`\`\`\n\`\`\``, content: text(`\`\`\`\n    \`\`\`\n${SHIM_CALL}\n    \`\`\`\n\`\`\``), stop: 'end_turn' },
      { answer: `Type:\n\n    \`\`\`\n\nExample:\n\`\`\`\n${SHIM_CALL}\n\`\`\``, content: text(`Type:\n\n    \`\`\`\n\nExample:\n\`\`\`\n${SHIM_CALL}\n\`\`\``), stop: 'end_turn' },
      { answer: `Type:\n\n    \`\`\`\n\nReading now.\n${SHIM_CALL}`, content: [...text('Type:\n\n    ```\n\nReading now.'), readUse], stop: 'tool_use' },
      { answer: `- \`\`\`\n  code\n\nExample:\n\`\`\`\n${SHIM_CALL}\n\`\`\``, content: text(`- \`\`\`\n  code\n\nExample:\n\`\`\`\n${SHIM_CALL}\n\`\`\``), stop: 'end_turn' },
      { answer: `- a\n  - b\n    - \`\`\`\n      ls\n      \`\`\`\n\n${SHIM_CALL}`, content: [...text('- a\n  - b\n    - ```\n      ls\n      ```'), readUse], stop: 'tool_use' },
      { answer: `- a\n  - b\n    - \`\`\`\n      ls\n      \`\`\`\n\n\`\`\`\n${SHIM_CALL}\n\`\`\``, content: text(`- a\n  - b\n    - \`\`\`\n      ls\n      \`\`\`\n\n\`\`\`\n${SHIM_CALL}\n\`\`\``), stop: 'end_turn' },
      { answer: `- Example:\n\n\t~~~\n\t${SHIM_CALL}\n\t~~~`, content: text(`- Example:\n\n\t~~~\n\t${SHIM_CALL}\n\t~~~`), stop: 'end_turn' },
      { answer: `- Example:\n\n\t\`\`\`\n\n\t${SHIM_CALL}\n\t\`\`\``, content: text(`- Example:\n\n\t\`\`\`\n\n\t${SHIM_CALL}\n\t\`\`\``), stop: 'end_turn' },
      { answer: `1.\tExample:\n\n\t~~~\n\t${SHIM_CALL}\n\t~~~`, content: text(`1.\tExample:\n\n\t~~~\n\t${SHIM_CALL}\n\t~~~`), stop: 'end_turn' },
      { answer: `-\t~~~\n\t${SHIM_CALL}\n\t~~~`, content: text(`-\t~~~\n\t${SHIM_CALL}\n\t~~~`), stop: 'end_turn' },
      { answer: `>\t~~~\n>\t${SHIM_CALL}\n>\t~~~`, content: text(`>\t~~~\n>\t${SHIM_CALL}\n>\t~~~`), stop: 'end_turn' },
      { answer: `- a\n\n  ~~~\n  x\n\t~~~\n\n  ${SHIM_CALL}`, content: [...text('- a\n\n  ~~~\n  x\n\t~~~'), readUse], stop: 'tool_use' },
      { answer: `1. Example:\n   \`\`\`\n${SHIM_CALL}\n   \`\`\``, content: text(`1. Example:\n   \`\`\`\n${SHIM_CALL}\n   \`\`\``), stop: 'end_turn' },
      { answer: `- Format:\n  ~~~\n${SHIM_CALL}\n  ~~~`, content: text(`- Format:\n  ~~~\n${SHIM_CALL}\n  ~~~`), stop: 'end_turn' },
      { answer: `- a\n## Format\n  ~~~\n${SHIM_CALL}\n  ~~~`, content: text(`- a\n## Format\n  ~~~\n${SHIM_CALL}\n  ~~~`), stop: 'end_turn' },
      { answer: `- a\n---\n  ~~~\n${SHIM_CALL}\n  ~~~`, content: text(`- a\n---\n  ~~~\n${SHIM_CALL}\n  ~~~`), stop: 'end_turn' },
      { answer: `- a\n  \`\`\`\n\n${SHIM_CALL}`, content: text(`- a\n  \`\`\`\n\n${SHIM_CALL}`), stop: 'end_turn' },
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

  it('tool shim: 50 000 code spans in one paragraph are paired in one pass, and the call after them is read in time', async () => {
    const readUse = expect.objectContaining({ type: 'tool_use', name: 'Read', input: { file_path: '/a' } });
    const prose = '`a` '.repeat(50000).trim();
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

  it('tool shim: containers nested deeper than 32 are text, so 5000 list markers and 20 000 blank lines are read in time', async () => {
    const markers = '- '.repeat(5000).trim();
    const fake = await fakeProvider((rec, res) => json(res, 200, {
      id: 'chatcmpl-depth',
      choices: [{ message: { role: 'assistant', content: `${markers}${'\n'.repeat(20000)}${SHIM_CALL}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
    const c = newCase('shim-depth', { models: SHIM_MODELS });
    c.env.OMC_PROVIDER_TOOL_SHIM = '1';
    const port = await startProxy(c, fake.url);
    try {
      const started = Date.now();
      const reply = await post(port, '/v1/messages', shimUser);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(reply.json().content).toEqual([{ type: 'text', text: markers }, expect.objectContaining({ type: 'tool_use', name: 'Read', input: { file_path: '/a' } })]);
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

  it('tool shim: a provider error answer without a stream keeps its message, and an overflow keeps its capability token', async () => {
    let answer = { error: { message: 'boom' } };
    const fake = await fakeProvider((rec, res) => json(res, 200, { id: 'c-e', ...answer }));
    const c = newCase('shim-error', { models: SHIM_MODELS });
    c.env.OMC_PROVIDER_TOOL_SHIM = '1';
    const port = await startProxy(c, fake.url);
    try {
      const failed = await post(port, '/v1/messages', shimUser);
      expect(failed.status).toBe(502);
      expect(failed.json()).toEqual({ type: 'error', error: { type: 'api_error', message: 'boom' } });
      answer = { error: { code: 'context_length_exceeded', message: 'too long' } };
      const overflow = await post(port, '/v1/messages', shimUser);
      expect(overflow.status).toBe(400);
      expect(overflow.json()).toEqual({ type: 'error', error: { type: 'invalid_request_error', message: 'capability_rejected: prompt_too_long. too long' } });
    } finally {
      await c.stop();
    }
  });

  it('tool shim: a server tool such as web_search is refused with 400 in shim mode too, and no provider request is made', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const c = newCase('shim-server-tool', { models: SHIM_MODELS });
    c.env.OMC_PROVIDER_TOOL_SHIM = '1';
    const port = await startProxy(c, fake.url);
    try {
      const tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }];
      const reply = await post(port, '/v1/messages', { ...shimUser, tools });
      expect(reply.status).toBe(400);
      expect(reply.text).toContain('web_search');
      expect(fake.requests).toHaveLength(0);
    } finally {
      await c.stop();
    }
  });

  it('tool shim switch in the fallback profile: a running server is replaced when the switch changes, both ways', async () => {
    const fake = await fakeProvider((rec, res) => json(res, 200, chatOk('ok')));
    const fallbackModels = {
      opus: { id: 'backup-chat', wireApi: 'chat-completions', toolShim: true },
      sonnet: { id: 'backup-chat', wireApi: 'chat-completions' },
      haiku: { id: 'backup-chat', wireApi: 'chat-completions' },
    };
    const c = newCase('shim-switch-fallback', { pool: true, fallback: { baseUrl: fake.url, models: fallbackModels } });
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
      expect(on.err).not.toContain('it is kept');
      expect(pid()).not.toBe(offPid);
      const onPid = pid();
      const same = await run(args, { ...c.env, OMC_PROVIDER_TOOL_SHIM: '1' });
      expect(same.out).toContain('already running');
      expect(pid()).toBe(onPid);
      const back = await run(args, c.env);
      expect(back.code, back.err).toBe(0);
      expect(back.out).not.toContain('already running');
      expect(back.err).not.toContain('it is kept');
      expect(pid()).not.toBe(onPid);
    } finally {
      await run(['stop', '--state-dir', c.stateDir], c.env);
    }
  }, 60000);

  it('tool shim on a model whose wireApi is anthropic is refused with the name of the field', async () => {
    const c = newCase('shim-anthropic', { models: { ...PLAIN, haiku: { id: 'plain-model', toolShim: true } } });
    const result = await run(['start', '--profile', 'acme', '--upstream', 'http://127.0.0.1:9', '--state-dir', c.stateDir, '--port', '0'], c.env);
    expect(result.code).toBe(2);
    expect(result.err).toContain('models.haiku.toolShim');
  });
});

// Unit checks of the translation functions, without the proxy: model ids, refused blocks and tools, the stream translator.
const wire = createRequire(import.meta.url)('../../../scripts/provider/lib/wire.cjs');

describe('wire translation units', () => {
  const RESP = { model: 'resp-model', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] };
  const eventsOf = (text) => text.split('\n\n').filter(Boolean).map((block) => ({
    event: block.split('\n')[0].slice(7),
    data: JSON.parse(block.split('\n')[1].slice(6)),
  }));

  it('the one-million marker is ignored when the model is matched and never reaches the provider', () => {
    const models = {
      opus: { id: 'chat-model[1m]', wireApi: 'chat-completions' }, sonnet: { id: 'resp-model', wireApi: 'responses' }, haiku: { id: 'plain-model', wireApi: 'chat-completions' },
    };
    expect(wire.wireApiFor(models, 'chat-model')).toBe('chat-completions');
    expect(wire.wireApiFor(models, 'chat-model[1m]')).toBe('chat-completions');
    expect(wire.prepareRequest('chat-completions', { ...RESP, model: 'chat-model[1m]' }, new wire.ToolIds()).body.model).toBe('chat-model');
  });

  it('a model that no tier names takes the sonnet format in a translated profile, and anthropic in a plain one', () => {
    const translated = { opus: { id: 'a', wireApi: 'chat-completions' }, sonnet: { id: 'b', wireApi: 'responses' }, haiku: { id: 'c', wireApi: 'chat-completions' } };
    expect(wire.wireApiFor(translated, 'other-model')).toBe('responses');
    const plain = { opus: { id: 'a' }, sonnet: { id: 'b' }, haiku: { id: 'c' } };
    expect(wire.wireApiFor(plain, 'other-model')).toBe('anthropic');
  });

  it('the output limit goes out as max_completion_tokens for reasoning models only', () => {
    expect(wire.prepareRequest('chat-completions', { ...RESP, model: 'o3' }, new wire.ToolIds()).body.max_completion_tokens).toBe(5);
    expect(wire.prepareRequest('chat-completions', { ...RESP, model: 'chat-model' }, new wire.ToolIds()).body.max_tokens).toBe(5);
  });

  it('a server tool is dropped beside function tools, and refused when it is the only or the forced tool', () => {
    const server = { type: 'web_search_20250305', name: 'web_search' };
    const out = wire.prepareRequest('chat-completions', { ...RESP, tools: [server, { name: 'Read', input_schema: { type: 'object' } }] }, new wire.ToolIds());
    expect(out.body.tools.map((t) => t.function.name)).toEqual(['Read']);
    expect(() => wire.prepareRequest('chat-completions', { ...RESP, tools: [server] }, new wire.ToolIds())).toThrow(/server tools/);
    expect(() => wire.prepareRequest('responses', { ...RESP, tools: [server], tool_choice: { type: 'tool', name: 'web_search' } }, new wire.ToolIds())).toThrow(/server tools/);
  });

  it('a document block in history becomes a text block that names it and says its content was not sent, the session goes on', () => {
    const doc = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AAAA' } };
    const chat = wire.prepareRequest('chat-completions', { ...RESP, messages: [{ role: 'user', content: [{ type: 'text', text: 'read' }, doc] }] }, new wire.ToolIds());
    expect(JSON.stringify(chat.body.messages)).toContain('content block of type document was not passed on because the model cannot read it');
    expect(JSON.stringify(chat.body.messages)).toContain('document');
    expect(JSON.stringify(chat.body.messages)).not.toContain('AAAA');
    expect(JSON.stringify(chat.body.messages)).toContain('read');
    const responses = wire.prepareRequest('responses', { ...RESP, messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: [doc] }] }] }, new wire.ToolIds());
    expect(JSON.stringify(responses.body.input)).toContain('content block of type document was not passed on because the model cannot read it');
    expect(JSON.stringify(responses.body.input)).not.toContain('AAAA');
  });

  it('a fragment without an index that repeats the id of an indexed call goes to that call, not to a new block', () => {
    const translator = wire.createStreamTranslator('chat-completions', { model: 'm', ids: new wire.ToolIds() });
    let text = translator.start();
    text += translator.push(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_0', function: { name: 'Read', arguments: '{"a":' } }] } }] })}\n\n`);
    text += translator.push(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: 'call_0', function: { arguments: '1}' } }] } }] })}\n\n`);
    text += translator.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
    text += translator.push('data: [DONE]\n\n');
    const events = eventsOf(text);
    const starts = events.filter((e) => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use');
    expect(starts).toHaveLength(1);
    const input = events.filter((e) => e.event === 'content_block_delta' && e.data.index === starts[0].data.index).map((e) => e.data.delta.partial_json).join('');
    expect(JSON.parse(input)).toEqual({ a: 1 });
  });

  it('two calls with one provider id and two indexes are two blocks, each with its own arguments', () => {
    const translator = wire.createStreamTranslator('chat-completions', { model: 'm', ids: new wire.ToolIds() });
    let text = translator.start();
    text += translator.push(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [
      { index: 0, id: 'call_0', function: { name: 'Read', arguments: '{"a":1}' } },
      { index: 1, id: 'call_0', function: { name: 'Grep', arguments: '{"b":2}' } },
    ] } }] })}\n\n`);
    text += translator.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
    text += translator.push('data: [DONE]\n\n');
    const events = eventsOf(text);
    const starts = events.filter((e) => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use');
    expect(starts).toHaveLength(2);
    expect(starts[0].data.content_block.id).not.toBe(starts[1].data.content_block.id);
    const inputOf = (index) => events.filter((e) => e.event === 'content_block_delta' && e.data.index === index).map((e) => e.data.delta.partial_json).join('');
    expect(JSON.parse(inputOf(starts[0].data.index))).toEqual({ a: 1 });
    expect(JSON.parse(inputOf(starts[1].data.index))).toEqual({ b: 2 });
  });

  it('a chat stream that named its stop reason is complete at end() even without [DONE]', () => {
    const translator = wire.createStreamTranslator('chat-completions', { model: 'm', ids: new wire.ToolIds() });
    let text = translator.start();
    text += translator.push(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })}\n\n`);
    text += translator.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    expect(translator.stopKnown).toBe(true);
    expect(translator.finished).toBe(false);
    text += translator.end('');
    expect(translator.finished).toBe(true);
    expect(eventsOf(text).some((e) => e.event === 'message_stop')).toBe(true);
  });

  it('the same provider call id in two answers gets two client ids, and each maps back to the provider id', () => {
    const ids = new wire.ToolIds();
    const answer = () => ({ choices: [{ message: { tool_calls: [{ id: 'call_0', function: { name: 'Read', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
    const a = wire.toAnthropicResponse('chat-completions', answer(), 'm', ids);
    const b = wire.toAnthropicResponse('chat-completions', answer(), 'm', ids);
    expect(a.content[0].id).not.toBe(b.content[0].id);
    expect(ids.toProvider(b.content[0].id)).toBe('call_0');
  });

  it('parallel tool calls without index get one block each, and each keeps its own arguments', () => {
    const translator = wire.createStreamTranslator('chat-completions', { model: 'm', ids: new wire.ToolIds() });
    let text = translator.start();
    text += translator.push(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [
      { id: 'call_a', function: { name: 'Read', arguments: '{"file_path":"/a"}' } },
      { id: 'call_b', function: { name: 'Read', arguments: '{"file_path":"/b"}' } },
    ] } }] })}\n\n`);
    text += translator.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
    text += translator.push('data: [DONE]\n\n');
    const events = eventsOf(text);
    const starts = events.filter((e) => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use');
    expect(starts).toHaveLength(2);
    expect(starts[0].data.content_block.id).not.toBe(starts[1].data.content_block.id);
    const inputOf = (index) => events.filter((e) => e.event === 'content_block_delta' && e.data.index === index).map((e) => e.data.delta.partial_json).join('');
    expect(JSON.parse(inputOf(starts[0].data.index))).toEqual({ file_path: '/a' });
    expect(JSON.parse(inputOf(starts[1].data.index))).toEqual({ file_path: '/b' });
  });

  it('a stream line that is JSON but not an object ends the answer with an error', () => {
    const translator = wire.createStreamTranslator('chat-completions', { model: 'm', ids: new wire.ToolIds() });
    const events = eventsOf(translator.push('data: null\n\n'));
    expect(events[0].event).toBe('error');
    expect(translator.finished).toBe(true);
  });

  it('a context overflow in the stream is an invalid_request_error with the token, and a secret in its text is masked', () => {
    const secret = 'FAKE-KEY-' + 'WIRE-STREAM-0987654321';
    const translator = wire.createStreamTranslator('responses', { model: 'm', ids: new wire.ToolIds(), redact: (text) => text.split(secret).join('[REDACTED]') });
    const text = translator.push(`data: ${JSON.stringify({ type: 'response.failed', response: { error: { code: 'context_length_exceeded', message: `too long for ${secret}` } } })}\n\n`);
    const error = eventsOf(text).find((e) => e.event === 'error');
    expect(error.data.error.type).toBe('invalid_request_error');
    expect(error.data.error.message).toContain('capability_rejected: prompt_too_long');
    expect(error.data.error.message).toContain('[REDACTED]');
    expect(text).not.toContain(secret);
  });

  it('a secret that sits past the 2000th character of an error body is masked, not cut before the mask runs', () => {
    const secret = 'FAKE-KEY-' + 'WIRE-BODY-5566778899';
    const body = `${'x'.repeat(1980)}${secret}`;
    const failure = wire.classifyUpstreamError(401, body, (text) => text.split(secret).join('[REDACTED]'));
    expect(failure.error.message).not.toContain('FAKE-KEY-');
    expect(failure.error.message.endsWith('[REDACTED]')).toBe(true);
  });

  it('an unterminated stream line over the limit throws in the parser, which the translator turns into an error', () => {
    expect(() => new wire.SseParser(16).push('x'.repeat(32))).toThrow(/too large/);
  });
});
