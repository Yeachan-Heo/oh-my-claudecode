/* global process, Buffer, setTimeout, clearTimeout */
// Request routing in the gateway (profile router.*). Each case starts a real detached gateway on port 0 whose upstream is a
// fake provider on 127.0.0.1. The router module is a file written by the case; its answer comes from route-config.json,
// which the case rewrites between requests, and every call of the module is appended to route-log.jsonl.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, URL } from 'node:url';
import { fakeKeyFile, makeTmp } from './_helpers.mjs';

const SCRIPT = fileURLToPath(new URL('../../../scripts/provider/provider-proxy.mjs', import.meta.url));
const KEY = 'FAKE-KEY-ROUTE-0123456789';
const MODELS = { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' };
const VIRTUAL = 'omc-auto';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

describe.skipIf(process.platform === 'win32')('gateway request routing (router.*)', () => {
  let tmp;
  let counter = 0;
  const fakes = [];
  const gateways = [];

  beforeAll(() => {
    tmp = makeTmp('provider-route-');
  });
  afterEach(async () => {
    while (gateways.length) await gateways.pop()();
    while (fakes.length) await fakes.pop().close();
  });
  afterAll(() => {
    tmp.cleanup();
  });

  // Control command in a child process; the detached gateway it starts outlives the command.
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

  // Fake provider: records every request it gets and answers with answer(record, res). The default answer is a 200 JSON
  // message that names the model acme-small.
  function fakeProvider(answer = null) {
    const seen = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const record = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
        seen.push(record);
        if (answer !== null) {
          answer(record, res);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"type":"message","model":"acme-small","content":[{"type":"text","text":"ok"}]}');
      });
    });
    return new Promise((done) => {
      server.listen(0, '127.0.0.1', () => {
        const fake = {
          url: `http://127.0.0.1:${server.address().port}`,
          seen,
          close: () => new Promise((closed) => { server.closeAllConnections(); server.close(() => closed()); }),
        };
        fakes.push(fake);
        done(fake);
      });
    });
  }

  // A case: profile "acme" with a key file, the router section given (or none), and the module that reads route-config.json.
  function newCase(name, router, models = MODELS) {
    counter++;
    const dir = join(tmp.dir, `${name}-${counter}`);
    mkdirSync(join(dir, 'home'), { recursive: true });
    const keyFile = fakeKeyFile(dir, KEY);
    const c = {
      dir,
      stateDir: join(dir, 'state'),
      configFile: join(dir, 'route-config.json'),
      logFile: join(dir, 'route-log.jsonl'),
      moduleFile: join(dir, 'route-module.cjs'),
      file: join(dir, 'providers.jsonc'),
    };
    writeFileSync(c.moduleFile, [
      "'use strict';",
      "const fs = require('node:fs');",
      `const CONFIG = ${JSON.stringify(c.configFile)};`,
      `const LOG = ${JSON.stringify(c.logFile)};`,
      'module.exports = {',
      '  async route(request, ctx) {',
      '    fs.appendFileSync(LOG, `${JSON.stringify({ reason: request.reason, previous: request.previous, state: request.state, session: request.sessionId, effort: request.effort, models: ctx.models })}\\n`);',
      '    const cfg = JSON.parse(fs.readFileSync(CONFIG, "utf8"));',
      "    if (cfg.mode === 'throw') throw new Error('module failure');",
      "    if (cfg.mode === 'slow') await new Promise((done) => setTimeout(done, 5000));",
      '    const answer = { model: cfg.model };',
      "    if (cfg.effort !== undefined) answer.effort = cfg.effort;",
      "    if (cfg.state !== undefined) answer.state = cfg.state;",
      '    return answer;',
      '  },',
      '};',
      '',
    ].join('\n'));
    const profile = { baseUrl: 'https://llm.acme.example/v1', accounts: [{ id: 'main', label: 'main', type: 'api-key', key: { file: keyFile } }], models };
    if (router !== undefined) profile.router = { enabled: true, module: c.moduleFile, virtualModels: [VIRTUAL], timeoutMs: 1000, ...router };
    writeFileSync(c.file, `${JSON.stringify({ defaultProfile: 'acme', profiles: { acme: profile } }, null, 2)}\n`, { mode: 0o600 });
    c.env = { PATH: process.env.PATH, HOME: join(dir, 'home'), OMC_PROVIDER_PROFILES_FILE: c.file };
    return c;
  }

  const setRoute = (c, cfg) => writeFileSync(c.configFile, `${JSON.stringify(cfg)}\n`);
  const routeLog = (c) => (existsSync(c.logFile) ? readFileSync(c.logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  const journal = (c) => {
    const file = join(c.stateDir, 'route', 'journal.jsonl');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  };

  // Starts the gateway of a case against the fake provider; returns the port. The stop function is queued for afterEach.
  async function startGateway(c, upstream, extra = []) {
    const started = await run(['start', '--profile', 'acme', '--upstream', upstream, '--state-dir', c.stateDir, '--port', '0',
      '--client-token', 'none', '--idle-timeout', '120', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20', ...extra], c.env);
    expect(started.code, started.err).toBe(0);
    gateways.push(async () => { await run(['stop', '--state-dir', c.stateDir], c.env); });
    return Number(readFileSync(join(c.stateDir, 'proxy.port'), 'utf8'));
  }

  // Client request through the gateway. The body is a string (sent as it is) or an object.
  function post(port, body, session = 'sess-1', path = '/v1/messages', method = 'POST') {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const headers = { 'content-type': 'application/json', authorization: 'Bearer client-placeholder' };
    if (session !== null) headers['x-claude-code-session-id'] = session;
    return new Promise((done, fail) => {
      const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => done({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
        res.on('error', fail);
      });
      req.on('error', fail);
      req.end(payload);
    });
  }

  const text = (content) => ({ model: VIRTUAL, max_tokens: 16, tools: [{ name: 'Read', input_schema: { type: 'object' } }], messages: [{ role: 'user', content }] });
  const toolResult = (id) => ({
    model: VIRTUAL,
    max_tokens: 16,
    tools: [{ name: 'Read', input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: 'read it' },
      { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'file body' }] },
    ],
  });

  it('(a) without the router a virtual model id reaches the provider byte for byte', async () => {
    const fake = await fakeProvider();
    const c = newCase('off', undefined);
    const port = await startGateway(c, fake.url);
    const body = `{"model":"${VIRTUAL}","messages":[{"role":"user","content":"hi"}]}`;
    expect((await post(port, body)).status).toBe(200);
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0].body).toBe(body);
    expect(sha256(fake.seen[0].body)).toBe(sha256(body));
  });

  it('(a) a running gateway whose router settings differ from the profile is kept: start warns, a restart keeps the pid and still routes', async () => {
    const fake = await fakeProvider();
    const c = newCase('settings-drift', {});
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, fake.url);
    const pid = () => readFileSync(join(c.stateDir, 'proxy.pid'), 'utf8').trim();
    const running = pid();
    const doc = JSON.parse(readFileSync(c.file, 'utf8'));
    doc.profiles.acme.router.virtualModels = ['omc-other'];
    writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const restarted = await run(['start', '--profile', 'acme', '--upstream', fake.url, '--state-dir', c.stateDir, '--port', '0', '--client-token', 'none'], c.env);
    expect(restarted.code, restarted.err).toBe(0);
    expect(restarted.out).toContain('already running');
    expect(restarted.err).toContain('runs other router;');
    expect(pid()).toBe(running);
    const served = await post(port, text('hi'));
    expect(served.status).toBe(200);
    expect(JSON.parse(fake.seen.at(-1).body).model).toBe('acme-small');
  });

  it('(a) a running gateway whose router tier ids or default tier differ from the profile is kept: start warns and a restart keeps the pid', async () => {
    const fake = await fakeProvider();
    const c = newCase('tier-drift', {});
    setRoute(c, { model: 'acme-small' });
    await startGateway(c, fake.url);
    const pid = () => readFileSync(join(c.stateDir, 'proxy.pid'), 'utf8').trim();
    const running = pid();
    const restart = async (change) => {
      const doc = JSON.parse(readFileSync(c.file, 'utf8'));
      change(doc.profiles.acme.models);
      writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
      const restarted = await run(['start', '--profile', 'acme', '--upstream', fake.url, '--state-dir', c.stateDir, '--port', '0', '--client-token', 'none'], c.env);
      expect(restarted.code, restarted.err).toBe(0);
      expect(restarted.out).toContain('already running');
      expect(pid()).toBe(running);
      return restarted.err;
    };
    expect(await restart((models) => { models.haiku.id = 'acme-tiny'; })).toContain('runs other models;');
    expect(await restart((models) => { models.haiku.id = 'acme-small'; })).not.toContain('it is kept');
    expect(await restart((models) => { models.default = 'haiku'; })).toContain('runs other router;');
  });

  it('(a) router enabled without a module file is a configuration error', async () => {
    const c = newCase('nomodule', { module: null });
    const started = await run(['start', '--profile', 'acme', '--state-dir', c.stateDir, '--port', '0', '--client-token', 'none'], c.env);
    expect(started.code).toBe(2);
    expect(started.err).toMatch(/router\.module/);
  });

  it('(b) the module model reaches the provider: only the model string changes, content-length matches, cache_control stays', async () => {
    const fake = await fakeProvider();
    const c = newCase('model', {});
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, fake.url);
    const body = `{"model":"${VIRTUAL}","cache_control":{"type":"ephemeral"},"messages":[{"role":"user","content":"hi"}]}`;
    expect((await post(port, body)).status).toBe(200);
    expect(fake.seen[0].body).toBe(body.replace(`"${VIRTUAL}"`, '"acme-small"'));
    expect(fake.seen[0].headers['content-length']).toBe(String(Buffer.byteLength(fake.seen[0].body)));
  });

  it('(b) the reasons of a session are user, continuation, retry, direct', async () => {
    const fake = await fakeProvider();
    const c = newCase('reasons', {});
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, fake.url);
    const continuation = JSON.stringify(toolResult('t1'));
    expect((await post(port, JSON.stringify(text('hi')))).status).toBe(200);
    expect((await post(port, continuation)).status).toBe(200);
    expect((await post(port, continuation)).status).toBe(200);
    expect((await post(port, JSON.stringify({ model: VIRTUAL, messages: [{ role: 'user', content: 'title' }] }))).status).toBe(200);
    expect(routeLog(c).map((row) => row.reason)).toEqual(['user', 'continuation', 'retry', 'direct']);
  });

  it('(c) the state of a session reaches the module of that session only, a direct request leaves the state file alone, and the state survives a restart', async () => {
    const fake = await fakeProvider();
    const c = newCase('state', {});
    setRoute(c, { model: 'acme-small', state: { phase: 'build' } });
    let port = await startGateway(c, fake.url);
    expect((await post(port, JSON.stringify(text('one')), 'sess-s1')).status).toBe(200);
    expect((await post(port, JSON.stringify(text('two')), 'sess-s1')).status).toBe(200);
    expect((await post(port, JSON.stringify(text('three')), 'sess-s2')).status).toBe(200);
    const rows = routeLog(c);
    expect(rows[0].state).toBeNull();
    expect(rows[1].state).toEqual({ phase: 'build' });
    expect(rows[1].previous).toBe('acme-small');
    expect(rows[2].state).toBeNull();

    const stateFile = join(c.stateDir, 'route', 'sess-s1.json');
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);
    expect(statSync(join(c.stateDir, 'route')).mode & 0o777).toBe(0o700);
    const before = sha256(readFileSync(stateFile, 'utf8'));
    expect((await post(port, JSON.stringify({ model: VIRTUAL, messages: [{ role: 'user', content: 'title' }] }), 'sess-s1')).status).toBe(200);
    expect(sha256(readFileSync(stateFile, 'utf8'))).toBe(before);

    await run(['stop', '--state-dir', c.stateDir], c.env);
    port = await startGateway(c, fake.url);
    expect((await post(port, JSON.stringify(text('four')), 'sess-s1')).status).toBe(200);
    expect(routeLog(c).at(-1).state).toEqual({ phase: 'build' });
  });

  it('(d) a virtual or unknown model, an unknown effort, an exception or a timeout answer 502, with no provider request and an error row', async () => {
    const fake = await fakeProvider();
    const c = newCase('errors', { timeoutMs: 300 });
    const port = await startGateway(c, fake.url);
    const cases = [{ model: VIRTUAL }, { model: 'nope' }, { model: 'acme-small', effort: 'turbo' }, { mode: 'throw' }, { mode: 'slow' }];
    for (const cfg of cases) {
      setRoute(c, cfg);
      const answer = await post(port, JSON.stringify(text(`case ${JSON.stringify(cfg)}`)), 'sess-e');
      expect(answer.status).toBe(502);
      expect(JSON.parse(answer.text).error.type).toBe('api_error');
      expect(answer.text).not.toMatch(/module failure|nope|turbo/);
    }
    expect(fake.seen).toHaveLength(0);
    expect(journal(c).filter((row) => row.outcome === 'error')).toHaveLength(cases.length);
  });

  it('(e) a module effort reaches the provider in output_config', async () => {
    const fake = await fakeProvider();
    const c = newCase('effort', {});
    setRoute(c, { model: 'acme-small', effort: 'low' });
    const port = await startGateway(c, fake.url);
    const body = { ...text('hi'), output_config: { effort: 'high' } };
    expect((await post(port, JSON.stringify(body))).status).toBe(200);
    const sent = JSON.parse(fake.seen[0].body);
    expect(sent.model).toBe('acme-small');
    expect(sent.output_config.effort).toBe('low');
    expect(routeLog(c)[0].effort).toBe('high');
  });

  it('(e) the journal, the gateway log and /health hold no prompt text and /health counts the routes', async () => {
    const fake = await fakeProvider();
    const c = newCase('privacy', {});
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, fake.url);
    expect((await post(port, JSON.stringify(text('SECRET-PROMPT')), 'sess-p')).status).toBe(200);
    const rows = journal(c);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session: 'sess-p', reason: 'user', model: 'acme-small', outcome: 'routed' });
    const health = await new Promise((done, fail) => {
      http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
      }).on('error', fail);
    });
    expect(JSON.parse(health).routes).toBe(1);
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
    for (const file of walk(c.stateDir)) {
      expect(readFileSync(file, 'utf8')).not.toContain('SECRET-PROMPT');
    }
  });
  it('(f) a routed answer names the virtual model id to the client: a JSON answer, and the message_start of a stream; other events stay', async () => {
    const json = await fakeProvider();
    const jsonCase = newCase('answers-json', {});
    setRoute(jsonCase, { model: 'acme-small' });
    const jsonPort = await startGateway(jsonCase, json.url);
    const plain = await post(jsonPort, JSON.stringify(text('json')), 'sess-f');
    expect(plain.status).toBe(200);
    expect(JSON.parse(plain.text)).toEqual({ type: 'message', model: VIRTUAL, content: [{ type: 'text', text: 'ok' }] });

    const stream = await fakeProvider((record, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"acme-small","content":[]}}\n\n');
      res.end('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n');
    });
    const sseCase = newCase('answers-sse', {});
    setRoute(sseCase, { model: 'acme-small' });
    const ssePort = await startGateway(sseCase, stream.url);
    const sse = await post(ssePort, JSON.stringify(text('stream')), 'sess-f2');
    expect(sse.status).toBe(200);
    const events = sse.text.split('\n\n').filter(Boolean);
    expect(events[0]).toBe('event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"omc-auto","content":[]}}');
    expect(events[1]).toBe('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}');
  });

  it('(f) an error answer of the provider to a routed request is passed on unchanged; a request that is not routed keeps the model of the answer', async () => {
    const fake = await fakeProvider((record, res) => {
      if (record.body.includes('"max_tokens":16')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end('{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"type":"message","model":"acme-small"}');
    });
    const c = newCase('errpass', {});
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, fake.url);
    const failed = await post(port, JSON.stringify(text('error')), 'sess-e2');
    expect(failed.status).toBe(400);
    expect(failed.text).toBe('{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}');
    const direct = await post(port, JSON.stringify({ model: 'acme-large', max_tokens: 8, messages: [{ role: 'user', content: 'x' }] }), 'sess-e3');
    expect(direct.text).toBe('{"type":"message","model":"acme-small"}');
  });

  // A routed answer is read whole before it is rewritten: its body may come after the headers, in parts, with silence between them.
  it('(f) a routed JSON answer whose body comes in two parts with a gap is answered whole, bare and with the account pool', async () => {
    const body = '{"type":"message","model":"acme-small"}';
    const fake = await fakeProvider((record, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.flushHeaders();
      res.write(body.slice(0, 12));
      setTimeout(() => res.end(body.slice(12)), 60);
    });
    for (const pool of [false, true]) {
      const c = newCase(`split-${pool ? 'pool' : 'bare'}`, {});
      if (pool) {
        const doc = JSON.parse(readFileSync(c.file, 'utf8'));
        doc.profiles.acme.accountPool = { enabled: true };
        writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
      }
      setRoute(c, { model: 'acme-small' });
      const port = await startGateway(c, fake.url);
      const answer = await post(port, JSON.stringify(text('split')), `sess-split-${pool}`);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text).model).toBe(VIRTUAL);
    }
  });

  it('(f) a 4xx answer to a routed request, its body in two parts with a gap, stays 4xx with its body', async () => {
    const body = '{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}';
    const fake = await fakeProvider((record, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.flushHeaders();
      res.write(body.slice(0, 20));
      setTimeout(() => res.end(body.slice(20)), 60);
    });
    const c = newCase('split-4xx', {});
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, fake.url);
    const answer = await post(port, JSON.stringify(text('bad')), 'sess-split-4xx');
    expect(answer.status).toBe(400);
    expect(answer.text).toBe(body);
  });

  it('(a) a router profile without models.haiku routes: the haiku tier takes the sonnet id', async () => {
    const fake = await fakeProvider();
    const c = newCase('nohaiku', {}, { opus: MODELS.opus, sonnet: MODELS.sonnet, default: 'sonnet' });
    setRoute(c, { model: 'acme-large' });
    const port = await startGateway(c, fake.url);
    expect((await post(port, JSON.stringify(text('hi')))).status).toBe(200);
    expect(routeLog(c)[0].models).toEqual({ opus: 'acme-large', sonnet: 'acme-large', haiku: 'acme-large' });
  });

  it('(b) a routed request asks the provider for an uncompressed answer', async () => {
    const fake = await fakeProvider();
    const c = newCase('identity', {});
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, fake.url);
    expect((await post(port, JSON.stringify(text('hi')))).status).toBe(200);
    expect(fake.seen[0].headers['accept-encoding']).toBe('identity');
  });

  it('(c) a session state file older than the state TTL is deleted when the gateway starts; a fresh one stays', async () => {
    const fake = await fakeProvider();
    const c = newCase('prune', {});
    setRoute(c, { model: 'acme-small' });
    let port = await startGateway(c, fake.url);
    expect((await post(port, JSON.stringify(text('a')), 'sess-old')).status).toBe(200);
    expect((await post(port, JSON.stringify(text('b')), 'sess-new')).status).toBe(200);
    const old = join(c.stateDir, 'route', 'sess-old.json');
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600_000);
    utimesSync(old, eightDaysAgo, eightDaysAgo);
    await run(['stop', '--state-dir', c.stateDir], c.env);
    port = await startGateway(c, fake.url);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(c.stateDir, 'route', 'sess-new.json'))).toBe(true);
  });

  it('(c) the route journal moves to one previous file when it passes its size cap', async () => {
    const fake = await fakeProvider();
    const c = newCase('journal', {});
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, fake.url);
    expect((await post(port, JSON.stringify(text('one')), 'sess-j')).status).toBe(200);
    const file = join(c.stateDir, 'route', 'journal.jsonl');
    writeFileSync(file, `${'x'.repeat(1023)}\n`.repeat(9 * 1024));
    expect((await post(port, JSON.stringify(text('two')), 'sess-j')).status).toBe(200);
    expect(statSync(`${file}.1`).size).toBeGreaterThan(8 * 1024 * 1024);
    expect(journal(c)).toHaveLength(1);
  });

  it('(a) OMC_PROVIDER_ROUTER=1 applies to the main profile only: a fallback profile without a router still starts', async () => {
    const c = newCase('fallback-env', { enabled: false });
    const doc = JSON.parse(readFileSync(c.file, 'utf8'));
    doc.profiles.acme.accountPool = { enabled: true, fallbackProfile: 'backup' };
    doc.profiles.backup = {
      baseUrl: 'https://llm.acme.example/v1',
      accounts: [{ id: 'gamma', label: 'gamma', type: 'api-key', key: { file: join(c.dir, 'fake.key') } }],
      models: MODELS,
      stateDir: join(c.dir, 'state-backup'),
      accountPool: { enabled: true },
    };
    writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    c.env = { ...c.env, OMC_PROVIDER_ROUTER: '1' };
    const started = await run(['start', '--profile', 'acme', '--state-dir', c.stateDir, '--port', '0', '--client-token', 'none'], c.env);
    expect(started.code, started.err).toBe(0);
    gateways.push(async () => { await run(['stop', '--state-dir', c.stateDir], c.env); });
  });

  it('(a) a fallback profile with broken content: start warns and starts without the fallback route; a fallback name the file does not define is exit 2', async () => {
    const c = newCase('fallback-broken', { enabled: false });
    const doc = JSON.parse(readFileSync(c.file, 'utf8'));
    doc.profiles.acme.accountPool = { enabled: true, fallbackProfile: 'backup' };
    doc.profiles.backup = {
      baseUrl: 'https://llm.acme.example/v1',
      accounts: [{ id: 'gamma', label: 'gamma', type: 'api-key', key: { file: join(c.dir, 'fake.key') } }],
      models: { ...MODELS, sonnet: { id: 'resp-model', wireApi: 'bogus' } },
      stateDir: join(c.dir, 'state-backup'),
      accountPool: { enabled: true },
    };
    writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const args = ['start', '--profile', 'acme', '--state-dir', c.stateDir, '--port', '0', '--client-token', 'none'];
    const started = await run(args, c.env);
    expect(started.code, started.err).toBe(0);
    expect(started.err).toContain('the fallback profile backup is not used');
    gateways.push(async () => { await run(['stop', '--state-dir', c.stateDir], c.env); });

    doc.profiles.acme.accountPool = { enabled: true, fallbackProfile: 'nobody' };
    writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const refused = await run(args, c.env);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('accountPool.fallbackProfile');
  });

  it('(a) router.enabled false leaves a virtual model id unchanged; OMC_PROVIDER_ROUTER=1 turns the router on for one run', async () => {
    const fake = await fakeProvider();
    const body = `{"model":"${VIRTUAL}","messages":[{"role":"user","content":"hi"}]}`;
    const off = newCase('disabled', { enabled: false });
    setRoute(off, { model: 'acme-small' });
    const offPort = await startGateway(off, fake.url);
    expect((await post(offPort, body)).status).toBe(200);
    expect(fake.seen[0].body).toBe(body);
    expect(routeLog(off)).toHaveLength(0);

    const on = newCase('env-switch', { enabled: false });
    setRoute(on, { model: 'acme-small' });
    on.env = { ...on.env, OMC_PROVIDER_ROUTER: '1' };
    const onPort = await startGateway(on, fake.url);
    expect((await post(onPort, body)).status).toBe(200);
    expect(fake.seen[1].body).toBe(body.replace(`"${VIRTUAL}"`, '"acme-small"'));
    expect(routeLog(on)).toHaveLength(1);
  });

  it('(f) count_tokens with a virtual model id names the default tier model without asking the module; any other model reaches the provider unchanged', async () => {
    const fake = await fakeProvider();
    const c = newCase('paths', {});
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, fake.url);
    const virtual = JSON.stringify(text('count'));
    expect((await post(port, virtual, 'sess-p', '/v1/messages/count_tokens')).status).toBe(200);
    expect(fake.seen.at(-1).url).toBe('/v1/messages/count_tokens');
    expect(JSON.parse(fake.seen.at(-1).body).model).toBe(MODELS.sonnet.id);
    const other = JSON.stringify({ model: 'acme-large', max_tokens: 16, messages: [{ role: 'user', content: 'x' }] });
    expect((await post(port, other, 'sess-p')).status).toBe(200);
    expect(fake.seen.at(-1).body).toBe(other);
    expect(routeLog(c)).toHaveLength(0);
    const health = await new Promise((done, fail) => {
      http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
      }).on('error', fail);
    });
    // The count_tokens request is one route; the other model is not.
    expect(JSON.parse(health).routes).toBe(1);
  });

  it('(f) a CRLF stream names the virtual model id in its first event, and a stream that ends before its first blank line is rewritten too', async () => {
    const crlf = await fakeProvider((record, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\r\ndata: {"type":"message_start","message":{"id":"m1","model":"acme-small","content":[]}}\r\n\r\n');
      res.end('event: content_block_delta\r\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\r\n\r\n');
    });
    const crlfCase = newCase('answers-crlf', {});
    setRoute(crlfCase, { model: 'acme-small' });
    const crlfPort = await startGateway(crlfCase, crlf.url);
    const answer = await post(crlfPort, JSON.stringify(text('crlf')), 'sess-crlf');
    expect(answer.text.startsWith('event: message_start\r\ndata: {"type":"message_start","message":{"id":"m1","model":"omc-auto","content":[]}}\r\n\r\n')).toBe(true);
    expect(answer.text).toContain('"text":"hi"');

    const open = await fakeProvider((record, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('event: message_start\ndata: {"type":"message_start","message":{"id":"m2","model":"acme-small","content":[]}}\n');
    });
    const openCase = newCase('answers-open', {});
    setRoute(openCase, { model: 'acme-small' });
    const openPort = await startGateway(openCase, open.url);
    const unterminated = await post(openPort, JSON.stringify(text('open')), 'sess-open');
    expect(unterminated.text).toBe('event: message_start\ndata: {"type":"message_start","message":{"id":"m2","model":"omc-auto","content":[]}}\n');
  });

  it('(f) a routed stream keeps a correct Content-Length when the rewrite changes its length, shorter or longer', async () => {
    for (const [name, model] of [['shorter', 'acme-small'], ['longer', 'x']]) {
      const body = `event: message_start\ndata: {"type":"message_start","message":{"id":"m3","model":"${model}","content":[]}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n`;
      const fixed = await fakeProvider((record, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'content-length': String(Buffer.byteLength(body)) });
        res.end(body);
      });
      const c = newCase(`length-${name}`, {});
      setRoute(c, { model: 'acme-small' });
      const port = await startGateway(c, fixed.url);
      const answer = await post(port, JSON.stringify(text(name)), `sess-len-${name}`);
      expect(answer.status).toBe(200);
      expect(answer.text).toBe(body.replace(`"model":"${model}"`, '"model":"omc-auto"'));
    }
  });

  it('(f) a gzip event stream that opens with a ping is decoded and streamed, its first event names the virtual model id, and its encoding and length headers are dropped', async () => {
    const body = 'event: ping\ndata: {"type":"ping"}\n\nevent: message_start\ndata: {"type":"message_start","message":{"id":"m6","model":"acme-small","content":[]}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n';
    const gzipped = await fakeProvider((record, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
      res.end(zlib.gzipSync(body));
    });
    const c = newCase('gzip-sse', {});
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, gzipped.url);
    const answer = await post(port, JSON.stringify(text('gzip')), 'sess-gzip');
    expect(answer.status).toBe(200);
    expect(answer.headers['content-encoding']).toBeUndefined();
    expect(answer.headers['content-length']).toBeUndefined();
    expect(answer.text).toBe(body.replace('"model":"acme-small"', `"model":"${VIRTUAL}"`));
  });

  it('(f) a deflate event stream is streamed in full whether or not it carries the zlib header: its first event names the virtual model id', async () => {
    const body = 'event: ping\ndata: {"type":"ping"}\n\nevent: message_start\ndata: {"type":"message_start","message":{"id":"m6d","model":"acme-small","content":[]}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n';
    for (const [name, encoded] of [['raw', zlib.deflateRawSync(body)], ['zlib', zlib.deflateSync(body)]]) {
      const deflated = await fakeProvider((record, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'deflate' });
        res.end(encoded);
      });
      const c = newCase(`deflate-${name}`, {});
      setRoute(c, { model: 'acme-small' });
      const port = await startGateway(c, deflated.url);
      const answer = await post(port, JSON.stringify(text(name)), `sess-deflate-${name}`);
      expect(answer.status).toBe(200);
      expect(answer.headers['content-encoding']).toBeUndefined();
      expect(answer.text).toBe(body.replace('"model":"acme-small"', `"model":"${VIRTUAL}"`));
    }
  });

  it('(f) an event stream whose media type is not lower case is streamed and rewritten like the others: a ping does not hide the model', async () => {
    const body = 'event: ping\ndata: {"type":"ping"}\n\nevent: message_start\ndata: {"type":"message_start","message":{"id":"m7","model":"acme-small","content":[]}}\n\n';
    const mixed = await fakeProvider((record, res) => {
      res.writeHead(200, { 'content-type': 'Text/Event-Stream; charset=utf-8', 'content-length': String(Buffer.byteLength(body)) });
      res.end(body);
    });
    const c = newCase('mixed-case-sse', {});
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, mixed.url);
    const answer = await post(port, JSON.stringify(text('mixed')), 'sess-mixed');
    expect(answer.status).toBe(200);
    expect(answer.headers['content-length']).toBeUndefined();
    expect(answer.text).toBe(body.replace('"model":"acme-small"', `"model":"${VIRTUAL}"`));
  });

  it('(f) a compressed event stream longer than the body limit is streamed in full, not refused with 502', async () => {
    const big = randomBytes(48 * 1024).toString('base64');
    const body = `event: message_start\ndata: {"type":"message_start","message":{"id":"m8","model":"acme-small","content":[]}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${big}"}}\n\n`;
    const gzipped = await fakeProvider((record, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
      res.end(zlib.gzipSync(body));
    });
    const c = newCase('long-sse', {});
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, gzipped.url, ['--max-body-bytes', '1024']);
    const answer = await post(port, JSON.stringify(text('long')), 'sess-long');
    expect(answer.status).toBe(200);
    expect(answer.text).toBe(body.replace('"model":"acme-small"', `"model":"${VIRTUAL}"`));
  });

  it('(f) a routed request that falls back to a translated profile names the virtual model id in the answer', async () => {
    const main = await fakeProvider((record, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '251000' });
      res.end('{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}');
    });
    const backup = await fakeProvider((record, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', model: 'gpt-5', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } }));
    });
    const c = newCase('fallback-xlate', {});
    const doc = JSON.parse(readFileSync(c.file, 'utf8'));
    doc.profiles.acme.accountPool = { enabled: true, fallbackProfile: 'backup' };
    const translated = { wireApi: 'chat-completions' };
    doc.profiles.backup = {
      baseUrl: `${backup.url}/v1`,
      accounts: [{ id: 'gamma', label: 'gamma', type: 'api-key', key: { file: fakeKeyFile(join(c.dir, 'backup-key'), 'FAKE-KEY-GAMMA-0003') } }],
      models: { opus: { id: 'gpt-5', ...translated }, sonnet: { id: 'gpt-5', ...translated }, haiku: { id: 'gpt-mini', ...translated }, default: 'sonnet' },
      stateDir: join(c.dir, 'state-backup'),
      accountPool: { enabled: true },
    };
    writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, main.url);
    const answer = await post(port, JSON.stringify(text('fallback')), 'sess-fb');
    expect(answer.status).toBe(200);
    expect(backup.seen).toHaveLength(1);
    expect(backup.seen[0].url).toBe('/v1/chat/completions');
    expect(JSON.parse(answer.text).model).toBe(VIRTUAL);
  });

  // fallbackRoute.models: the main profile has router.visionModel and reads images itself (its haiku tier has vision true), so the
  // image turn runs no bridge there. The fallback profile has no router.visionModel; its vision agent (extraModels.see) reaches the
  // fallback route only through the main switch (routeModels bridgeOn). The agent is an Anthropic model, so the request goes to the
  // fallback on /v1/messages unchanged, while the fallback tiers are translated (chat-completions).
  it('(f) a routed image turn that falls back to a translated profile goes to its vision agent on /v1/messages', async () => {
    const main = await fakeProvider((record, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '251000' });
      res.end('{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}');
    });
    const backup = await fakeProvider((record, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"type":"message","model":"fb-seer","content":[{"type":"text","text":"ok"}]}');
    });
    const c = newCase('fallback-agent', { visionModel: true }, { ...MODELS, haiku: { id: 'acme-small', vision: true } });
    const doc = JSON.parse(readFileSync(c.file, 'utf8'));
    doc.profiles.acme.accountPool = { enabled: true, fallbackProfile: 'backup' };
    const translated = { wireApi: 'chat-completions' };
    doc.profiles.backup = {
      baseUrl: backup.url,
      accounts: [{ id: 'gamma', label: 'gamma', type: 'api-key', key: { file: fakeKeyFile(join(c.dir, 'backup-key'), 'FAKE-KEY-GAMMA-0004') } }],
      models: { opus: { id: 'gpt-5', ...translated }, sonnet: { id: 'gpt-5', ...translated }, haiku: { id: 'gpt-mini', ...translated }, default: 'sonnet' },
      extraModels: { see: { id: 'fb-seer', wireApi: 'anthropic', vision: true, agent: true } },
      stateDir: join(c.dir, 'state-backup'),
      accountPool: { enabled: true },
    };
    writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, main.url);
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } };
    const request = { model: VIRTUAL, max_tokens: 16, tools: [{ name: 'Read', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, image] }] };
    const answer = await post(port, request, 'sess-agent');
    expect(answer.status).toBe(200);
    expect(backup.seen).toHaveLength(1);
    expect(backup.seen[0].url).toBe('/v1/messages');
    const sent = JSON.parse(backup.seen[0].body);
    expect(sent.model).toBe('fb-seer');
    expect(sent.messages[0].content[1]).toEqual(image);
  });

  // count_tokens guard with fallbackAgents (provider-proxy): the main profile has Anthropic tiers and the vision switch on, the
  // fallback profile has Anthropic tiers and the given extra models. Only the fallback decides the guard.
  async function fallbackCountCase(name, extraModels) {
    const main = await fakeProvider((record, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"input_tokens":7}');
    });
    const backup = await fakeProvider();
    const c = newCase(name, { visionModel: true });
    const doc = JSON.parse(readFileSync(c.file, 'utf8'));
    doc.profiles.acme.accountPool = { enabled: true, fallbackProfile: 'backup' };
    doc.profiles.backup = {
      baseUrl: `${backup.url}/v1`,
      accounts: [{ id: 'gamma', label: 'gamma', type: 'api-key', key: { file: fakeKeyFile(join(c.dir, 'backup-key'), 'FAKE-KEY-GAMMA-0005') } }],
      models: MODELS,
      extraModels,
      stateDir: join(c.dir, 'state-backup'),
      accountPool: { enabled: true },
    };
    writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    setRoute(c, { model: 'acme-small' });
    const port = await startGateway(c, main.url);
    return { main, backup, port };
  }
  const countTokens = { model: VIRTUAL, messages: [{ role: 'user', content: 'count' }] };

  it('(f) count_tokens is 404 when the fallback vision agent is a translated model, with Anthropic tiers', async () => {
    const { main, backup, port } = await fallbackCountCase('ct-agent', { see: { id: 'fb-seer', wireApi: 'chat-completions', vision: true, agent: true } });
    const answer = await post(port, countTokens, 'sess-ct-agent', '/v1/messages/count_tokens');
    expect(answer.status).toBe(404);
    expect(main.seen).toHaveLength(0);
    expect(backup.seen).toHaveLength(0);
  });

  it('(f) count_tokens reaches the main provider when the fallback has only a translated extra model without an agent', async () => {
    const { main, backup, port } = await fallbackCountCase('ct-plain', { plain: { id: 'fb-plain', wireApi: 'chat-completions' } });
    const answer = await post(port, countTokens, 'sess-ct-plain', '/v1/messages/count_tokens');
    expect(answer.status).toBe(200);
    expect(main.seen).toHaveLength(1);
    expect(main.seen[0].url).toBe('/v1/messages/count_tokens');
    expect(backup.seen).toHaveLength(0);
  });

  // The client's tool conversation: a system prompt, a tool call and its result. Its model is the main profile's model id.
  const toolConversation = (model) => ({
    model,
    max_tokens: 16,
    system: 'be terse',
    tools: [{ name: 'Read', description: 'read a file', input_schema: { type: 'object', properties: {} } }],
    messages: [
      { role: 'user', content: 'read it' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body' }] },
    ],
  });

  // A pool case: the profile acme (main wire mainWire) answers 429 with a reset, so its one account is benched and the request goes to the
  // fallback profile backup (wire fallbackWire: anthropic or chat-completions), which answers 200. Resolves the request the fallback got.
  async function fallbackRequest(name, mainWire, fallbackWire) {
    const main = await fakeProvider((record, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '251000' });
      res.end('{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}');
    });
    const backup = await fakeProvider((record, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(fallbackWire === 'anthropic'
        ? '{"type":"message","model":"claude-large","content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}'
        : JSON.stringify({ id: 'c1', object: 'chat.completion', model: 'claude-large', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } }));
    });
    const tier = (id) => (fallbackWire === 'anthropic' ? { id } : { id, wireApi: fallbackWire });
    const mainTier = { id: 'gpt-5', wireApi: mainWire };
    const c = newCase(name, undefined, { opus: mainTier, sonnet: mainTier, haiku: { id: 'gpt-mini', wireApi: mainWire }, default: 'sonnet' });
    const doc = JSON.parse(readFileSync(c.file, 'utf8'));
    doc.profiles.acme.accountPool = { enabled: true, fallbackProfile: 'backup' };
    doc.profiles.backup = {
      // The anthropic path is basePath + /v1/messages, the translated one basePath + /chat/completions, so only the latter takes /v1.
      baseUrl: fallbackWire === 'anthropic' ? backup.url : `${backup.url}/v1`,
      accounts: [{ id: 'gamma', label: 'gamma', type: 'api-key', key: { file: fakeKeyFile(join(c.dir, 'backup-key'), 'FAKE-KEY-GAMMA-0003') } }],
      models: { opus: tier('claude-large'), sonnet: tier('claude-large'), haiku: tier('claude-small'), default: 'sonnet' },
      stateDir: join(c.dir, 'state-backup'),
      accountPool: { enabled: true },
    };
    writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const port = await startGateway(c, main.url);
    const answer = await post(port, JSON.stringify(toolConversation('gpt-5')), `sess-${name}`);
    expect(answer.status).toBe(200);
    expect(backup.seen).toHaveLength(1);
    return backup.seen[0];
  }

  for (const mainWire of ['chat-completions', 'responses']) {
    it(`(g) a ${mainWire} main that falls back to an anthropic profile sends the client body: model mapped, system, tools and tool_result kept`, async () => {
      const got = await fallbackRequest(`fb-anthropic-${mainWire}`, mainWire, 'anthropic');
      expect(got.url).toBe('/v1/messages');
      const doc = JSON.parse(got.body);
      expect(doc.model).toBe('claude-large');
      expect(doc.system).toBe('be terse');
      expect(doc.tools[0].name).toBe('Read');
      expect(doc.messages).toHaveLength(3);
      expect(doc.messages[1].content[0]).toMatchObject({ type: 'tool_use', name: 'Read' });
      expect(doc.messages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_1' });
    });

    it(`(g) a ${mainWire} main that falls back to a chat-completions profile translates the client body: system, tool call and tool result kept`, async () => {
      const got = await fallbackRequest(`fb-chat-${mainWire}`, mainWire, 'chat-completions');
      expect(got.url).toBe('/v1/chat/completions');
      const doc = JSON.parse(got.body);
      expect(JSON.stringify(doc.messages.find((message) => message.role === 'system'))).toContain('be terse');
      const call = doc.messages.find((message) => Array.isArray(message.tool_calls));
      expect(call.tool_calls[0].function.name).toBe('Read');
      const result = doc.messages.find((message) => message.role === 'tool');
      expect(result.tool_call_id).toBe(call.tool_calls[0].id);
      expect(JSON.stringify(result)).toContain('file body');
      expect(doc.tools[0].function.name).toBe('Read');
    });
  }

  // Feeds the chunks of a provider stream to the first-event rewriter and resolves the bytes it passes on.
  function rewriteChunks(model, chunks) {
    const { FirstEventRewriter } = createRequire(import.meta.url)('../../../scripts/provider/lib/router.cjs');
    return new Promise((done, fail) => {
      const rewriter = new FirstEventRewriter(model);
      const parts = [];
      rewriter.on('data', (part) => parts.push(part));
      rewriter.on('end', () => done(Buffer.concat(parts).toString('utf8')));
      rewriter.on('error', fail);
      for (const chunk of chunks) rewriter.write(chunk);
      rewriter.end();
    });
  }

  it('(f) a stream cut inside a multi-byte character passes every byte on, and its first event names the virtual model id', async () => {
    const event = 'event: message_start\ndata: {"type":"message_start","message":{"id":"m4","model":"acme-small","content":[]}}\n\n';
    const delta = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"zażółć"}}\n\n';
    const whole = Buffer.from(event + delta, 'utf8');
    const cut = whole.indexOf(Buffer.from('ż')) + 1;
    const out = await rewriteChunks(VIRTUAL, [whole.subarray(0, cut), whole.subarray(cut)]);
    expect(out).toBe(event.replace('acme-small', VIRTUAL) + delta);
  });

  it('(f) a comment and a ping before message_start are passed on, and a data line without a space still gets the virtual model id', async () => {
    const lead = ': keep-alive\n\nevent: ping\ndata: {"type":"ping"}\n\n';
    const start = 'event: message_start\ndata:{"type":"message_start","message":{"id":"m5","model":"acme-small","content":[]}}\n\n';
    const out = await rewriteChunks(VIRTUAL, [Buffer.from(lead + start, 'utf8')]);
    expect(out).toBe(`${lead}event: message_start\ndata: {"type":"message_start","message":{"id":"m5","model":"${VIRTUAL}","content":[]}}\n\n`);
  });

  it('(c) the route state is kept per session and agent: a subagent does not change the previous model of the main thread', async () => {
    const { createRouter } = createRequire(import.meta.url)('../../../scripts/provider/lib/router.cjs');
    const dir = makeTmp('provider-router-agent-');
    try {
      const seen = [];
      const mod = { route: async (request) => { seen.push(request); return { model: request.agentId === null ? 'acme-large' : 'acme-small' }; } };
      const r = createRouter({ stateDir: join(dir.dir, 'state'), mod, virtualModels: [VIRTUAL], timeoutMs: 1000, models: MODELS, logger: { line: () => {} } });
      const conversation = (messages) => Buffer.from(JSON.stringify({ model: VIRTUAL, max_tokens: 16, tools: [{ name: 'Read', input_schema: { type: 'object' } }], messages }));
      const first = [{ role: 'user', content: 'first' }];
      const continued = [...first, { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }];
      await r.route(conversation(first), { method: 'POST', pathOnly: '/v1/messages', session: 'sess-a' });
      await r.route(conversation([{ role: 'user', content: 'sub task' }]), { method: 'POST', pathOnly: '/v1/messages', session: 'sess-a', agentId: 'agent-x' });
      await r.route(conversation(continued), { method: 'POST', pathOnly: '/v1/messages', session: 'sess-a' });
      expect(seen.map((request) => request.previous)).toEqual([null, null, 'acme-large']);
      expect(seen[2].reason).toBe('continuation');
    } finally {
      dir.cleanup();
    }
  });

  // The method check of the router: only a POST to the messages path is routed (the gateway case is covered by the unit below).
  it('(f) the router routes a POST and passes a GET with a virtual model id in its body without calling the module', async () => {
    const dir = makeTmp('provider-router-method-');
    try {
      let calls = 0;
      const mod = { route: async () => { calls += 1; return { model: 'acme-small' }; } };
      const router = createRequire(import.meta.url)('../../../scripts/provider/lib/router.cjs');
      const r = router.createRouter({
        stateDir: join(dir.dir, 'state'), mod, virtualModels: [VIRTUAL], timeoutMs: 1000, models: MODELS, logger: { line: () => {} },
      });
      const body = Buffer.from(JSON.stringify({ model: VIRTUAL, max_tokens: 16, tools: [{ name: 'Read', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: 'get' }] }));
      expect(await r.route(body, { method: 'GET', pathOnly: '/v1/messages', session: 'sess-get' })).toBeNull();
      expect(calls).toBe(0);
      expect(await r.route(body, { method: 'POST', pathOnly: '/v1/messages', session: 'sess-get' })).not.toBeNull();
      expect(calls).toBe(1);
    } finally {
      dir.cleanup();
    }
  });

  it('(c) a state file left half-written by a stopped gateway is deleted when the gateway starts', async () => {
    const fake = await fakeProvider();
    const c = newCase('prune-tmp', {});
    setRoute(c, { model: 'acme-small' });
    let port = await startGateway(c, fake.url);
    expect((await post(port, JSON.stringify(text('a')), 'sess-live')).status).toBe(200);
    const orphan = join(c.stateDir, 'route', 'sess-gone.json.4242.tmp');
    writeFileSync(orphan, '{"at":1');
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600_000);
    utimesSync(orphan, eightDaysAgo, eightDaysAgo);
    await run(['stop', '--state-dir', c.stateDir], c.env);
    port = await startGateway(c, fake.url);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(join(c.stateDir, 'route', 'sess-live.json'))).toBe(true);
  });
});
