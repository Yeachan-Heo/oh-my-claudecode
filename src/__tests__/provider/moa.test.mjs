/* global process, Buffer, URL, AbortController, setTimeout, clearTimeout */
// Acceptance tests of the mixture-of-agents presets in the local provider proxy. Each case
// starts a real detached server against a fake provider on 127.0.0.1 and talks to it over HTTP.
// The fake provider records every request; reference models, the aggregator and the model list
// are answered by the fake, so no test needs a live endpoint or an account.
import { describe, expect, it, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { makeTmp, fakeKeyFile, waitProcessGone, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const { loadProfile } = require('../../../scripts/provider/lib/profile.cjs');
const { describePresets, normalizeMoa, referenceBody, boundReferenceCall, AdviceCache, adviceKeyOf } = require('../../../scripts/provider/lib/moa.cjs');

const SCRIPT = fileURLToPath(new URL('../../../scripts/provider/provider-proxy.mjs', import.meta.url));
const CLIENT_CREDENTIAL = 'client-placeholder-credential';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function waitFor(check, ms = 5000, step = 50) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) return value;
    await sleep(step);
  }
}

// Server processes (command line carries `_serve`) whose command line mentions the directory.
function serverProcesses(dir) {
  const found = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmdline = readFileSync(`/proc/${name}/cmdline`, 'utf8');
      if (cmdline.includes('_serve') && cmdline.includes('provider-proxy') && cmdline.includes(dir)) found.push(Number(name));
    } catch { /* process gone */ }
  }
  return found;
}

// SIGKILL is delivered asynchronously: the process can still be listed for a moment after kill() returns. The
// wait is bounded. Only the wait in afterAll is checked: a server that outlives it is still listed there, so the
// check in afterAll fails on it. The wait in afterEach is not checked.
const KILL_WAIT_MS = 5000;

async function killServers(dir) {
  const found = serverProcesses(dir);
  for (const pid of found) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, 'SIGKILL');
      } catch { /* gone */ }
    }
  }
  await Promise.all(found.map((pid) => waitProcessGone(pid, KILL_WAIT_MS)));
}

const PRESETS = {
  duo: {
    reference_models: [{ model: 'ref-a' }, { model: 'ref-b' }],
    aggregator: { model: 'agg' },
    reference_temperature: 0.3,
    aggregator_temperature: 0.7,
  },
  trio: {
    reference_models: [{ model: 'ref-a' }, { model: 'ref-b' }],
    aggregator: { model: 'agg' },
    fanout: 'every_n:3',
  },
  quiet: { reference_models: [{ model: 'ref-a' }], aggregator: { model: 'agg' }, enabled: false },
};

const message = (model) => ({
  id: 'msg_test',
  type: 'message',
  role: 'assistant',
  model,
  content: [{ type: 'text', text: `answer from ${model}` }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
});

const user = (text) => ({ role: 'user', content: text });
const toolUse = (id) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: 'a.txt' } }] });
const toolResult = (id) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'file body' }] });
const moaBody = (model, messages) => ({ model, max_tokens: 256, system: 'S', tools: [{ name: 'Read' }], messages, stream: false });

// The session of the requests of one conversation: the advice of its turns is shared by these requests only.
const SESSION = { 'x-claude-code-session-id': 'session-1' };

const isRef = (r) => ['ref-a', 'ref-b'].includes(r.json.model);
const isAgg = (r) => r.json.model === 'agg';

describe.skipIf(process.platform === 'win32')('provider proxy: mixture-of-agents presets', () => {
  let tmp;
  let counter = 0;
  const fakes = [];

  beforeAll(() => {
    tmp = makeTmp('provider-moa-');
  });
  afterEach(async () => {
    await killServers(tmp.dir);
    while (fakes.length) await fakes.pop().close();
  });
  afterAll(async () => {
    await killServers(tmp.dir);
    expect(serverProcesses(tmp.dir)).toEqual([]);
    tmp.cleanup();
  });

  // Control command, asynchronous so the fake provider in this process keeps answering.
  function run(args, { env = {}, timeoutMs = 40000 } = {}) {
    return new Promise((done) => {
      const child = spawn(process.execPath, [SCRIPT, ...args], {
        env: { PATH: process.env.PATH, HOME: tmp.home, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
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

  // Fake provider: records every request. Chat requests whose model is in `failing` answer 500;
  // `list` is the model list answered to GET (or 'fail' for a 500). `override(req, json)` may answer a chat request
  // with { status, body, headers } instead.
  function makeFake() {
    const requests = [];
    const fake = { requests, failing: new Set(), list: [{ id: 'claude-x' }], listFields: {}, listGzip: false, listConditional: false, url: '', close: null, override: null, delayMs: null };
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const json = text ? JSON.parse(text) : null;
        requests.push({ method: req.method, url: req.url, headers: req.headers, body: text, json });
        const reply = (status, value, headers = {}) => {
          res.writeHead(status, { 'content-type': 'application/json', ...headers });
          res.end(Buffer.isBuffer(value) ? value : JSON.stringify(value));
        };
        if (req.method === 'GET') {
          if (fake.list === 'fail') return reply(500, { type: 'error' });
          if (fake.listConditional && (req.headers['if-none-match'] || req.headers['if-modified-since'])) {
            res.writeHead(304, { etag: '"v1"' });
            res.end();
            return;
          }
          const listed = { data: fake.list, ...fake.listFields };
          if (fake.listGzip) {
            res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
            res.end(gzipSync(Buffer.from(JSON.stringify(listed))));
            return;
          }
          return reply(200, listed);
        }
        const finish = () => {
          const override = fake.override ? fake.override(req, json) : null;
          if (override) return reply(override.status, override.body, override.headers);
          if (fake.failing.has(json.model)) return reply(500, { type: 'error', error: { type: 'overloaded_error' } });
          return reply(200, message(json.model));
        };
        const delay = fake.delayMs ? fake.delayMs(json) : 0;
        if (delay > 0) return setTimeout(finish, delay);
        return finish();
      });
    });
    return new Promise((done) => {
      server.listen(0, '127.0.0.1', () => {
        fake.url = `http://127.0.0.1:${server.address().port}`;
        fake.close = () => new Promise((closed) => { server.closeAllConnections(); server.close(() => closed()); });
        fakes.push(fake);
        done(fake);
      });
    });
  }

  // A proxy started with --profile acme. `moaSwitch` puts OMC_MOA=1 into the server environment.
  async function startMoa(name, { moa = { presets: PRESETS }, moaSwitch = true } = {}) {
    counter++;
    const dir = join(tmp.dir, `${name}-${counter}`);
    const fake = await makeFake();
    const { env } = writeProfile(dir, { baseUrl: fake.url, proxy: { clientToken: 'none' }, moa });
    const serverEnv = moaSwitch ? { ...env, OMC_MOA: '1' } : env;
    const started = await run(['start', '--profile', 'acme', '--port', '0', '--idle-timeout', '120'], { env: serverEnv });
    expect(started.code, started.err).toBe(0);
    return { dir, fake, env: serverEnv, stateDir: join(dir, 'state', 'proxy') };
  }

  const proxyPort = (c) => Number(readFileSync(join(c.stateDir, 'proxy.port'), 'utf8'));
  const counters = (c) => JSON.parse(readFileSync(join(c.stateDir, 'counters.json'), 'utf8'));

  function request(c, { method = 'POST', path = '/v1/messages', body, headers = {} } = {}) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((done, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: proxyPort(c),
        method,
        path,
        headers: {
          authorization: `Bearer ${CLIENT_CREDENTIAL}`,
          'content-type': 'application/json',
          ...headers,
          ...(payload === undefined ? {} : { 'content-length': Buffer.byteLength(payload) }),
        },
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { raw += d; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(raw); } catch { /* not JSON */ }
          done({ status: res.statusCode, text: raw, json });
        });
      });
      req.on('error', reject);
      req.end(payload);
    });
  }

  function startAndAbort(c, { body, headers = {} } = {}) {
    const payload = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort(c),
      method: 'POST',
      path: '/v1/messages',
      headers: {
        authorization: `Bearer ${CLIENT_CREDENTIAL}`,
        'content-type': 'application/json',
        ...headers,
        'content-length': Buffer.byteLength(payload),
      },
    }, (res) => res.resume());
    req.on('error', () => {});
    req.end(payload);
    return () => req.destroy();
  }

  // Reference answers name the conversation they were asked for, so an aggregator request shows which advice it got.
  function tagAnswers(fake, tagOf) {
    fake.override = (req, json) => {
      if (!['ref-a', 'ref-b'].includes(json.model)) return null;
      return { status: 200, body: { ...message(json.model), content: [{ type: 'text', text: `answer from ${json.model} for ${tagOf(req)}` }] } };
    };
  }

  it('(1) a preset calls the reference models without tools or system, then the aggregator gets the advice in its last user message', async () => {
    const c = await startMoa('m1');
    const res = await request(c, { body: moaBody('claude-moa-duo', [user('plan X')]) });
    expect(res.status).toBe(200);
    expect(res.json.content[0].text).toBe('answer from agg');
    const refs = c.fake.requests.filter(isRef);
    expect(refs.map((r) => r.json.model).sort()).toEqual(['ref-a', 'ref-b']);
    for (const r of refs) {
      expect(r.json.tools).toBeUndefined();
      expect(r.json.system).toBeUndefined();
      expect(r.json.stream).toBe(false);
      expect(r.json.temperature).toBe(0.3);
    }
    const agg = c.fake.requests.filter(isAgg);
    expect(agg).toHaveLength(1);
    expect(agg[0].json.tools).toEqual([{ name: 'Read' }]);
    expect(agg[0].json.system).toBe('S');
    expect(agg[0].json.temperature).toBe(0.7);
    const last = agg[0].json.messages.at(-1);
    expect(last.role).toBe('user');
    expect(last.content[0]).toEqual({ type: 'text', text: 'plan X' });
    const block = last.content.at(-1);
    expect(block.type).toBe('text');
    expect(block.text.startsWith('<moa-advice>')).toBe(true);
    expect(block.text).toContain('answer from ref-a');
    expect(block.text).toContain('answer from ref-b');
  });

  it('(2) a second request of the same turn with a tool_result gets no new reference calls and the same advice block', async () => {
    const c = await startMoa('m2');
    await request(c, { headers: SESSION, body: moaBody('claude-moa-duo', [user('plan X')]) });
    const first = c.fake.requests.filter(isAgg)[0].json.messages.at(-1).content.at(-1);
    const before = c.fake.requests.length;
    const second = [user('plan X'), toolUse('t1'), toolResult('t1')];
    const res = await request(c, { headers: SESSION, body: moaBody('claude-moa-duo', second) });
    expect(res.status).toBe(200);
    expect(c.fake.requests.length - before).toBe(1);
    const agg = c.fake.requests.filter(isAgg).at(-1).json.messages.at(-1);
    expect(agg.content.slice(0, -1)).toEqual(second[2].content);
    expect(JSON.stringify(agg.content.at(-1))).toBe(JSON.stringify(first));
  });

  it('(3) a new user message starts a new turn: its first request runs the references even where the old turn count would not', async () => {
    // trio runs the references on requests 1, 4 and 7 of a turn. Keyed by session alone, the new message would be request 3 of
    // the old turn, which runs nothing. Keyed by turn, it is request 1 of a new turn and runs them.
    const c = await startMoa('m3');
    await request(c, { headers: SESSION, body: moaBody('claude-moa-trio', [user('plan X')]) });
    await request(c, { headers: SESSION, body: moaBody('claude-moa-trio', [user('plan X'), toolUse('t1'), toolResult('t1')]) });
    const before = c.fake.requests.length;
    const messages = [user('plan X'), toolUse('t1'), toolResult('t1'), { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, user('second question')];
    const res = await request(c, { headers: SESSION, body: moaBody('claude-moa-trio', messages) });
    expect(res.status).toBe(200);
    expect(c.fake.requests.slice(before).filter(isRef)).toHaveLength(2);
    expect(c.fake.requests.length - before).toBe(3);
  });

  it('(4) every_n:3 runs the references on requests 1, 4 and 7 of a turn; reference bodies carry text blocks only', async () => {
    const c = await startMoa('m4');
    const messages = [user('plan Y')];
    const deltas = [];
    for (let k = 1; k <= 7; k++) {
      messages.push(toolUse(`t${k}`), toolResult(`t${k}`));
      const before = c.fake.requests.length;
      const res = await request(c, { headers: SESSION, body: moaBody('claude-moa-trio', messages.slice()) });
      expect(res.status).toBe(200);
      deltas.push(c.fake.requests.length - before);
    }
    expect(deltas).toEqual([3, 1, 1, 3, 1, 1, 3]);
    for (const r of c.fake.requests.filter(isRef)) {
      for (const m of r.json.messages) {
        if (typeof m.content === 'string') continue;
        expect(m.content.every((b) => b.type === 'text')).toBe(true);
      }
    }
  });

  it('(5) a failing reference is left out: the aggregator gets the other advice and moa_degraded grows by one; with every reference failing the aggregator gets no advice', async () => {
    const c = await startMoa('m5');
    c.fake.failing.add('ref-b');
    const res = await request(c, { body: moaBody('claude-moa-duo', [user('plan X')]) });
    expect(res.status).toBe(200);
    const agg = c.fake.requests.filter(isAgg)[0].json;
    const text = agg.messages.at(-1).content.at(-1).text;
    expect(text).toContain('answer from ref-a');
    expect(text).not.toContain('answer from ref-b');
    expect(await waitFor(async () => counters(c).moa_degraded === 1)).toBeTruthy();
    expect(counters(c).moa_reference_calls).toBe(2);

    c.fake.failing.add('ref-a');
    const again = await request(c, { body: moaBody('claude-moa-duo', [user('plan Z')]) });
    expect(again.status).toBe(200);
    const bare = c.fake.requests.filter(isAgg).at(-1).json;
    expect(JSON.stringify(bare)).not.toContain('<moa-advice>');
    expect(await waitFor(async () => counters(c).moa_degraded === 2)).toBeTruthy();
  });

  it('a keyless endpoint with extraHeaders and extraBody: the model list, the references and the aggregator carry them and no credential', async () => {
    counter++;
    const dir = join(tmp.dir, `keyless-${counter}`);
    const fake = await makeFake();
    const { env } = writeProfile(dir, {
      baseUrl: fake.url, apiKey: { file: undefined, none: true }, extraHeaders: { 'x-team': 'red' }, extraBody: { seed: 7 },
      proxy: { clientToken: 'none' }, moa: { presets: PRESETS },
    });
    const serverEnv = { ...env, OMC_MOA: '1' };
    const started = await run(['start', '--profile', 'acme', '--port', '0', '--idle-timeout', '120'], { env: serverEnv });
    expect(started.code, started.err).toBe(0);
    const c = { dir, fake, env: serverEnv, stateDir: join(dir, 'state', 'proxy') };

    const listed = await request(c, { method: 'GET', path: '/v1/models' });
    expect(listed.json.data.map((m) => m.id)).toEqual(['claude-x', 'claude-moa-duo', 'claude-moa-trio']);
    const res = await request(c, { body: moaBody('claude-moa-duo', [user('plan X')]) });
    expect(res.status).toBe(200);
    expect(fake.requests).toHaveLength(4);
    for (const r of fake.requests) {
      expect(r.headers.authorization).toBeUndefined();
      expect(r.headers['x-team']).toBe('red');
    }
    const posts = fake.requests.filter((entry) => entry.method === 'POST');
    for (const r of posts) expect(r.json.seed).toBe(7);
    expect(posts.filter(isAgg)[0].json.messages.at(-1).content.at(-1).text).toContain('answer from ref-a');
  });

  it('(6) GET /v1/models adds the enabled presets to the upstream list; an upstream failure leaves only the presets', async () => {
    const c = await startMoa('m6');
    const listed = await request(c, { method: 'GET', path: '/v1/models?limit=1000' });
    expect(listed.status).toBe(200);
    expect(listed.json.data).toContainEqual({ id: 'claude-x' });
    const duo = listed.json.data.find((m) => m.id === 'claude-moa-duo');
    expect(duo.display_name).toBe('MoA duo');
    expect(typeof duo.description).toBe('string');
    expect(listed.json.data.map((m) => m.id)).toEqual(['claude-x', 'claude-moa-duo', 'claude-moa-trio']);
    const upstreamQuery = c.fake.requests.filter((r) => r.method === 'GET').at(-1).url;
    expect(upstreamQuery).toBe('/v1/models?limit=1000');

    c.fake.listFields = { has_more: true, first_id: 'claude-x', last_id: 'claude-x' };
    const paged = await request(c, { method: 'GET', path: '/v1/models?limit=1000&after_id=claude-x' });
    expect(paged.status).toBe(200);
    expect(paged.json.has_more).toBe(true);
    expect(paged.json.first_id).toBe('claude-x');
    expect(paged.json.last_id).toBe('claude-x');
    expect(paged.json.data.map((m) => m.id)).toEqual(['claude-x', 'claude-moa-duo', 'claude-moa-trio']);
    c.fake.listFields = {};

    c.fake.listConditional = true;
    const conditional = await request(c, {
      method: 'GET',
      path: '/v1/models?limit=1000',
      headers: { 'if-none-match': '"v1"', 'if-modified-since': 'Wed, 21 Oct 2015 07:28:00 GMT' },
    });
    expect(conditional.status).toBe(200);
    expect(conditional.json.data.map((m) => m.id)).toEqual(['claude-x', 'claude-moa-duo', 'claude-moa-trio']);
    const conditionalUpstream = c.fake.requests.at(-1).headers;
    expect(conditionalUpstream['if-none-match']).toBeUndefined();
    expect(conditionalUpstream['if-modified-since']).toBeUndefined();
    c.fake.listConditional = false;

    c.fake.list = Array.from({ length: 1000 }, (_, i) => ({ id: `claude-model-${i}`, display_name: `Model ${i}`, description: 'd'.repeat(1200) }));
    c.fake.listGzip = true;
    const large = await request(c, { method: 'GET', path: '/v1/models?limit=1000' });
    expect(large.status).toBe(200);
    expect(large.json.data.filter((m) => m.id.startsWith('claude-model-'))).toHaveLength(1000);
    expect(large.json.data.map((m) => m.id)).toContain('claude-moa-duo');
    c.fake.list = [{ id: 'claude-x' }];
    c.fake.listGzip = false;

    c.fake.list = 'fail';
    const degraded = await request(c, { method: 'GET', path: '/v1/models?limit=1000' });
    expect(degraded.status).toBe(200);
    expect(degraded.json.data.map((m) => m.id)).toEqual(['claude-moa-duo', 'claude-moa-trio']);
  });

  it('(27) /v1/messages/count_tokens maps a preset to its aggregator model without reference calls and refuses a disabled preset', async () => {
    const c = await startMoa('m27');
    c.fake.override = (req) => (req.url.startsWith('/v1/messages/count_tokens') ? { status: 200, body: { input_tokens: 7 } } : null);
    const res = await request(c, { path: '/v1/messages/count_tokens', body: moaBody('claude-moa-duo', [user('plan X')]) });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ input_tokens: 7 });
    const posts = c.fake.requests.filter((r) => r.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('/v1/messages/count_tokens');
    expect(posts[0].json.model).toBe('agg');
    expect(posts[0].json.messages).toEqual([user('plan X')]);
    const disabled = await request(c, { path: '/v1/messages/count_tokens', body: moaBody('claude-moa-quiet', [user('plan X')]) });
    expect(disabled.status).toBe(400);
    expect(disabled.json.error.message).toContain('no enabled mixture-of-agents preset');
    expect(c.fake.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  });

  it('(28) per_iteration runs fresh reference calls on tool-result iterations and gives each iteration fresh advice', async () => {
    const moa = { presets: { ...PRESETS, iter: { reference_models: [{ model: 'ref-a' }], aggregator: { model: 'agg' }, fanout: 'per_iteration' } } };
    const c = await startMoa('m28', { moa });
    let answers = 0;
    c.fake.override = (req, json) => (json.model === 'ref-a'
      ? { status: 200, body: { ...message('ref-a'), content: [{ type: 'text', text: `ref answer ${++answers}` }] } }
      : null);
    const first = await request(c, { headers: SESSION, body: moaBody('claude-moa-iter', [user('plan X')]) });
    expect(first.status).toBe(200);
    expect(c.fake.requests.filter(isRef)).toHaveLength(1);
    const firstBlock = c.fake.requests.filter(isAgg)[0].json.messages.at(-1).content.at(-1).text;
    expect(firstBlock).toContain('ref answer 1');
    const toolTurn = [user('plan X'), toolUse('t1'), toolResult('t1')];
    const second = await request(c, { headers: SESSION, body: moaBody('claude-moa-iter', toolTurn) });
    expect(second.status).toBe(200);
    expect(c.fake.requests.filter(isRef)).toHaveLength(2);
    const secondBlock = c.fake.requests.filter(isAgg).at(-1).json.messages.at(-1).content.at(-1).text;
    expect(secondBlock).toContain('ref answer 2');
    expect(secondBlock).not.toContain('ref answer 1');
  });

  it('(29) a gzipped reference reply over 1 MiB is decoded with the proxy body limit and its advice is kept', async () => {
    const c = await startMoa('m29');
    const large = 'x'.repeat(1_100_000);
    c.fake.override = (req, json) => {
      if (json.model !== 'ref-a') return null;
      const body = gzipSync(Buffer.from(JSON.stringify({ ...message('ref-a'), content: [{ type: 'text', text: `large ${large}` }] })));
      return { status: 200, headers: { 'content-encoding': 'gzip' }, body };
    };
    const res = await request(c, { body: moaBody('claude-moa-duo', [user('plan X')]) });
    expect(res.status).toBe(200);
    const block = c.fake.requests.filter(isAgg)[0].json.messages.at(-1).content.at(-1).text;
    expect(block).toContain('large xxxx');
    expect(block.length).toBeGreaterThan(1_000_000);
    expect(counters(c).moa_degraded).toBe(0);
  });

  it('(30) AdviceCache refreshes recency on get and evicts only the least-recently-used key past capacity', () => {
    const cache = new AdviceCache(3);
    cache.set('a', { count: 1 });
    cache.set('b', { count: 2 });
    cache.set('c', { count: 3 });
    expect(cache.get('a')).toEqual({ count: 1 });
    cache.set('d', { count: 4 });
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toEqual({ count: 1 });
    expect(cache.get('c')).toEqual({ count: 3 });
    expect(cache.get('d')).toEqual({ count: 4 });
  });

  it('(31) sessionless every_n requests do not reuse advice or fanout counters', async () => {
    const c = await startMoa('m31');
    let generation = 'first';
    tagAnswers(c.fake, () => generation);
    const body = moaBody('claude-moa-trio', [user('same opening')]);

    await request(c, { body });
    const firstRefs = c.fake.requests.filter(isRef).length;
    expect(firstRefs).toBeGreaterThan(0);
    const firstAdvice = c.fake.requests.filter(isAgg).at(-1).json.messages.at(-1).content.at(-1).text;
    expect(firstAdvice).toContain('first');

    generation = 'second';
    await request(c, { body });
    expect(c.fake.requests.filter(isRef).length).toBe(firstRefs * 2);
    const secondAdvice = c.fake.requests.filter(isAgg).at(-1).json.messages.at(-1).content.at(-1).text;
    expect(secondAdvice).toContain('second');
    expect(secondAdvice).not.toContain('first');
  });

  it('(32) a session retry of the unchanged user turn reuses reference advice instead of calling references again', async () => {
    const c = await startMoa('m32');
    let aggCalls = 0;
    c.fake.override = (req, json) => {
      if (json.model === 'agg') {
        aggCalls++;
        if (aggCalls === 1) return { status: 408, body: { type: 'error', error: { type: 'timeout_error' } } };
      }
      return null;
    };
    const body = moaBody('claude-moa-duo', [user('plan retry')]);

    const first = await request(c, { headers: SESSION, body });
    expect(first.status).toBe(408);
    expect(c.fake.requests.filter(isRef)).toHaveLength(2);

    const before = c.fake.requests.length;
    const retry = await request(c, { headers: SESSION, body });
    expect(retry.status).toBe(200);
    expect(c.fake.requests.slice(before).filter(isRef)).toHaveLength(0);
    expect(c.fake.requests.slice(before).filter(isAgg)).toHaveLength(1);
    const advice = c.fake.requests.filter(isAgg).at(-1).json.messages.at(-1).content.at(-1).text;
    expect(advice).toContain('answer from ref-a');
    expect(advice).toContain('answer from ref-b');
  });

  it('(33) overlapping requests of one session turn share the in-flight reference run', async () => {
    const c = await startMoa('m33');
    c.fake.delayMs = (json) => (json.model === 'ref-a' || json.model === 'ref-b' ? 300 : 0);
    const body = moaBody('claude-moa-duo', [user('overlap plan')]);

    const first = request(c, { headers: SESSION, body });
    expect(await waitFor(() => c.fake.requests.filter(isRef).length >= 2)).toBe(true);
    const second = request(c, { headers: SESSION, body });
    const [a, b] = await Promise.all([first, second]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(c.fake.requests.filter(isRef)).toHaveLength(2);
    expect(c.fake.requests.filter(isAgg)).toHaveLength(2);
    for (const agg of c.fake.requests.filter(isAgg)) {
      expect(JSON.stringify(agg.json.messages)).toContain('<moa-advice>');
    }
  });

  it('(34) identical latest user text with different earlier context gets separate advice', async () => {
    const c = await startMoa('m34');
    let tag = 'context A';
    tagAnswers(c.fake, () => tag);
    const history = (context) => [
      user(context),
      { role: 'assistant', content: [{ type: 'text', text: 'ack' }] },
      user('continue'),
    ];

    await request(c, { headers: SESSION, body: moaBody('claude-moa-duo', history('context A')) });
    expect(c.fake.requests.filter(isRef)).toHaveLength(2);
    const firstAdvice = c.fake.requests.filter(isAgg).at(-1).json.messages.at(-1).content.at(-1).text;
    expect(firstAdvice).toContain('context A');

    tag = 'context B';
    await request(c, { headers: SESSION, body: moaBody('claude-moa-duo', history('context B')) });
    expect(c.fake.requests.filter(isRef)).toHaveLength(4);
    const secondAdvice = c.fake.requests.filter(isAgg).at(-1).json.messages.at(-1).content.at(-1).text;
    expect(secondAdvice).toContain('context B');
    expect(secondAdvice).not.toContain('context A');
  });

  it('(35) an aborted initiating client does not cancel a shared reference run for a live waiter', async () => {
    const c = await startMoa('m35');
    c.fake.delayMs = (json) => (['ref-a', 'ref-b'].includes(json.model) ? 600 : 0);
    tagAnswers(c.fake, () => 'shared');
    const body = moaBody('claude-moa-duo', [user('shared plan')]);

    const abortFirst = startAndAbort(c, { headers: SESSION, body });
    expect(await waitFor(() => c.fake.requests.filter(isRef).length >= 2)).toBe(true);
    const second = request(c, { headers: SESSION, body });
    await sleep(200);
    abortFirst();
    const response = await second;

    expect(response.status).toBe(200);
    expect(c.fake.requests.filter(isRef)).toHaveLength(2);
    const advised = c.fake.requests.filter(isAgg).filter((r) => JSON.stringify(r.json.messages).includes('<moa-advice>'));
    expect(advised).toHaveLength(1);
    expect(JSON.stringify(advised[0].json.messages)).toContain('answer from ref-a for shared');
  });

  it('(36) a retry after the sole client aborts runs references again instead of caching aborted advice', async () => {
    const c = await startMoa('m36');
    c.fake.delayMs = (json) => (['ref-a', 'ref-b'].includes(json.model) ? 300 : 0);
    tagAnswers(c.fake, () => 'retried');
    const body = moaBody('claude-moa-duo', [user('aborted plan')]);

    const abortFirst = startAndAbort(c, { headers: SESSION, body });
    expect(await waitFor(() => c.fake.requests.filter(isRef).length >= 2)).toBe(true);
    abortFirst();
    await sleep(150);
    const retry = await request(c, { headers: SESSION, body });

    expect(retry.status).toBe(200);
    expect(c.fake.requests.filter(isRef)).toHaveLength(4);
    const advised = c.fake.requests.filter(isAgg).filter((r) => JSON.stringify(r.json.messages).includes('<moa-advice>'));
    expect(advised).toHaveLength(1);
    expect(JSON.stringify(advised[0].json.messages)).toContain('answer from ref-a for retried');
  });

  it('(37) an older overlapping fanout cannot overwrite newer cached advice', async () => {
    const presets = {
      ...PRESETS,
      pair: {
        reference_models: [{ model: 'ref-a' }, { model: 'ref-b' }],
        aggregator: { model: 'agg' },
        fanout: 'every_n:2',
      },
    };
    const c = await startMoa('m37', { moa: { presets } });
    let slowRefs = 2;
    c.fake.delayMs = (json) => {
      if (!['ref-a', 'ref-b'].includes(json.model)) return 0;
      if (slowRefs > 0) {
        slowRefs--;
        return 1200;
      }
      return 0;
    };
    c.fake.override = (req, json) => {
      if (!['ref-a', 'ref-b'].includes(json.model)) return null;
      const newer = json.messages.some((m) => typeof m.content === 'string' && m.content.includes('[tool result'));
      const label = newer ? 'newer' : 'older';
      return {
        status: 200,
        body: { ...message(json.model), content: [{ type: 'text', text: `answer from ${json.model} for ${label}` }] },
      };
    };
    const firstBody = moaBody('claude-moa-pair', [user('opening')]);
    const toolBody = moaBody('claude-moa-pair', [user('opening'), toolUse('t1'), toolResult('t1')]);

    const first = request(c, { headers: SESSION, body: firstBody });
    expect(await waitFor(() => c.fake.requests.filter(isRef).length >= 2)).toBe(true);
    const second = request(c, { headers: SESSION, body: firstBody });
    await sleep(250);
    const third = await request(c, { headers: SESSION, body: toolBody });
    expect(third.status).toBe(200);
    expect(c.fake.requests.filter(isAgg).at(-1).json.messages.at(-1).content.at(-1).text).toContain('for newer');

    expect((await first).status).toBe(200);
    await second;
    const fourth = await request(c, { headers: SESSION, body: toolBody });
    expect(fourth.status).toBe(200);
    expect(c.fake.requests.filter(isAgg).at(-1).json.messages.at(-1).content.at(-1).text).toContain('for newer');
    expect(c.fake.requests.filter(isRef)).toHaveLength(4);
  });

  it('(38) moving a cache_control breakpoint does not change the user-turn advice key', async () => {
    const c = await startMoa('m38');
    tagAnswers(c.fake, () => 'cache');
    const firstMessages = [
      { role: 'user', content: [{ type: 'text', text: 'cached plan', cache_control: { type: 'ephemeral' } }] },
    ];
    const nextMessages = [
      { role: 'user', content: [{ type: 'text', text: 'cached plan' }] },
      toolUse('t1'),
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file body', cache_control: { type: 'ephemeral' } }] },
    ];

    const first = await request(c, { headers: SESSION, body: moaBody('claude-moa-duo', firstMessages) });
    expect(first.status).toBe(200);
    expect(c.fake.requests.filter(isRef)).toHaveLength(2);
    const next = await request(c, { headers: SESSION, body: moaBody('claude-moa-duo', nextMessages) });
    expect(next.status).toBe(200);
    expect(c.fake.requests.filter(isRef)).toHaveLength(2);
    const advice = c.fake.requests.filter(isAgg).at(-1).json.messages.at(-1).content.at(-1).text;
    expect(advice).toContain('answer from ref-a for cache');
  });

  it('(39) a cache_control argument inside a tool input still changes the advice key', async () => {
    const c = await startMoa('m39');
    let value = 'private';
    tagAnswers(c.fake, () => value);
    const history = (inputValue) => [
      user('opening'),
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Configure', input: { cache_control: inputValue } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] },
      user('continue'),
    ];

    const first = await request(c, { headers: SESSION, body: moaBody('claude-moa-duo', history('private')) });
    expect(first.status).toBe(200);
    expect(c.fake.requests.filter(isRef)).toHaveLength(2);
    const firstAdvice = c.fake.requests.filter(isAgg).at(-1).json.messages.at(-1).content.at(-1).text;
    expect(firstAdvice).toContain('answer from ref-a for private');

    value = 'public';
    const second = await request(c, { headers: SESSION, body: moaBody('claude-moa-duo', history('public')) });
    expect(second.status).toBe(200);
    expect(c.fake.requests.filter(isRef)).toHaveLength(4);
    const secondAdvice = c.fake.requests.filter(isAgg).at(-1).json.messages.at(-1).content.at(-1).text;
    expect(secondAdvice).toContain('answer from ref-a for public');
    expect(secondAdvice).not.toContain('answer from ref-a for private');
  });

  it('(40) reserializing the same prefix with object keys in another order reuses the turn advice', async () => {
    const c = await startMoa('m40');
    tagAnswers(c.fake, () => 'order');
    const firstMessages = [{ role: 'user', content: [{ type: 'text', text: 'ordered plan' }] }];
    const reorderedMessages = [{ content: [{ text: 'ordered plan', type: 'text' }], role: 'user' }];

    const first = await request(c, { headers: SESSION, body: moaBody('claude-moa-duo', firstMessages) });
    expect(first.status).toBe(200);
    expect(c.fake.requests.filter(isRef)).toHaveLength(2);

    const second = await request(c, { headers: SESSION, body: moaBody('claude-moa-duo', reorderedMessages) });
    expect(second.status).toBe(200);
    expect(c.fake.requests.filter(isRef)).toHaveLength(2);
    const advice = c.fake.requests.filter(isAgg).at(-1).json.messages.at(-1).content.at(-1).text;
    expect(advice).toContain('answer from ref-a for order');
  });

  it('(41) a string user content and its single text block form share the turn advice', async () => {
    const c = await startMoa('m41');
    tagAnswers(c.fake, () => 'form');
    const opening = { role: 'user', content: 'plan form' };
    const blockOpening = { role: 'user', content: [{ type: 'text', text: 'plan form' }] };

    const first = await request(c, { headers: SESSION, body: moaBody('claude-moa-duo', [opening]) });
    expect(first.status).toBe(200);
    expect(c.fake.requests.filter(isRef)).toHaveLength(2);

    const toolIteration = await request(c, {
      headers: SESSION,
      body: moaBody('claude-moa-duo', [blockOpening, toolUse('t1'), toolResult('t1')]),
    });
    expect(toolIteration.status).toBe(200);
    expect(c.fake.requests.filter(isRef)).toHaveLength(2);
    const lastAgg = c.fake.requests.filter(isAgg).at(-1).json;
    expect(JSON.stringify(lastAgg.messages)).toContain('<moa-advice>');
    expect(lastAgg.messages.at(-1).content.at(-1).text).toContain('answer from ref-a for form');
  });

  it('(7) a model without the claude-moa- prefix is passed through unchanged, one upstream request', async () => {
    const c = await startMoa('m7');
    const body = moaBody('sonnet', [user('hello')]);
    const res = await request(c, { body });
    expect(res.status).toBe(200);
    expect(c.fake.requests).toHaveLength(1);
    expect(c.fake.requests[0].json).toEqual(body);
  });

  it('(15) a reference profile with a translated wireApi is refused by start with exit 2 that names it', async () => {
    counter++;
    const file = join(tmp.dir, `translated-ref-${counter}.json`);
    const chat = { id: 'chat-model', wireApi: 'chat-completions' };
    const doc = {
      defaultProfile: 'acme',
      profiles: {
        acme: {
          baseUrl: 'https://llm.acme.example/v1',
          apiKey: { env: 'OMC_TEST_MOA_KEY' },
          models: { opus: { id: 'plain' }, sonnet: { id: 'plain' }, haiku: { id: 'plain' } },
          moa: { presets: { duo: { reference_models: [{ model: 'chat-model', profile: 'other' }], aggregator: { model: 'agg' } } } },
        },
        other: { baseUrl: 'https://llm.other.example/v1', apiKey: { env: 'OMC_TEST_MOA_KEY' }, models: { opus: chat, sonnet: chat, haiku: chat } },
      },
    };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: join(tmp.dir, 'home'), OMC_PROVIDER_PROFILES_FILE: file, OMC_MOA: '1', OMC_TEST_MOA_KEY: 'FAKE-KEY-MOA-0001' };
    const started = await run(['start', '--profile', 'acme', '--port', '0', '--idle-timeout', '120'], { env });
    expect(started.code, started.err).toBe(2);
    expect(started.err).toContain('"other"');
    expect(started.err).toContain('moa preset "duo"');
    expect(started.err).toContain('reference profile "other" translates its models');
  });

  it('(8) without OMC_MOA a claude-moa- model gets 400 naming the switch, no upstream request; the model list is passed through unchanged', async () => {
    const c = await startMoa('m8', { moaSwitch: false });
    const res = await request(c, { body: moaBody('claude-moa-duo', [user('plan X')]) });
    expect(res.status).toBe(400);
    expect(res.json.error.message).toContain('OMC_MOA');
    expect(c.fake.requests).toHaveLength(0);
    const listed = await request(c, { method: 'GET', path: '/v1/models?limit=1000' });
    expect(listed.json).toEqual({ data: [{ id: 'claude-x' }] });
  });

  it('(26) a moa request whose last user message content is neither a string nor a list (an object, null, a number), or whose messages are not a list of objects, is refused with 400 before any reference call; the proxy does not fail', async () => {
    // Reviewer input: [{role:user,content:"hello"},{role:assistant,content:"ok"},{role:user,content:{type:"text",text:"continue"}}] and [{role:user,content:"hello"},{role:user,content:null}]
    // gave 502 "internal proxy error" after two reference calls and no aggregator call (TypeError: message.content is not iterable).
    const c = await startMoa('m26');
    const malformed = [
      [user('hello'), { role: 'assistant', content: 'ok' }, { role: 'user', content: { type: 'text', text: 'continue' } }],
      [user('hello'), { role: 'user', content: null }],
      [user('hello'), { role: 'user', content: 42 }],
      [user('hello'), null],
      'hello',
    ];
    for (const messages of malformed) {
      const res = await request(c, { headers: SESSION, body: moaBody('claude-moa-duo', messages) });
      expect(res.status, JSON.stringify(messages)).toBe(400);
      expect(res.json.error.type).toBe('proxy_error');
      expect(res.json.error.message).toContain('messages');
    }
    expect(c.fake.requests).toHaveLength(0);

    const fine = await request(c, { body: moaBody('claude-moa-duo', [user('plan X')]) });
    expect(fine.status).toBe(200);
  });

  it('(9) the moa section is validated: a preset needs a reference and an aggregator, names are [a-z0-9-], references must name a defined profile, and a field the section does not know (default_preset) is refused; an unknown fanout means user_turn', () => {
    counter++;
    const load = (moa) => loadProfile(writeProfile(join(tmp.dir, `schema-${counter}-${Math.random().toString(36).slice(2)}`), { moa }).env).profile;
    const single = (extra) => ({ presets: { duo: { reference_models: [{ model: 'ref-a' }], aggregator: { model: 'agg' }, ...extra } } });

    const sometimes = load(single({ fanout: 'sometimes' }));
    expect(sometimes.moa.presets.duo.fanout).toBe('user_turn');
    expect(sometimes.moa.presets.duo.enabled).toBe(true);
    expect(load(single({ fanout: 'every_n:4' })).moa.presets.duo.fanout).toBe('every_n:4');
    expect(() => load({ default_preset: 'duo', presets: { duo: { reference_models: [{ model: 'ref-a' }], aggregator: { model: 'agg' } } } })).toThrow(/moa/);
    expect(load(undefined).moa.presets).toEqual({});

    const bad = [
      { presets: { duo: { reference_models: [], aggregator: { model: 'agg' } } } },
      { presets: { duo: { reference_models: [{ model: 'ref-a' }] } } },
      { presets: { 'Duo!': { reference_models: [{ model: 'ref-a' }], aggregator: { model: 'agg' } } } },
      { presets: { duo: { reference_models: [{ model: 'ref-a', profile: 'ghost' }], aggregator: { model: 'agg' } } } },
    ];
    for (const moa of bad) expect(() => load(moa), JSON.stringify(moa)).toThrow(/moa|ghost/);
  });

  it('(10) a reference with a profile field is called on that profile: its base URL and key; the key never reaches the log', async () => {
    counter++;
    const dir = join(tmp.dir, `profile-ref-${counter}`);
    const main = await makeFake();
    const other = await makeFake();
    const mainKey = fakeKeyFile(dir);
    const otherKey = fakeKeyFile(join(dir, 'other'), 'FAKE-KEY-OTHER-9876543210');
    const model = { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' };
    const file = join(dir, 'providers.jsonc');
    const doc = {
      defaultProfile: 'acme',
      profiles: {
        acme: {
          baseUrl: main.url,
          apiKey: { file: mainKey },
          models: model,
          stateDir: join(dir, 'state'),
          proxy: { clientToken: 'none' },
          moa: { presets: { duo: { reference_models: [{ model: 'ref-a' }, { model: 'ref-b', profile: 'other' }], aggregator: { model: 'agg' } } } },
        },
        other: { baseUrl: other.url, apiKey: { file: otherKey }, models: model, stateDir: join(dir, 'state-other') },
      },
    };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: join(dir, 'home'), OMC_PROVIDER_PROFILES_FILE: file, OMC_MOA: '1' };
    const started = await run(['start', '--profile', 'acme', '--port', '0', '--idle-timeout', '120'], { env });
    expect(started.code, started.err).toBe(0);
    const c = { fake: main, stateDir: join(dir, 'state', 'proxy') };

    const res = await request(c, { body: moaBody('claude-moa-duo', [user('plan X')]) });
    expect(res.status).toBe(200);
    expect(other.requests).toHaveLength(1);
    expect(other.requests[0].json.model).toBe('ref-b');
    expect(other.requests[0].headers.authorization).toBe('Bearer FAKE-KEY-OTHER-9876543210');
    expect(main.requests.filter(isRef).map((r) => r.json.model)).toEqual(['ref-a']);
    const log = readFileSync(join(c.stateDir, 'proxy.log'), 'utf8');
    expect(log).not.toContain('FAKE-KEY-OTHER-9876543210');
  });

  it('(11) omc moa list data: every preset with its enabled flag, OMC_MOA shown, and the billing warning', () => {
    counter++;
    const { env } = writeProfile(join(tmp.dir, `list-${counter}`), { moa: { presets: PRESETS } });
    const { profile } = loadProfile(env);
    const on = describePresets(profile, { OMC_MOA: '1' });
    expect(on.enabled).toBe(true);
    expect(on.presets.map((p) => [p.name, p.enabled])).toEqual([['duo', true], ['trio', true], ['quiet', false]]);
    expect(on.presets[0].references).toEqual(['ref-a', 'ref-b']);
    expect(on.presets[0].aggregator).toBe('agg');
    expect(on.warning).toMatch(/aggregator/);
    expect(describePresets(profile, {}).enabled).toBe(false);
  });

  it('(12) with the account pool, the model list, the references and the aggregator carry the key of the picked account; a quota answer to the aggregator moves it to the other account', async () => {
    counter++;
    const dir = join(tmp.dir, `pool-${counter}`);
    const main = await makeFake();
    const keys = { alpha: 'FAKE-KEY-ALPHA-0001', beta: 'FAKE-KEY-BETA-0002' };
    const model = { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' };
    const accounts = Object.entries(keys).map(([id, key]) => ({ id, label: id, type: 'api-key', key: { file: fakeKeyFile(join(dir, id), key) } }));
    const file = join(dir, 'providers.jsonc');
    const doc = {
      defaultProfile: 'acme',
      profiles: {
        acme: {
          baseUrl: main.url,
          accounts,
          accountPool: { enabled: true },
          models: model,
          stateDir: join(dir, 'state'),
          proxy: { clientToken: 'none' },
          moa: { presets: PRESETS },
        },
      },
    };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: join(dir, 'home'), OMC_PROVIDER_PROFILES_FILE: file, OMC_MOA: '1' };
    const started = await run(['start', '--profile', 'acme', '--port', '0', '--idle-timeout', '120'], { env });
    expect(started.code, started.err).toBe(0);
    const c = { fake: main, stateDir: join(dir, 'state', 'proxy') };

    // The model list comes first: no account is benched yet, so the pool picks the account the references will use too.
    const listed = await request(c, { method: 'GET', path: '/v1/models?limit=1000' });
    expect(listed.status).toBe(200);
    expect(listed.json.data).toContainEqual({ id: 'claude-x' });
    const bearers = Object.values(keys).map((key) => `Bearer ${key}`);
    const picked = main.requests.filter((r) => r.method === 'GET').at(-1).headers.authorization;
    expect(bearers).toContain(picked);
    const other = bearers.find((auth) => auth !== picked);

    // A quota answer to the aggregator on the picked account, once: a 429 with a retry-after beyond the quota limit (60 s by
    // default) is a quota answer, so the pool moves the aggregator to the other account. A plain 429 would retry the same account.
    let quota = true;
    main.override = (req, json) => {
      if (!quota || json.model !== 'agg' || req.headers.authorization !== picked) return null;
      quota = false;
      return { status: 429, headers: { 'retry-after': '3600' }, body: { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } } };
    };
    const res = await request(c, { body: moaBody('claude-moa-duo', [user('plan X')]) });
    expect(res.status).toBe(200);
    expect(res.json.content[0].text).toBe('answer from agg');

    const chat = main.requests.filter((r) => r.method === 'POST');
    const refs = chat.filter(isRef);
    expect(refs).toHaveLength(2);
    for (const r of refs) expect(r.headers.authorization).toBe(picked);
    const aggs = chat.filter(isAgg);
    expect(aggs.map((r) => r.headers.authorization)).toEqual([picked, other]);
    expect(aggs[1].body).toBe(aggs[0].body);
    for (const r of aggs) expect(Number(r.headers['content-length'])).toBe(Buffer.byteLength(r.body));
    expect(JSON.parse(aggs[1].body).messages.at(-1).content.at(-1).text.startsWith('<moa-advice>')).toBe(true);
    expect(await waitFor(async () => counters(c).rotations === 1)).toBeTruthy();
  });

  it('(13) --profiles-file alone is enough: without OMC_MOA the server starts from the flag and forwards the request', async () => {
    counter++;
    const dir = join(tmp.dir, `flag-${counter}`);
    const fake = await makeFake();
    const { file } = writeProfile(dir, { baseUrl: fake.url, proxy: { clientToken: 'none' } });
    const env = { PATH: process.env.PATH, HOME: join(dir, 'home') };
    const started = await run(['start', '--profile', 'acme', '--profiles-file', file, '--port', '0', '--idle-timeout', '120'], { env });
    expect(started.code, started.err).toBe(0);
    const c = { fake, stateDir: join(dir, 'state', 'proxy') };
    const res = await request(c, { body: moaBody('sonnet', [user('hello')]) });
    expect(res.status).toBe(200);
    expect(fake.requests).toHaveLength(1);
  });

  it('(14) with OMC_MOA=1 and --profiles-file alone, a reference on another profile is called on that profile', async () => {
    counter++;
    const dir = join(tmp.dir, `flag-moa-${counter}`);
    const main = await makeFake();
    const other = await makeFake();
    const mainKey = fakeKeyFile(dir);
    const otherKey = fakeKeyFile(join(dir, 'other'), 'FAKE-KEY-OTHER-9876543210');
    const model = { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' };
    const file = join(dir, 'providers.jsonc');
    const doc = {
      defaultProfile: 'acme',
      profiles: {
        acme: {
          baseUrl: main.url,
          apiKey: { file: mainKey },
          models: model,
          stateDir: join(dir, 'state'),
          proxy: { clientToken: 'none' },
          moa: { presets: { duo: { reference_models: [{ model: 'ref-a' }, { model: 'ref-b', profile: 'other' }], aggregator: { model: 'agg' } } } },
        },
        other: { baseUrl: other.url, apiKey: { file: otherKey }, models: model, stateDir: join(dir, 'state-other') },
      },
    };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: join(dir, 'home'), OMC_MOA: '1' };
    const started = await run(['start', '--profile', 'acme', '--profiles-file', file, '--port', '0', '--idle-timeout', '120'], { env });
    expect(started.code, started.err).toBe(0);
    const c = { fake: main, stateDir: join(dir, 'state', 'proxy') };

    const res = await request(c, { body: moaBody('claude-moa-duo', [user('plan X')]) });
    expect(res.status).toBe(200);
    expect(other.requests).toHaveLength(1);
    expect(other.requests[0].json.model).toBe('ref-b');
    expect(other.requests[0].headers.authorization).toBe('Bearer FAKE-KEY-OTHER-9876543210');
  });

  // Models of a profile whose every tier speaks chat-completions: the reference and the aggregator calls are translated.
  const TRANSLATED = {
    opus: { id: 'acme-large', wireApi: 'chat-completions' },
    sonnet: { id: 'acme-large', wireApi: 'chat-completions' },
    haiku: { id: 'acme-small', wireApi: 'chat-completions' },
    default: 'sonnet',
  };
  const chatAnswer = (json) => ({ status: 200, body: { id: 'chatcmpl-test', choices: [{ message: { role: 'assistant', content: `answer from ${json.model}` }, finish_reason: 'stop' }] } });

  it('(T1) a translated reference on another profile is sent to that profile in chat-completions form, and its answer reaches the aggregator', async () => {
    counter++;
    const dir = join(tmp.dir, `xlate-other-${counter}`);
    const main = await makeFake();
    const other = await makeFake();
    other.override = (req, json) => chatAnswer(json);
    const mainKey = fakeKeyFile(dir);
    const otherKey = fakeKeyFile(join(dir, 'other'), 'FAKE-KEY-OTHER-9876543210');
    const model = { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' };
    const file = join(dir, 'providers.jsonc');
    const doc = {
      defaultProfile: 'acme',
      profiles: {
        acme: {
          baseUrl: main.url,
          apiKey: { file: mainKey },
          models: model,
          stateDir: join(dir, 'state'),
          proxy: { clientToken: 'none' },
          moa: { presets: { duo: { reference_models: [{ model: 'ref-a' }, { model: 'ref-b', profile: 'other' }], aggregator: { model: 'agg' } } } },
        },
        other: { baseUrl: other.url, apiKey: { file: otherKey }, models: TRANSLATED, stateDir: join(dir, 'state-other') },
      },
    };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: join(dir, 'home'), OMC_MOA: '1' };
    const started = await run(['start', '--profile', 'acme', '--profiles-file', file, '--port', '0', '--idle-timeout', '120'], { env });
    expect(started.code, started.err).toBe(0);
    const c = { fake: main, stateDir: join(dir, 'state', 'proxy') };

    const res = await request(c, { body: moaBody('claude-moa-duo', [user('plan X')]) });
    expect(res.status, res.text).toBe(200);
    expect(res.json.content[0].text).toBe('answer from agg');
    expect(other.requests).toHaveLength(1);
    const ref = other.requests[0];
    expect(ref.url).toBe('/chat/completions');
    expect(ref.json.model).toBe('ref-b');
    expect(ref.json.tools).toBeUndefined();
    expect(ref.body).toContain('plan X');
    expect(ref.headers.authorization).toBe('Bearer FAKE-KEY-OTHER-9876543210');
    const agg = main.requests.find(isAgg);
    expect(agg.json.messages.at(-1).content.at(-1).text).toContain('answer from ref-b');
  });

  it('(T2) a translated reference on the profile itself: the reference and the aggregator use chat-completions, and the advice reaches the aggregator', async () => {
    counter++;
    const dir = join(tmp.dir, `xlate-own-${counter}`);
    const main = await makeFake();
    main.override = (req, json) => chatAnswer(json);
    const { env } = writeProfile(dir, { baseUrl: main.url, models: TRANSLATED, proxy: { clientToken: 'none' }, moa: { presets: { duo: { reference_models: [{ model: 'ref-a' }], aggregator: { model: 'agg' } } } } });
    const started = await run(['start', '--profile', 'acme', '--port', '0', '--idle-timeout', '120'], { env: { ...env, OMC_MOA: '1' } });
    expect(started.code, started.err).toBe(0);
    const c = { fake: main, stateDir: join(dir, 'state', 'proxy') };

    const res = await request(c, { body: { model: 'claude-moa-duo', max_tokens: 256, messages: [user('plan X')], stream: false } });
    expect(res.status, res.text).toBe(200);
    expect(res.json.content[0].text).toBe('answer from agg');
    const ref = main.requests.find((r) => r.json.model === 'ref-a');
    expect(ref.url).toBe('/chat/completions');
    expect(ref.json.tools).toBeUndefined();
    expect(ref.body).toContain('plan X');
    const agg = main.requests.find(isAgg);
    expect(agg.url).toBe('/chat/completions');
    expect(agg.body).toContain('answer from ref-a');
  });

  it('(15) two sessions with the same opening text keep their own advice: a tool_result request gets the advice of its own session only', async () => {
    const c = await startMoa('m15');
    c.fake.override = (req, json) => {
      if (!['ref-a', 'ref-b'].includes(json.model)) return null;
      const text = `answer from ${json.model} for ${req.headers['x-claude-code-session-id']}`;
      return { status: 200, body: { ...message(json.model), content: [{ type: 'text', text }] } };
    };
    const sessionA = { 'x-claude-code-session-id': 'session-a' };
    const sessionB = { 'x-claude-code-session-id': 'session-b' };
    await request(c, { headers: sessionA, body: moaBody('claude-moa-duo', [user('continue')]) });
    await request(c, { headers: sessionB, body: moaBody('claude-moa-duo', [user('continue')]) });

    const before = c.fake.requests.length;
    const messages = [user('continue'), toolUse('t1'), toolResult('t1')];
    const res = await request(c, { headers: sessionA, body: moaBody('claude-moa-duo', messages) });
    expect(res.status).toBe(200);
    expect(c.fake.requests.length - before).toBe(1);
    const agg = c.fake.requests.at(-1).json;
    expect(agg.model).toBe('agg');
    const advice = agg.messages.at(-1).content.at(-1).text;
    expect(advice).toContain('answer from ref-a for session-a');
    expect(advice).not.toContain('session-b');
  });

  it('(15b) one session, a subagent and its parent: each gets the advice of its own agent id, and the parent never reads the subagent advice', async () => {
    const c = await startMoa('m15b');
    let tag = 'parent';
    tagAnswers(c.fake, () => tag);
    const parent = { 'x-claude-code-session-id': 'session-a' };
    const subagent = { ...parent, 'x-claude-code-agent-id': 'subagent-7' };
    await request(c, { headers: parent, body: moaBody('claude-moa-duo', [user('continue')]) });
    tag = 'subagent';
    await request(c, { headers: subagent, body: moaBody('claude-moa-duo', [user('continue')]) });

    const toolRound = [user('continue'), toolUse('t1'), toolResult('t1')];
    await request(c, { headers: parent, body: moaBody('claude-moa-duo', toolRound) });
    const parentAdvice = c.fake.requests.at(-1).json.messages.at(-1).content.at(-1).text;
    expect(parentAdvice).toContain('answer from ref-a for parent');
    expect(parentAdvice).not.toContain('for subagent');

    await request(c, { headers: subagent, body: moaBody('claude-moa-duo', toolRound) });
    const subagentAdvice = c.fake.requests.at(-1).json.messages.at(-1).content.at(-1).text;
    expect(subagentAdvice).toContain('answer from ref-a for subagent');
    expect(subagentAdvice).not.toContain('for parent');
  });

  it('(15c) one session, two presets with the same opening text: each preset tool_result request gets the advice of its own preset', async () => {
    const c = await startMoa('m15c');
    let tag = 'duo';
    tagAnswers(c.fake, () => tag);
    await request(c, { headers: SESSION, body: moaBody('claude-moa-duo', [user('continue')]) });
    tag = 'trio';
    await request(c, { headers: SESSION, body: moaBody('claude-moa-trio', [user('continue')]) });

    const toolRound = [user('continue'), toolUse('t1'), toolResult('t1')];
    await request(c, { headers: SESSION, body: moaBody('claude-moa-duo', toolRound) });
    const duoAdvice = c.fake.requests.at(-1).json.messages.at(-1).content.at(-1).text;
    expect(duoAdvice).toContain('for duo');
    expect(duoAdvice).not.toContain('for trio');

    await request(c, { headers: SESSION, body: moaBody('claude-moa-trio', toolRound) });
    const trioAdvice = c.fake.requests.at(-1).json.messages.at(-1).content.at(-1).text;
    expect(trioAdvice).toContain('for trio');
    expect(trioAdvice).not.toContain('for duo');
  });

  it('(16) without a session header nothing is shared: a tool_result request does not read the advice of another conversation with the same opening text', async () => {
    const c = await startMoa('m16');
    let conversation = 'A';
    tagAnswers(c.fake, () => `conversation ${conversation}`);
    await request(c, { body: moaBody('claude-moa-duo', [user('continue')]) });
    conversation = 'B';
    await request(c, { body: moaBody('claude-moa-duo', [user('continue')]) });
    expect(c.fake.requests.filter(isRef)).toHaveLength(4);

    const before = c.fake.requests.length;
    const res = await request(c, { body: moaBody('claude-moa-duo', [user('continue'), toolUse('t1'), toolResult('t1')]) });
    expect(res.status).toBe(200);
    expect(c.fake.requests.length - before).toBe(1);
    const agg = c.fake.requests.at(-1).json;
    expect(JSON.stringify(agg.messages)).not.toContain('<moa-advice>');
    expect(JSON.stringify(agg.messages)).not.toContain('conversation B');
  });

  it('(17) the docs name the switch, the claude-moa- ids, the preset fields and omc moa list', () => {
    const providerDoc = readFileSync(fileURLToPath(new URL('../../../docs/PROVIDER-WORKERS.md', import.meta.url)), 'utf8');
    expect(providerDoc).toContain('## Mixture of agents');
    for (const term of ['OMC_MOA=1', 'claude-moa-', 'reference_models', 'aggregator', 'fanout', 'omc moa list']) {
      expect(providerDoc, term).toContain(term);
    }
    const reference = readFileSync(fileURLToPath(new URL('../../../docs/REFERENCE.md', import.meta.url)), 'utf8');
    expect(reference).toContain('omc moa list');
  });

  it('(18) a preset with a disabled reference whose profile has no key does not stop the proxy from starting', async () => {
    counter++;
    const dir = join(tmp.dir, `disabled-key-${counter}`);
    const main = await makeFake();
    const model = { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' };
    const file = join(dir, 'providers.jsonc');
    const doc = {
      defaultProfile: 'acme',
      profiles: {
        acme: {
          baseUrl: main.url,
          apiKey: { file: fakeKeyFile(dir) },
          models: model,
          stateDir: join(dir, 'state'),
          proxy: { clientToken: 'none' },
          moa: {
            presets: {
              duo: { reference_models: [{ model: 'ref-a' }], aggregator: { model: 'agg' } },
              parked: { reference_models: [{ model: 'ref-p', profile: 'other' }], aggregator: { model: 'agg' }, enabled: false },
            },
          },
        },
        other: { baseUrl: main.url, apiKey: { file: join(dir, 'no-such-key') }, models: model, stateDir: join(dir, 'state-other') },
      },
    };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: join(dir, 'home'), OMC_MOA: '1' };
    const started = await run(['start', '--profile', 'acme', '--profiles-file', file, '--port', '0', '--idle-timeout', '120'], { env });
    expect(started.code, started.err).toBe(0);
    const c = { fake: main, stateDir: join(dir, 'state', 'proxy') };
    const res = await request(c, { body: moaBody('claude-moa-duo', [user('plan X')]) });
    expect(res.status).toBe(200);
    expect(main.requests.filter(isRef)).toHaveLength(1);
  }, 30_000);

  it('(42) an enabled reference profile with an unreadable key stops the proxy at start with exit 2', async () => {
    counter++;
    const dir = join(tmp.dir, `missing-ref-key-${counter}`);
    const main = await makeFake();
    const model = { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' };
    const file = join(dir, 'providers.jsonc');
    const doc = {
      defaultProfile: 'acme',
      profiles: {
        acme: {
          baseUrl: main.url,
          apiKey: { file: fakeKeyFile(dir) },
          models: model,
          stateDir: join(dir, 'state'),
          proxy: { clientToken: 'none' },
          moa: {
            presets: {
              duo: {
                reference_models: [{ model: 'ref-a' }, { model: 'ref-b', profile: 'other' }],
                aggregator: { model: 'agg' },
              },
            },
          },
        },
        other: { baseUrl: main.url, apiKey: { file: join(dir, 'no-such-key') }, models: model, stateDir: join(dir, 'state-other') },
      },
    };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: join(dir, 'home'), OMC_MOA: '1' };

    const started = await run(['start', '--profile', 'acme', '--profiles-file', file, '--port', '0', '--idle-timeout', '120'], { env });

    expect(started.code).toBe(2);
    expect(started.err).toContain('other');
    expect(existsSync(join(dir, 'state', 'proxy'))).toBe(false);
    expect(main.requests).toHaveLength(0);
  }, 30_000);

  it('(25) a reference call takes no gate slot: with one slot, the references of a request wait while that request alone holds it', async () => {
    // The references are held until the test releases them, so the request is in flight with both of them pending.
    const held = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const json = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
        const answer = () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(json ? JSON.stringify(message(json.model)) : '{"data":[]}');
        };
        if (json && isRef({ json })) held.push(answer);
        else answer();
      });
    });
    await new Promise((listening) => server.listen(0, '127.0.0.1', listening));
    fakes.push({ close: () => new Promise((closed) => { server.closeAllConnections(); server.close(() => closed()); }) });
    counter++;
    const dir = join(tmp.dir, `gate-${counter}`);
    const { env } = writeProfile(dir, { baseUrl: `http://127.0.0.1:${server.address().port}`, proxy: { clientToken: 'none' }, moa: { presets: PRESETS } });
    const c = { dir, stateDir: join(dir, 'state', 'proxy') };
    const started = await run(['start', '--profile', 'acme', '--port', '0', '--idle-timeout', '120', '--max-concurrency', '1'], { env: { ...env, OMC_MOA: '1' } });
    expect(started.code, started.err).toBe(0);

    const pending = request(c, { body: moaBody('claude-moa-duo', [user('plan X')]) });
    await waitFor(() => held.length === 2);
    expect(held).toHaveLength(2);
    const health = await request(c, { method: 'GET', path: '/health' });
    expect(health.json.active).toBe(1);
    expect(health.json.queued).toBe(0);

    held.splice(0).forEach((answer) => answer());
    expect((await pending).status).toBe(200);
  }, 30_000);
});

// Rules of the mixture-of-agents module that need no running proxy.
describe('mixture of agents: reference calls and the listing', () => {
  const reference = { model: 'ref-a' };
  const fail = (path, expected) => {
    throw new Error(`${path} must be ${expected}`);
  };
  // Tool calls and results of earlier iterations of the turn, as Claude Code sends them.
  const history = [
    user('plan X'),
    { role: 'assistant', content: [{ type: 'text', text: 'Let me read it.' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.txt' } }] },
    toolResult('t1'),
    toolUse('t2'),
  ];

  it('(19) the reference messages carry the tool calls and results as text, cap them, and end on a user message', () => {
    const big = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't9', content: 'x'.repeat(100_000) }] };
    const out = referenceBody({ model: 'agg', max_tokens: 256, system: 'S', tools: [{ name: 'Read' }], messages: [...history, big] }, reference, { reference_temperature: null, reference_max_tokens: null });
    const text = JSON.stringify(out.messages);
    expect(text).toContain('file body');
    expect(text).toContain('Read');
    expect(text).toContain('Let me read it.');
    expect(out.messages.at(-1).role).toBe('user');
    expect(out.messages.every((message, i) => i === 0 || message.role !== out.messages[i - 1].role)).toBe(true);
    expect(text.length).toBeLessThan(10_000);
    expect(out.tools).toBeUndefined();
    expect(out.system).toBeUndefined();
  });

  it('(20) reference_max_tokens bounds the reference calls; without it the client max_tokens is kept', () => {
    const bounded = normalizeMoa({ presets: { duo: { reference_models: [reference], aggregator: { model: 'agg' }, reference_max_tokens: 512 } } }, 'moa', fail);
    expect(bounded.presets.duo.reference_max_tokens).toBe(512);
    expect(referenceBody({ model: 'agg', max_tokens: 32_000, messages: [user('q')] }, reference, bounded.presets.duo).max_tokens).toBe(512);

    const plain = normalizeMoa({ presets: { duo: { reference_models: [reference], aggregator: { model: 'agg' } } } }, 'moa', fail);
    expect(plain.presets.duo.reference_max_tokens).toBeNull();
    expect(referenceBody({ model: 'agg', max_tokens: 32_000, messages: [user('q')] }, reference, plain.presets.duo).max_tokens).toBe(32_000);

    for (const bad of [0, -1, 1.5, 'big']) {
      expect(() => normalizeMoa({ presets: { duo: { reference_models: [reference], aggregator: { model: 'agg' }, reference_max_tokens: bad } } }, 'moa', fail)).toThrow(/reference_max_tokens/);
    }
  });

  it('(43) equivalent tool_result content string and text block produce the same advice key', () => {
    const opening = [user('plan X'), toolUse('t1')];
    const stringResult = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file body' }] };
    const blockResult = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'file body' }] }] };
    const key = (result) => adviceKeyOf({ preset: 'duo', session: 's', agent: null, messages: [...opening, result, user('continue')] });
    expect(key(blockResult)).toBe(key(stringResult));
  });

  it('(21) the listing warning says each reference is billed by its own provider and receives the conversation text', () => {
    const { warning } = describePresets({ moa: { presets: {} } }, {});
    expect(warning).toContain('billed by the provider of each model it calls');
    expect(warning).toContain('receives the user and assistant text of the conversation');
  });
});

// A reference call runs under its own deadline, the same per-request timeout a worker call has (responseHeaderTimeoutMs).
describe('mixture of agents: reference call deadline', () => {
  const parent = new AbortController().signal;

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('(22) a reference that never answers ends with the timeout reason when its time is up, and its call is aborted', async () => {
    let aborted = false;
    const never = (signal) => {
      signal.addEventListener('abort', () => { aborted = true; });
      return new Promise(() => {});
    };
    let settled = false;
    const pending = boundReferenceCall(5000, 'ref-a', parent, never);
    pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ model: 'ref-a', text: null, reason: 'timeout' });
    expect(aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('(23) a reference that answers in time keeps its answer and leaves no timer behind', async () => {
    const answer = boundReferenceCall(5000, 'ref-a', parent, async () => ({ model: 'ref-a', text: 'advice' }));
    await expect(answer).resolves.toEqual({ model: 'ref-a', text: 'advice' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('(24) an abort of the client ends the reference call at once, with its reason, and leaves no timer behind', async () => {
    const client = new AbortController();
    const pending = boundReferenceCall(5000, 'ref-a', client.signal, (signal) => new Promise((done) => {
      signal.addEventListener('abort', () => done({ model: 'ref-a', text: null, reason: 'aborted' }));
    }));
    client.abort();
    await expect(pending).resolves.toEqual({ model: 'ref-a', text: null, reason: 'aborted' });
    expect(vi.getTimerCount()).toBe(0);
  });
});
