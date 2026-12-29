/* global process, Buffer, setTimeout, clearTimeout */
// Gateway with an account pool (profile accountPool.enabled). Each case starts a real detached server on port 0 whose
// upstream is a fake provider on 127.0.0.1. The fake recognizes the account by the key the gateway sends. Account
// ids are "alpha" and "beta"; the keys live in key files and never on a command line.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { makeTmp, waitProcessGone } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const LIB = fileURLToPath(new URL('../../../scripts/provider/lib/', import.meta.url));
const accounts = require(join(LIB, 'accounts.cjs'));
const { writeAgentRole } = require(join(LIB, 'agent-role.cjs'));
const { loadProfile } = require(join(LIB, 'profile.cjs'));
const SCRIPT = fileURLToPath(new URL('../../../scripts/provider/provider-proxy.mjs', import.meta.url));
const ACCOUNTS_CLI = fileURLToPath(new URL('../../../scripts/provider/provider-accounts.cjs', import.meta.url));

const HOUR = 3600_000;
const KEYS = { alpha: 'FAKE-KEY-ALPHA-0001', beta: 'FAKE-KEY-BETA-0002', gamma: 'FAKE-KEY-GAMMA-0003' };
const OK = { status: 200, body: '{"ok":true}' };
const RATE_LIMIT = (retryAfter) => ({ status: 429, headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter }, body: '{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}' });

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function waitFor(check, ms = 5000, step = 20) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = check();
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
      if (cmdline.includes('_serve') && cmdline.includes('provider-proxy') && cmdline.includes(dir)) found.push({ pid: Number(name), cmdline });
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
  for (const { pid } of found) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch { /* gone */ }
  }
  await Promise.all(found.map(({ pid }) => waitProcessGone(pid, KILL_WAIT_MS)));
}

describe.skipIf(process.platform === 'win32')('gateway account pool', () => {
  let tmp;
  let counter = 0;
  const fakes = [];

  beforeAll(() => {
    tmp = makeTmp('provider-accounts-gw-');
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

  // Fake provider. answer(record) returns a response step, or 'hold' to keep the response open until releaseHeld().
  function makeFake() {
    const fake = { seen: [], held: [], answer: () => OK };
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const auth = String(req.headers.authorization ?? '');
        const account = Object.keys(KEYS).find((id) => auth === `Bearer ${KEYS[id]}`) ?? 'unknown';
        const record = {
          account,
          url: req.url,
          session: req.headers['x-claude-code-session-id'] ?? null,
          agent: req.headers['x-claude-code-agent-id'] ?? null,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        fake.seen.push(record);
        const step = fake.answer(record);
        if (step === 'hold') {
          fake.held.push(res);
          return;
        }
        if (step.broken) {
          // A 200 whose stream breaks after its first bytes.
          res.writeHead(step.status, { 'content-type': 'application/json' });
          res.write(step.body);
          setTimeout(() => res.destroy(), 20);
          return;
        }
        if (step.open) {
          // Headers and the first bytes of an answer; the body stays open until the test or the client ends it.
          res.writeHead(step.status, { 'content-type': 'application/json' });
          res.write(step.body);
          return;
        }
        res.writeHead(step.status, { 'content-type': 'application/json', ...(step.headers ?? {}) });
        res.end(step.body);
      });
    });
    fake.releaseHeld = (step) => {
      for (const res of fake.held.splice(0)) {
        res.writeHead(step.status, { 'content-type': 'application/json' });
        res.end(step.body);
      }
    };
    fake.count = (id) => fake.seen.filter((r) => r.account === id).length;
    return new Promise((done) => {
      server.listen(0, '127.0.0.1', () => {
        fake.url = `http://127.0.0.1:${server.address().port}`;
        fake.close = () => new Promise((closed) => { server.closeAllConnections(); server.close(() => closed()); });
        fakes.push(fake);
        done(fake);
      });
    });
  }

  // A case directory with key files, a profile whose pool is switched on, and the environment that finds the profile.
  function newCase(fake, name, accountIds = ['alpha', 'beta'], accountPool = {}) {
    counter++;
    const dir = join(tmp.dir, `${name}-${counter}`);
    mkdirSync(join(dir, 'home'), { recursive: true, mode: 0o700 });
    const c = { dir, stateDir: join(dir, 'state'), proxyDir: join(dir, 'state', 'proxy'), accountsDir: join(dir, 'state', 'accounts') };
    c.keyFile = (id) => {
      const file = join(dir, `key-${id}`);
      writeFileSync(file, `${KEYS[id]}\n`, { mode: 0o600 });
      return file;
    };
    c.writeProfile = (ids = accountIds, pool = accountPool) => {
      const file = join(dir, 'providers.jsonc');
      const doc = {
        defaultProfile: 'acme',
        profiles: {
          acme: {
            baseUrl: fake.url,
            shimNames: [],
            stateDir: c.stateDir,
            models: { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' },
            accounts: ids.map((id) => ({ id, label: `${id} label`, type: 'api-key', key: { file: c.keyFile(id) }, ...(c.roles[id] ? { roles: c.roles[id] } : {}) })),
            accountPool: { enabled: true, ...pool },
          },
        },
      };
      writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
      return file;
    };
    c.roles = {};
    c.writeProfile();
    c.env = { PATH: process.env.PATH, HOME: join(dir, 'home'), OMC_PROVIDER_PROFILES_FILE: join(dir, 'providers.jsonc') };
    return c;
  }

  // Control command, asynchronous so the fake provider in this process keeps answering.
  function run(c, args) {
    return new Promise((done) => {
      const child = spawn(process.execPath, [SCRIPT, ...args], { env: c.env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 40000);
      child.on('close', (code) => {
        clearTimeout(timer);
        done({ code, out, err });
      });
    });
  }

  const start = (c) => run(c, ['start', '--profile', 'acme', '--port', '0', '--client-token', 'none', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20']);
  const proxyPort = (c) => Number(readFileSync(join(c.proxyDir, 'proxy.port'), 'utf8'));
  const journal = (c) => {
    const file = join(c.accountsDir, 'journal.jsonl');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  };
  const benchRows = (c, reason) => journal(c).filter((row) => row.reason === reason);

  // Client request through the gateway.
  function call(c, { method = 'POST', path = '/v1/messages', session = 'sess-1', agent = null, headers = {}, body = null } = {}) {
    return new Promise((done) => {
      const all = {
        authorization: 'Bearer client-placeholder',
        ...(session === null ? {} : { 'x-claude-code-session-id': session }),
        ...(agent === null ? {} : { 'x-claude-code-agent-id': agent }),
        ...headers,
      };
      for (const name of Object.keys(all)) if (all[name] === undefined) delete all[name];
      const req = http.request({ host: '127.0.0.1', port: proxyPort(c), method, path, headers: all }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => done({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', (error) => done({ error: error.code ?? 'error' }));
      req.end(method === 'HEAD' ? undefined : body ?? '{"model":"acme-large","messages":[]}');
    });
  }

  it('(1) a 429 with a long retry-after benches the account; the held request goes to the other account, the client gets 200; 13 parallel requests of one session then stay on the free account', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'phases');
    fake.answer = (r) => (r.account === 'alpha' ? RATE_LIMIT('251000') : OK);
    expect((await start(c)).code).toBe(0);

    const first = await call(c, { agent: 'g0' });
    expect(first.status).toBe(200);
    expect(fake.seen.map((r) => r.account)).toEqual(['alpha', 'beta']);
    const rows = benchRows(c, 'retry_after');
    expect(rows).toHaveLength(1);
    expect(rows[0].from).toBe('alpha');
    expect(Math.abs(rows[0].reset - (Date.now() + 251000 * 1000))).toBeLessThan(60000);

    fake.answer = (r) => (r.account === 'beta' ? 'hold' : OK);
    const parallel = Array.from({ length: 13 }, (_, i) => call(c, { agent: `g${i + 1}` }));
    expect(await waitFor(() => fake.held.length === 13)).toBeTruthy();
    fake.releaseHeld(OK);
    const results = await Promise.all(parallel);
    expect(results.map((r) => r.status)).toEqual(Array(13).fill(200));
    expect(fake.count('alpha')).toBe(1);
  });

  it('(2) cold start: 13 parallel requests on an empty state all get 200; the first account is called at most 13 times and records one bench', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'cold');
    fake.answer = (r) => (r.account === 'alpha' ? RATE_LIMIT('251000') : OK);
    expect((await start(c)).code).toBe(0);

    const results = await Promise.all(Array.from({ length: 13 }, (_, i) => call(c, { agent: `g${i}` })));
    expect(results.map((r) => r.status)).toEqual(Array(13).fill(200));
    expect(fake.count('alpha')).toBeLessThanOrEqual(13);
    expect(benchRows(c, 'retry_after')).toHaveLength(1);
  });

  it('(3) a softly pinned session whose account is benched moves to the next account, reason pinned_benched', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'pinned');
    fake.answer = (r) => (r.account === 'alpha' ? RATE_LIMIT('251000') : OK);
    expect((await start(c)).code).toBe(0);
    const profile = loadProfile(c.env).profile;
    accounts.pin(profile, c.env, { session: 'pinned-sess', account: 'alpha' });

    const results = [await call(c, { session: 'pinned-sess' }), ...(await Promise.all(Array.from({ length: 13 }, () => call(c, { session: 'pinned-sess' }))))];
    expect(results.map((r) => r.status)).toEqual(Array(14).fill(200));
    expect(fake.seen.filter((r) => r.account === 'beta')).toHaveLength(14);
    expect(benchRows(c, 'pinned_benched').length).toBeGreaterThanOrEqual(1);
  });

  it('(4) an account that answers 429 without retry-after and without a known text is called at most 3 times, then benched; the client gets 200', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'throttle');
    fake.answer = (r) => (r.account === 'alpha' ? RATE_LIMIT() : OK);
    expect((await start(c)).code).toBe(0);

    const response = await call(c);
    expect(response.status).toBe(200);
    expect(fake.count('alpha')).toBeLessThanOrEqual(3);
    expect(fake.count('alpha')).toBeGreaterThanOrEqual(1);
    expect(benchRows(c, 'throttle_limit')).toHaveLength(1);
  });

  it('(5) 401 on an account: the key is read again and the same account is tried once more, then it is benched with auth_rejected; 402 benches with billing', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'auth');
    fake.answer = (r) => (r.account === 'alpha' ? { status: 401, body: '{"error":"invalid x-api-key"}' } : OK);
    expect((await start(c)).code).toBe(0);
    const unauthorized = await call(c);
    expect(unauthorized.status).toBe(200);
    expect(fake.count('alpha')).toBe(2);
    expect(benchRows(c, 'auth_rejected')).toHaveLength(1);

    const billing = newCase(fake, 'billing');
    fake.seen.length = 0;
    fake.answer = (r) => (r.account === 'alpha' ? { status: 402, body: '{"error":"payment required"}' } : OK);
    expect((await start(billing)).code).toBe(0);
    expect((await call(billing)).status).toBe(200);
    expect(fake.count('alpha')).toBe(1);
    expect(benchRows(billing, 'billing')).toHaveLength(1);
  });

  it('(6) pool exhausted on the test clock: the client gets 429 from the account with the nearest reset, without a provider request; one hour later retry-after is 3600 smaller', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'exhausted');
    fake.answer = (r) => (r.account === 'alpha' ? RATE_LIMIT('251000') : RATE_LIMIT('7200'));
    expect((await start(c)).code).toBe(0);

    const first = await call(c);
    expect(first.status).toBe(429);
    expect(first.headers['retry-after']).toBe('7200');
    expect(first.text).toBe(RATE_LIMIT('7200').body);
    expect(fake.seen).toHaveLength(2);

    const second = await call(c);
    expect(second.status).toBe(429);
    expect(Number(second.headers['retry-after'])).toBeGreaterThan(7190);
    expect(fake.seen).toHaveLength(2);
    expect(statSync(join(c.accountsDir, 'last-quota', 'beta.json')).mode & 0o777).toBe(0o600);

    const resetAt = Date.now() + 7200 * 1000;
    const now = Date.now();
    const { retryAfterSecondsUntil } = await import('../../../scripts/provider/provider-proxy.mjs');
    expect(retryAfterSecondsUntil(resetAt, now) - retryAfterSecondsUntil(resetAt, now + HOUR)).toBe(3600);
  });

  it('(7) no token appears in proxy.log, server.out or the arguments of the _serve process', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'secrets');
    fake.answer = (r) => (r.account === 'alpha' ? RATE_LIMIT('251000') : OK);
    expect((await start(c)).code).toBe(0);
    expect((await call(c)).status).toBe(200);

    const servers = serverProcesses(c.dir);
    expect(servers.length).toBe(1);
    for (const key of Object.values(KEYS)) {
      expect(servers[0].cmdline).not.toContain(key);
      expect(readFileSync(join(c.proxyDir, 'proxy.log'), 'utf8')).not.toContain(key);
      expect(readFileSync(join(c.proxyDir, 'server.out'), 'utf8')).not.toContain(key);
    }
  });

  it('(8) /health without a token exposes no account id or label, and reports the rotation counter', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'health');
    fake.answer = (r) => (r.account === 'alpha' ? RATE_LIMIT('251000') : OK);
    expect((await start(c)).code).toBe(0);
    expect((await call(c)).status).toBe(200);

    const health = await new Promise((done) => {
      http.get({ host: '127.0.0.1', port: proxyPort(c), path: '/health' }, (res) => {
        let text = '';
        res.on('data', (d) => { text += d; });
        res.on('end', () => done(text));
      });
    });
    expect(health).not.toContain('alpha');
    expect(health).not.toContain('beta');
    expect(health).not.toContain('label');
    expect(JSON.parse(health).rotations).toBe(1);
  });

  it('(9) a request without a session id gets the first free account and writes no session entry', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'nosession');
    expect((await start(c)).code).toBe(0);
    expect((await call(c, { method: 'HEAD', path: '/api/hello', session: null })).status).toBe(200);
    expect(fake.seen[0].account).toBe('alpha');
    const state = join(c.accountsDir, 'state.json');
    expect(existsSync(state) ? Object.keys(JSON.parse(readFileSync(state, 'utf8')).sessions) : []).toEqual([]);
  });

  it('(FB) the pool request carries the profile extraBody, extraHeaders and affinity header; a request that moves to the fallback profile carries only the fallback profile values', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'fallback-values');
    fake.answer = (r) => (r.account === 'alpha' ? RATE_LIMIT('7200') : OK);
    const models = (id, small) => ({ opus: { id }, sonnet: { id }, haiku: { id: small }, default: 'sonnet' });
    const doc = {
      defaultProfile: 'acme',
      profiles: {
        acme: {
          baseUrl: fake.url, shimNames: [], stateDir: c.stateDir, models: models('acme-large', 'acme-small'),
          accounts: [{ id: 'alpha', label: 'alpha label', type: 'api-key', key: { file: c.keyFile('alpha') } }],
          accountPool: { enabled: true, fallbackProfile: 'backup' },
          extraHeaders: { 'x-team': 'main' }, extraBody: { top_k: 20 }, sessionAffinityHeader: 'x-main-affinity',
        },
        backup: {
          baseUrl: fake.url, shimNames: [], stateDir: join(c.dir, 'state-backup'), models: models('beta-large', 'beta-small'),
          accounts: [{ id: 'gamma', label: 'gamma label', type: 'api-key', key: { file: c.keyFile('gamma') } }],
          accountPool: { enabled: true },
          extraHeaders: { 'x-team': 'backup' }, extraBody: { min_p: 0.1 }, sessionAffinityHeader: 'x-backup-affinity',
        },
      },
    };
    writeFileSync(join(c.dir, 'providers.jsonc'), `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    expect((await start(c)).code).toBe(0);
    expect((await call(c)).status).toBe(200);

    const pool = fake.seen.find((r) => r.account === 'alpha');
    expect(pool.headers['x-team']).toBe('main');
    expect(pool.headers['x-main-affinity']).toBeDefined();
    expect(JSON.parse(pool.body).top_k).toBe(20);

    const fallback = fake.seen.find((r) => r.account === 'gamma');
    expect(fallback, 'the fallback account got the request').toBeDefined();
    expect(fallback.headers['x-team']).toBe('backup');
    expect(fallback.headers['x-backup-affinity']).toBeDefined();
    expect(fallback.headers['x-main-affinity']).toBeUndefined();
    const sent = JSON.parse(fallback.body);
    expect(sent.model).toBe('beta-large');
    expect(sent.min_p).toBe(0.1);
    expect(sent).not.toHaveProperty('top_k');
  });

  it('(FB-wire) a request that moves to a fallback profile whose models translate goes to its chat-completions route with that profile values only', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'fallback-wire');
    const chatAnswer = JSON.stringify({ id: 'c1', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } });
    fake.answer = (r) => {
      if (r.account === 'alpha') return RATE_LIMIT('7200');
      return r.url === '/chat/completions' ? { status: 200, body: chatAnswer } : OK;
    };
    const models = (id, small) => ({ opus: { id }, sonnet: { id }, haiku: { id: small }, default: 'sonnet' });
    const translated = (id, small) => ({
      opus: { id, wireApi: 'chat-completions' }, sonnet: { id, wireApi: 'chat-completions' }, haiku: { id: small, wireApi: 'chat-completions' }, default: 'sonnet',
    });
    const doc = {
      defaultProfile: 'acme',
      profiles: {
        acme: {
          baseUrl: fake.url, shimNames: [], stateDir: c.stateDir, models: models('acme-large', 'acme-small'),
          accounts: [{ id: 'alpha', label: 'alpha label', type: 'api-key', key: { file: c.keyFile('alpha') } }],
          accountPool: { enabled: true, fallbackProfile: 'backup' },
          extraHeaders: { 'x-team': 'main' }, extraBody: { top_k: 20 }, sessionAffinityHeader: 'x-main-affinity',
        },
        backup: {
          baseUrl: fake.url, shimNames: [], stateDir: join(c.dir, 'state-backup'), models: translated('beta-large', 'beta-small'),
          accounts: [{ id: 'gamma', label: 'gamma label', type: 'api-key', key: { file: c.keyFile('gamma') } }],
          accountPool: { enabled: true },
          extraHeaders: { 'x-team': 'backup' }, extraBody: { min_p: 0.1 }, sessionAffinityHeader: 'x-backup-affinity',
        },
      },
    };
    writeFileSync(join(c.dir, 'providers.jsonc'), `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    expect((await start(c)).code).toBe(0);
    const body = JSON.stringify({ model: 'acme-large', max_tokens: 50, messages: [{ role: 'user', content: 'hi' }] });
    const reply = await call(c, { body });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.text).type).toBe('message');

    const fallback = fake.seen.find((r) => r.account === 'gamma');
    expect(fallback, 'the fallback account got the request').toBeDefined();
    expect(fallback.url).toBe('/chat/completions');
    expect(fallback.headers['x-team']).toBe('backup');
    expect(fallback.headers['x-backup-affinity']).toBeDefined();
    expect(fallback.headers['x-main-affinity']).toBeUndefined();
    const sent = JSON.parse(fallback.body);
    expect(sent.model).toBe('beta-large');
    expect(Array.isArray(sent.messages)).toBe(true);
    expect(sent.min_p).toBe(0.1);
    expect(sent).not.toHaveProperty('top_k');
  });

  it('(10) 5xx: the same account is retried twice, then one attempt on the next account without a bench, then its answer reaches the client', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'infra');
    fake.answer = (r) => (r.account === 'alpha' ? { status: 500, body: '{}' } : OK);
    expect((await start(c)).code).toBe(0);
    expect((await call(c)).status).toBe(200);
    expect(fake.count('alpha')).toBe(3);
    expect(fake.count('beta')).toBe(1);
    expect(journal(c).filter((row) => row.source === 'markFailure' || row.source === 'refuse')).toEqual([]);

    const both = newCase(fake, 'infra-both');
    fake.seen.length = 0;
    fake.answer = (r) => (r.account === 'alpha' ? { status: 500, body: '{}' } : { status: 502, body: '{}' });
    expect((await start(both)).code).toBe(0);
    expect((await call(both)).status).toBe(502);
    expect(fake.count('alpha')).toBe(3);
    expect(fake.count('beta')).toBe(1);
  });

  it('(27) an account whose key Node cannot put on a header is answered once: no retry on it, and the next account serves the request', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'invalid-key');
    writeFileSync(join(c.dir, 'key-alpha'), `${KEYS.alpha}ĉ\n`, { mode: 0o600 });
    expect((await start(c)).code).toBe(0);
    expect((await call(c)).status).toBe(200);
    expect(fake.count('alpha')).toBe(0);
    expect(fake.count('beta')).toBe(1);
    const log = readFileSync(join(c.proxyDir, 'proxy.log'), 'utf8');
    expect(log.split('\n').filter((line) => line.includes('held status=502 account=alpha'))).toHaveLength(1);
  });

  it('(11) 403: the first answers reach the client unchanged; the third one in a row benches the account for 10 minutes with reason forbidden', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'forbidden');
    fake.answer = (r) => (r.account === 'alpha' ? { status: 403, body: '{}' } : OK);
    expect((await start(c)).code).toBe(0);
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await call(c, { session: 'f-sess' })).status);
    expect(statuses).toEqual([403, 403, 403, 200]);
    expect(benchRows(c, 'forbidden')).toHaveLength(1);
  });

  it('(12) start checks every account: one account without a usable key is named by id and start still succeeds; no usable key at all exits 3', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'nokey');
    writeFileSync(join(c.dir, 'key-beta'), '   \n', { mode: 0o600 });
    const partial = await start(c);
    expect(partial.code).toBe(0);
    expect(partial.err).toContain('beta');
    expect(partial.err).not.toContain(KEYS.alpha);

    const none = newCase(fake, 'nokeys');
    writeFileSync(join(none.dir, 'key-alpha'), '', { mode: 0o600 });
    writeFileSync(join(none.dir, 'key-beta'), '', { mode: 0o600 });
    expect((await start(none)).code).toBe(3);
  });

  it('(13) the profile file is reloaded before the next selection: an account removed from the file is no longer called, an added one is', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'reload', ['alpha']);
    expect((await start(c)).code).toBe(0);
    expect((await call(c)).status).toBe(200);
    expect(fake.seen.at(-1).account).toBe('alpha');

    await sleep(20);
    c.writeProfile(['beta']);
    expect((await call(c)).status).toBe(200);
    expect(fake.seen.at(-1).account).toBe('beta');
  });

  // The account command, run as a process next to the live gateway, reaches the gateway without a restart.
  function accountsCli(c, args, extraEnv = {}) {
    const run = spawnSync(process.execPath, [ACCOUNTS_CLI, ...args], { env: { ...c.env, ...extraEnv }, encoding: 'utf8' });
    return { code: run.status, out: run.stdout, err: run.stderr };
  }

  it('(15) with the gateway running: reset clears a bench for the next new session, a pin sends its session to the pinned account, and a removed account gets no request', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'command');
    expect((await start(c)).code).toBe(0);
    const profile = loadProfile(c.env).profile;

    accounts.markFailure(profile, c.env, { session: 'bench-setup', account: 'alpha', reason: 'quota', resetAt: Date.now() + HOUR });
    expect((await call(c, { session: 'cmd-1' })).status).toBe(200);
    expect(fake.seen.at(-1).account).toBe('beta');

    expect(accountsCli(c, ['reset', 'alpha'], { CLAUDE_CODE_SESSION_ID: 'cmd-9' }).code).toBe(0);
    expect((await call(c, { session: 'cmd-2' })).status).toBe(200);
    expect(fake.seen.at(-1).account).toBe('alpha');

    expect(accountsCli(c, ['pin', 'beta'], { CLAUDE_CODE_SESSION_ID: 'cmd-3' }).code).toBe(0);
    expect((await call(c, { session: 'cmd-3' })).status).toBe(200);
    expect(fake.seen.at(-1).account).toBe('beta');

    const seenBeforeRemove = fake.seen.length;
    expect(accountsCli(c, ['remove', 'beta']).code).toBe(0);
    expect((await call(c, { session: 'cmd-3' })).status).toBe(200);
    expect(fake.seen.at(-1).account).toBe('alpha');
    expect(fake.seen.slice(seenBeforeRemove).some((r) => r.account === 'beta')).toBe(false);
  });

  it('(17) subagents go to the account that declares their role: executor on alpha, critic on beta; an agent with no role file, or a role no account declares, takes the session account', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'roles');
    c.roles = { alpha: ['executor'], beta: ['critic'] };
    c.writeProfile();
    writeAgentRole(c.accountsDir, 'sess-1', 'agent-exec', 'executor');
    writeAgentRole(c.accountsDir, 'sess-1', 'agent-critic', 'critic');
    writeAgentRole(c.accountsDir, 'sess-1', 'agent-reviewer', 'reviewer');
    expect((await start(c)).code).toBe(0);
    expect((await call(c, { agent: 'agent-plain' })).status).toBe(200);
    expect((await call(c, { agent: 'agent-exec' })).status).toBe(200);
    expect((await call(c, { agent: 'agent-critic' })).status).toBe(200);
    expect((await call(c, { agent: 'agent-reviewer' })).status).toBe(200);
    expect(fake.seen.map((r) => r.account)).toEqual(['alpha', 'alpha', 'beta', 'alpha']);
  });

  it('(14) the client token may come in x-omc-accounts-token; that header is not sent to the provider', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'token-header');
    expect((await run(c, ['start', '--profile', 'acme', '--port', '0', '--retry-base-delay-ms', '5'])).code).toBe(0);
    const token = readFileSync(join(c.proxyDir, 'client-token'), 'utf8').trim();
    const response = await call(c, { headers: { authorization: undefined, 'x-omc-accounts-token': token } });
    expect(response.status).toBe(200);
    expect(fake.seen[0].headers['x-omc-accounts-token']).toBeUndefined();
  });

  it('(16) a strict pin never moves: with its account benched, 13 parallel requests get the local answer and no provider call; auto unpins and the next request goes to the other account', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'strict');
    expect((await start(c)).code).toBe(0);
    const profile = loadProfile(c.env).profile;
    accounts.pin(profile, c.env, { session: 'strict-1', account: 'alpha', strict: true });
    accounts.markFailure(profile, c.env, { session: 'strict-1', account: 'alpha', reason: 'quota', resetAt: Date.now() + HOUR });
    const results = await Promise.all(Array.from({ length: 13 }, () => call(c, { session: 'strict-1' })));
    expect(results.map((r) => r.status)).toEqual(Array(13).fill(429));
    expect(results[0].text).toContain('pinned to alpha');
    expect(fake.seen).toHaveLength(0);
    expect(journal(c).filter((row) => row.reason === 'pinned_exhausted')).toHaveLength(1);

    expect(accountsCli(c, ['auto', '--session', 'strict-1']).code).toBe(0);
    expect((await call(c, { session: 'strict-1' })).status).toBe(200);
    expect(fake.seen.at(-1).account).toBe('beta');
  });

  // The same profile file with a second profile "backup" as the fallback: its own provider, its own account "gamma".
  function withBackup(c, backupFake, accountId = 'gamma') {
    const file = join(c.dir, 'providers.jsonc');
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.profiles.backup = {
      baseUrl: backupFake.url,
      shimNames: [],
      stateDir: join(c.dir, 'state-backup'),
      models: { opus: { id: 'beta-large' }, sonnet: { id: 'beta-large' }, haiku: { id: 'beta-small' }, default: 'sonnet' },
      accounts: [{ id: accountId, label: `${accountId} label`, type: 'api-key', key: { file: c.keyFile(accountId) } }],
      accountPool: { enabled: true },
    };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    return c;
  }

  const BAD_REQUEST = '{"type":"error","error":{"type":"invalid_request_error","message":"invalid thinking signature"}}';
  const FALLBACK_BODY = ['{', '  "messages": [{"role": "user", "content": "hi"}],', '  "model" : "acme-large",', '  "stream": true,', '  "max_tokens": 16 }'].join('\n');

  it('(18) every account benched: the request goes to the fallback profile with only its model rewritten (the rest of the body is byte-identical); the journal gets one fallback_profile row per session', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'fallback', ['alpha', 'beta'], { fallbackProfile: 'backup' }), backup);
    fake.answer = () => RATE_LIMIT('251000');
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);

    const sent = await call(c, { body: FALLBACK_BODY });
    expect(sent.status).toBe(200);
    expect(fake.seen.map((r) => r.account)).toEqual(['alpha', 'beta']);
    expect(backup.seen).toHaveLength(1);
    expect(backup.seen[0].account).toBe('gamma');
    expect(backup.seen[0].body).toBe(FALLBACK_BODY.replace('"acme-large"', '"beta-large"'));

    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(200);
    expect(backup.seen).toHaveLength(2);
    expect(benchRows(c, 'fallback_profile')).toHaveLength(1);
  });

  it('(22) every account refused by the bridge with 401: the image turn goes to the fallback profile, which describes it; no image reaches the main upstream', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'fallback-image', ['alpha', 'beta'], { fallbackProfile: 'backup' }), backup);
    const file = join(c.dir, 'providers.jsonc');
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.profiles.acme.router = { visionModel: true };
    doc.profiles.acme.extraModels = { v: { id: 'acme-vision', vision: true, agent: false } };
    doc.profiles.backup.extraModels = { v: { id: 'beta-vision', vision: true, agent: false } };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const message = JSON.stringify({ type: 'message', role: 'assistant', model: 'beta-vision', content: [{ type: 'text', text: 'a red square' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
    fake.answer = (record) => (record.body.includes('"model":"acme-vision"') ? { status: 401, body: BAD_REQUEST } : RATE_LIMIT('251000'));
    backup.answer = () => ({ status: 200, body: message });
    expect((await start(c)).code).toBe(0);

    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'FAKE-IMAGE-1' } };
    const answer = await call(c, { body: JSON.stringify({ model: 'acme-large', max_tokens: 16, messages: [{ role: 'user', content: [image, { type: 'text', text: 'what is this?' }] }] }) });
    expect(answer.status).toBe(200);
    const bridged = fake.seen.filter((r) => r.body.includes('"model":"acme-vision"'));
    expect(new Set(bridged.map((r) => r.account))).toEqual(new Set(['alpha', 'beta']));
    expect(fake.seen.every((r) => r.body.includes('"model":"acme-vision"'))).toBe(true);
    expect(backup.seen.find((r) => r.body.includes('"model":"beta-vision"'))).toBeDefined();
    const main = backup.seen.find((r) => r.body.includes('"model":"beta-large"'));
    expect(main.body).toContain('[image 1: a red square]');
    expect(main.body).not.toContain('FAKE-IMAGE-1');
  });

  it('(19) a 400 from the fallback profile reaches the client unchanged', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'fallback-400', ['alpha', 'beta'], { fallbackProfile: 'backup' }), backup);
    fake.answer = () => RATE_LIMIT('251000');
    backup.answer = () => ({ status: 400, body: BAD_REQUEST });
    expect((await start(c)).code).toBe(0);

    const answer = await call(c, { body: FALLBACK_BODY });
    expect(answer.status).toBe(400);
    expect(answer.text).toBe(BAD_REQUEST);
    expect(backup.seen).toHaveLength(1);
  });

  it('(20) a history with a thinking block is not sent to the fallback profile: the client gets the local answer of the pool, and the journal has no fallback row', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'fallback-thinking', ['alpha', 'beta'], { fallbackProfile: 'backup' }), backup);
    fake.answer = () => RATE_LIMIT('251000');
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);

    const thinking = '{"model":"acme-large","messages":[{"role":"assistant","content":[{"type":"thinking","thinking":"t","signature":"FAKE-SIGNATURE"}]},{"role":"user","content":"hi"}]}';
    const answer = await call(c, { body: thinking });
    expect(answer.status).toBe(429);
    expect(answer.text).toBe(RATE_LIMIT('251000').body);
    expect(backup.seen).toHaveLength(0);
    expect(benchRows(c, 'fallback_profile')).toHaveLength(0);
  });

  it('(21) after the first account of the pool is reset, the session goes back to the pool and the fallback profile gets no request', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'fallback-back', ['alpha', 'beta'], { fallbackProfile: 'backup' }), backup);
    fake.answer = () => RATE_LIMIT('251000');
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(200);
    expect(backup.seen).toHaveLength(1);

    accounts.clearBench(loadProfile(c.env).profile, c.env, { account: 'alpha' });
    fake.answer = () => OK;
    const back = await call(c, { body: FALLBACK_BODY });
    expect(back.status).toBe(200);
    expect(fake.seen.at(-1).account).toBe('alpha');
    expect(backup.seen).toHaveLength(1);
  });

  // Reviewer finding: a strict pin answers pinned_exhausted; the request must not move to the fallback profile.
  it('(22) a strict pin with its account benched gets the pin answer and no request reaches the fallback profile, although another account is free', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'strict-fallback', ['alpha', 'beta'], { fallbackProfile: 'backup' }), backup);
    fake.answer = () => OK;
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    const profile = loadProfile(c.env).profile;
    accounts.pin(profile, c.env, { session: 'strict-fb', account: 'alpha', strict: true });
    accounts.markFailure(profile, c.env, { session: 'strict-fb', account: 'alpha', reason: 'quota', resetAt: Date.now() + HOUR });
    const answer = await call(c, { session: 'strict-fb', body: FALLBACK_BODY });
    expect(answer.status).toBe(429);
    expect(answer.text).toContain('pinned to alpha');
    expect(fake.seen).toHaveLength(0);
    expect(backup.seen).toHaveLength(0);
    expect(benchRows(c, 'fallback_profile')).toHaveLength(0);
  });

  // Reviewer finding: OMC_PROVIDER_STATE_DIR in the gateway environment must not give the fallback pool the main pool's state.
  it('(23) with OMC_PROVIDER_STATE_DIR set for the gateway, the fallback pool keeps its own state: the main pool bench does not reach it', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'fallback-state', ['alpha', 'beta'], { fallbackProfile: 'backup' }), backup, 'alpha');
    c.env.OMC_PROVIDER_STATE_DIR = c.stateDir;
    fake.answer = () => RATE_LIMIT('251000');
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    const answer = await call(c, { body: FALLBACK_BODY });
    expect(answer.status).toBe(200);
    expect(backup.seen).toHaveLength(1);
    expect(backup.seen[0].account).toBe('alpha');
    expect(existsSync(join(c.dir, 'state-backup', 'accounts', 'state.json'))).toBe(true);
    expect(benchRows(c, 'retry_after')).toHaveLength(2);
  });

  // Reviewer finding: two profiles that name one state directory are refused at start, before any server is spawned.
  it('(24) start refuses a fallback profile that names the state directory of the profile, with exit 2', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'fallback-same-dir', ['alpha', 'beta'], { fallbackProfile: 'backup' }), backup);
    const file = join(c.dir, 'providers.jsonc');
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.profiles.backup.stateDir = c.stateDir;
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const result = await start(c);
    expect(result.code).toBe(2);
    expect(result.err).toContain('state directory');
    expect(existsSync(join(c.proxyDir, 'proxy.pid'))).toBe(false);
  });

  // Reviewer finding: the role of a subagent comes from its hook row; a header id with no row takes the session account.
  it('(25) a role row under another agent id is not used: the request takes the session account', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'role-mismatch');
    c.roles = { beta: ['critic'] };
    c.writeProfile();
    writeAgentRole(c.accountsDir, 'sess-1', 'agent-hook-id', 'critic');
    expect((await start(c)).code).toBe(0);
    expect((await call(c, { agent: 'agent-header-id' })).status).toBe(200);
    expect(fake.seen.at(-1).account).toBe('alpha');
  });

  // Reviewer finding: the probe reads the gateway recording; a pool gateway must write it too.
  it('(26) a pool gateway writes its provider answers to --record-headers-file with the agent id of the request', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'record-pool');
    const recording = join(c.dir, 'record.jsonl');
    const args = ['start', '--profile', 'acme', '--port', '0', '--client-token', 'none', '--retry-base-delay-ms', '5', '--retry-max-delay-ms', '20', '--record-headers-file', recording];
    expect((await run(c, args)).code).toBe(0);
    expect((await call(c, { agent: 'agent-rec' })).status).toBe(200);
    const rows = readFileSync(recording, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows).toEqual([expect.objectContaining({ status: 200, agentId: 'agent-rec' })]);
  });

  it('(27) a translated model through the pool: the request goes out in chat-completions form and the chat-completions answer reaches the client as an Anthropic message', async () => {
    const fake = await makeFake();
    const c = newCase(fake, 'translated');
    const file = join(c.dir, 'providers.jsonc');
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.profiles.acme.models = {
      opus: { id: 'acme-opus', wireApi: 'chat-completions' },
      sonnet: { id: 'acme-large', wireApi: 'chat-completions' },
      haiku: { id: 'acme-small', wireApi: 'chat-completions' },
      default: 'sonnet',
    };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    fake.answer = () => ({
      status: 200,
      body: JSON.stringify({ id: 'c1', object: 'chat.completion', model: 'acme-large', choices: [{ index: 0, message: { role: 'assistant', content: 'hi there' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }),
    });
    expect((await start(c)).code).toBe(0);
    const response = await call(c, { body: '{"model":"acme-large","messages":[{"role":"user","content":"hi"}]}' });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.text).content).toEqual([{ type: 'text', text: 'hi there' }]);
    expect(fake.seen[0].account).toBe('alpha');
    const sent = JSON.parse(fake.seen[0].body);
    expect(sent.model).toBe('acme-large');
    expect(fake.seen[0].url).toMatch(/\/chat\/completions$/);
    expect(Array.isArray(sent.messages)).toBe(true);
    expect(sent.messages.every((message) => typeof message.role === 'string' && typeof message.content === 'string')).toBe(true);
    expect(sent).not.toHaveProperty('system');
    expect(JSON.parse(response.text).usage).toMatchObject({ input_tokens: 3, output_tokens: 2 });
  });

  // Reviewer finding: a fallback profile that breaks after start must not replace the running gateway; the restart keeps its pid.
  it('(27) a fallback profile that breaks after start keeps the running gateway: a restart keeps the pid, exits 0 and warns', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'fallback-breaks', ['alpha', 'beta'], { fallbackProfile: 'backup' }), backup);
    const file = join(c.dir, 'providers.jsonc');
    const pid = () => readFileSync(join(c.proxyDir, 'proxy.pid'), 'utf8').trim();
    expect((await start(c)).code).toBe(0);
    const running = pid();
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.profiles.backup.models.sonnet.wireApi = 'bogus';
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const restarted = await start(c);
    expect(restarted.code, restarted.err).toBe(0);
    expect(restarted.out).toContain('already running');
    expect(restarted.err).toContain('the fallback profile backup is not used');
    expect(restarted.err).toContain('other fallback');
    expect(pid()).toBe(running);
    expect((await call(c)).status).toBe(200);
  });

  // The fallback profile is broken, so only the profile's own values are compared: a changed extraBody of the profile replaces the gateway.
  it('(29) with a broken fallback profile, a changed extraBody of the profile replaces the running gateway: a new pid and exit 0', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'fallback-broken-values', ['alpha', 'beta'], { fallbackProfile: 'backup' }), backup);
    const file = join(c.dir, 'providers.jsonc');
    const pid = () => readFileSync(join(c.proxyDir, 'proxy.pid'), 'utf8').trim();
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.profiles.backup.models.sonnet.wireApi = 'bogus';
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    expect((await start(c)).code).toBe(0);
    const running = pid();
    doc.profiles.acme.extraBody = { top_k: 20 };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const restarted = await start(c);
    expect(restarted.code, restarted.err).toBe(0);
    expect(restarted.out).not.toContain('already running');
    expect(restarted.err).toContain('the fallback profile backup is not used');
    expect(pid()).not.toBe(running);
    expect((await call(c)).status).toBe(200);
  });

  // Reviewer finding: removing accountPool.fallbackProfile from the profile keeps the running gateway as well.
  it('(28) removing accountPool.fallbackProfile keeps the running gateway: a restart keeps the pid, exits 0 and warns', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'fallback-removed', ['alpha', 'beta'], { fallbackProfile: 'backup' }), backup);
    const file = join(c.dir, 'providers.jsonc');
    const pid = () => readFileSync(join(c.proxyDir, 'proxy.pid'), 'utf8').trim();
    expect((await start(c)).code).toBe(0);
    const running = pid();
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    delete doc.profiles.acme.accountPool.fallbackProfile;
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const restarted = await start(c);
    expect(restarted.code, restarted.err).toBe(0);
    expect(restarted.out).toContain('already running');
    expect(restarted.err).toContain('other fallback');
    expect(pid()).toBe(running);
  });

  // Outage of the main provider (accountPool.fallbackOnOutage). Both accounts answer 529, so a request ends with its final infra
  // answer; three such requests in a row open the outage breaker, and an open breaker sends the requests to the fallback profile.
  const OVERLOADED = { status: 529, body: '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}' };
  const OUTAGE_POOL = { fallbackProfile: 'backup', fallbackOnOutage: true };
  const logOf = (c) => readFileSync(join(c.proxyDir, 'proxy.log'), 'utf8');
  const toBackupModel = (body) => body.replace('"acme-large"', '"beta-large"');
  // Three failed requests in a row: the first two get 529, the third one the fallback answer.
  async function openBreaker(c) {
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(200);
  }

  it('(OUT-1) three 529 answers in a row: clients 1 and 2 get 529, client 3 gets the fallback answer, and the open breaker sends the next requests to the fallback profile', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-open', ['alpha', 'beta'], OUTAGE_POOL), backup);
    fake.answer = () => OVERLOADED;
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);

    const first = await call(c, { body: FALLBACK_BODY });
    expect(first.status).toBe(529);
    expect(first.text).toBe(OVERLOADED.body);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    expect(backup.seen).toHaveLength(0);
    const third = await call(c, { body: FALLBACK_BODY });
    expect(third.status).toBe(200);
    expect(backup.seen).toHaveLength(1);
    expect(backup.seen[0].account).toBe('gamma');
    expect(backup.seen[0].body).toBe(toBackupModel(FALLBACK_BODY));
    // The session keeps the account that got the last try: request 1 starts on alpha (alpha x3, beta x1), request 2 on beta (beta x3,
    // alpha x1), request 3 on alpha (alpha x3, beta x1). 3 + 1 + 3 = 7 on alpha, 1 + 3 + 1 = 5 on beta.
    expect(fake.count('alpha')).toBe(7);
    expect(fake.count('beta')).toBe(5);

    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(200);
    expect(backup.seen).toHaveLength(2);
    expect(fake.seen).toHaveLength(12);
    expect(logOf(c)).toContain('outage: 3 requests failed in a row; requests go to the fallback profile backup for 60 s');
  });

  it('(OUT-2) without fallbackOnOutage the fallback takes no request of a provider outage: every client gets 529', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-off', ['alpha', 'beta'], { fallbackProfile: 'backup' }), backup);
    fake.answer = () => OVERLOADED;
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    for (let i = 0; i < 4; i += 1) expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    expect(backup.seen).toHaveLength(0);
    // Four requests alternate the starting account: 3 + 1 + 3 + 1 = 8 on alpha, 1 + 3 + 1 + 3 = 8 on beta.
    expect(fake.count('alpha')).toBe(8);
    expect(fake.count('beta')).toBe(8);
    expect(logOf(c)).not.toContain('outage:');
  });

  it('(OUT-3) turning fallbackOnOutage off while the breaker is open sends the next request to the main provider', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-switch', ['alpha', 'beta'], OUTAGE_POOL), backup);
    fake.answer = () => OVERLOADED;
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    await openBreaker(c);
    const file = join(c.dir, 'providers.jsonc');
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.profiles.acme.accountPool.fallbackOnOutage = false;
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });

    const before = fake.seen.length;
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    expect(fake.seen.length - before).toBe(4);
    expect(backup.seen).toHaveLength(1);
  });

  // The probe goes to the main provider once 60 s are over. The probe below is first aborted by its client, which frees it at once;
  // the next one is held by the main provider while another request goes to the fallback profile.
  it('(OUT-4) after 60 s one probe goes to the main provider: an aborted probe is released at once, and while a probe is out the others go to the fallback profile', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-probe', ['alpha', 'beta'], OUTAGE_POOL), backup);
    fake.answer = () => OVERLOADED;
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    await openBreaker(c);
    await sleep(61_000);

    fake.answer = () => 'hold';
    const heldBefore = fake.held.length;
    const gone = http.request({
      host: '127.0.0.1', port: proxyPort(c), method: 'POST', path: '/v1/messages',
      headers: { authorization: 'Bearer client-placeholder', 'x-claude-code-session-id': 'sess-1', 'content-type': 'application/json' },
    });
    gone.on('error', () => {});
    gone.end(FALLBACK_BODY);
    expect(await waitFor(() => fake.held.length === heldBefore + 1)).toBeTruthy();
    gone.destroy();
    expect(await waitFor(() => logOf(c).includes('status=- attempts='))).toBeTruthy();

    const heldNow = fake.held.length;
    const probe = call(c, { body: FALLBACK_BODY });
    expect(await waitFor(() => fake.held.length === heldNow + 1)).toBeTruthy();
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(200);
    expect(backup.seen).toHaveLength(2);

    const [probeRes] = fake.held.splice(-1);
    probeRes.writeHead(200, { 'content-type': 'application/json' });
    probeRes.end(OK.body);
    expect((await probe).status).toBe(200);
    expect(logOf(c)).toContain('outage: the main provider answers again; requests go to the main provider');

    fake.answer = () => OK;
    // The probe ran on beta, so the session stays on beta: the next request starts there.
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(200);
    expect(fake.seen.at(-1).account).toBe('beta');
    expect(backup.seen).toHaveLength(2);
  }, 120_000);

  it('(OUT-5) the fallback profile answering 529 too: the client gets its one 529, and nothing goes back to the main provider', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-both', ['alpha', 'beta'], OUTAGE_POOL), backup);
    fake.answer = () => OVERLOADED;
    backup.answer = () => OVERLOADED;
    expect((await start(c)).code).toBe(0);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    const third = await call(c, { body: FALLBACK_BODY });
    expect(third.status).toBe(529);
    expect(third.text).toBe(OVERLOADED.body);
    // The fallback account is retried on its own only; no request goes back to the main provider.
    expect(backup.count('gamma')).toBe(3);
    expect(fake.seen).toHaveLength(12);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    expect(backup.count('gamma')).toBe(6);
    expect(fake.seen).toHaveLength(12);
  });

  it('(OUT-6) while the breaker is open, a history with a thinking block stays on the main provider, and the log names the refusal', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-thinking', ['alpha', 'beta'], OUTAGE_POOL), backup);
    fake.answer = () => OVERLOADED;
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    await openBreaker(c);

    const thinking = '{"model":"acme-large","messages":[{"role":"assistant","content":[{"type":"thinking","thinking":"t","signature":"FAKE-SIGNATURE"}]},{"role":"user","content":"hi"}]}';
    const answer = await call(c, { body: thinking });
    expect(answer.status).toBe(529);
    expect(backup.seen).toHaveLength(1);
    expect(fake.seen.at(-1).body).toContain('"type":"thinking"');
    expect(logOf(c)).toContain('fallback refused because the history has a thinking block');
  });

  it('(OUT-7) a strictly pinned session stays on its account while the breaker is open: no request reaches the fallback profile', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-strict', ['alpha', 'beta'], OUTAGE_POOL), backup);
    fake.answer = () => OVERLOADED;
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    await openBreaker(c);
    accounts.pin(loadProfile(c.env).profile, c.env, { session: 'strict-out', account: 'alpha', strict: true });

    const answer = await call(c, { session: 'strict-out', body: FALLBACK_BODY });
    expect(answer.status).toBe(529);
    expect(backup.seen).toHaveLength(1);
    expect(fake.seen.filter((r) => r.session === 'strict-out').map((r) => r.account)).toEqual(['alpha', 'alpha', 'alpha']);
  });

  it('(OUT-8) a 501 from count_tokens never counts toward the breaker', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-count-tokens', ['alpha', 'beta'], OUTAGE_POOL), backup);
    fake.answer = (r) => (r.url.endsWith('/count_tokens') ? { status: 501, body: '{"type":"error"}' } : OVERLOADED);
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    for (let i = 0; i < 5; i += 1) {
      expect((await call(c, { path: '/v1/messages/count_tokens', body: FALLBACK_BODY })).status).toBe(501);
    }
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    expect(backup.seen).toHaveLength(0);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(200);
    expect(backup.seen).toHaveLength(1);
  });

  it('(OUT-9) an account whose key Node cannot put on a header is no verdict: three such requests in a row leave the breaker closed', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-invalid', ['alpha'], OUTAGE_POOL), backup);
    writeFileSync(join(c.dir, 'key-alpha'), `${KEYS.alpha}ĉ\n`, { mode: 0o600 });
    fake.answer = () => OK;
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    for (let i = 0; i < 3; i += 1) expect((await call(c, { body: FALLBACK_BODY })).status).toBe(502);
    expect(fake.seen).toHaveLength(0);
    expect(backup.seen).toHaveLength(0);
    expect(logOf(c)).not.toContain('outage:');
  });

  it('(OUT-10) a 200 stream that breaks after its first bytes is not sent again: no second account and no fallback request', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-broken', ['alpha', 'beta'], OUTAGE_POOL), backup);
    fake.answer = () => ({ status: 200, body: '{"type":"message"', broken: true });
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    await new Promise((done) => {
      const guard = setTimeout(done, 5000);
      const req = http.request({
        host: '127.0.0.1', port: proxyPort(c), method: 'POST', path: '/v1/messages',
        headers: { authorization: 'Bearer client-placeholder', 'x-claude-code-session-id': 'sess-1', 'content-type': 'application/json' },
      }, (res) => {
        res.on('data', () => {});
        res.on('error', () => {});
        res.on('close', () => { clearTimeout(guard); done(); });
      });
      req.on('error', () => {});
      req.end(FALLBACK_BODY);
    });
    await sleep(300);
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0].account).toBe('alpha');
    expect(backup.seen).toHaveLength(0);
  });

  // The breaker tests below mark their bodies: a body with the word FAIL, HOLD or SUCCESS gets the answer the test sets for it.
  const withText = (text) => FALLBACK_BODY.replace('"hi"', `"${text}"`);
  // A request whose answer headers the client has read; the body is still open. The caller destroys req when done.
  function openStream(c, body) {
    return new Promise((done) => {
      const req = http.request({
        host: '127.0.0.1', port: proxyPort(c), method: 'POST', path: '/v1/messages',
        headers: { authorization: 'Bearer client-placeholder', 'x-claude-code-session-id': 'sess-1', 'content-type': 'application/json' },
      }, (res) => done({ req, res }));
      req.on('error', () => {});
      req.end(body);
    });
  }

  it('(OUT-11) a 200 stream held after its headers records ok at once: while that stream is still open, the next request gets the main answer and the fallback gets nothing', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-held', ['alpha', 'beta'], OUTAGE_POOL), backup);
    fake.answer = (r) => (r.body.includes('HOLD') ? { status: 200, body: '{"type":"message"', open: true } : OVERLOADED);
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);

    const held = await openStream(c, withText('HOLD'));
    try {
      expect(held.res.statusCode).toBe(200);
      // Two failures before the held answer; had its ok come only at the end of the stream, this third failure would open the breaker.
      const after = await call(c, { body: FALLBACK_BODY });
      expect(after.status).toBe(529);
      expect(backup.seen).toHaveLength(0);
    } finally {
      held.req.destroy();
    }
  });

  it('(OUT-12) an ok between infra failures starts the count again at once: two failures after it do not open the breaker, the next one does', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-reset', ['alpha', 'beta'], OUTAGE_POOL), backup);
    fake.answer = (r) => (r.body.includes('SUCCESS') ? OK : OVERLOADED);
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    expect((await call(c, { body: withText('FAIL') })).status).toBe(529);
    expect((await call(c, { body: withText('FAIL') })).status).toBe(529);
    expect((await call(c, { body: withText('SUCCESS') })).status).toBe(200);
    expect((await call(c, { body: withText('FAIL') })).status).toBe(529);
    expect((await call(c, { body: withText('FAIL') })).status).toBe(529);
    expect(backup.seen).toHaveLength(0);
    expect((await call(c, { body: withText('FAIL') })).status).toBe(200);
    expect(backup.seen).toHaveLength(1);
  });

  // Alpha's key is refused by Node (it never reaches the provider); beta answers 529. The refusal of alpha is no verdict of its own,
  // but beta's 529 on the same request is an infra failure, whatever the last answer of the request is.
  // Trace: request 1 starts on alpha (refused), then beta (529): client 529. Request 2 starts on beta (3 x 529), then alpha (refused):
  // client 502, the refusal's own answer. Request 3 starts on alpha (refused), then beta (529): the breaker opens, and the fallback answers 200.
  it('(OUT-13) an account whose key Node refuses does not hide the 529 of the other account: three such requests open the breaker', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-invalid-529', ['alpha', 'beta'], OUTAGE_POOL), backup);
    writeFileSync(join(c.dir, 'key-alpha'), `${KEYS.alpha}ĉ\n`, { mode: 0o600 });
    fake.answer = () => OVERLOADED;
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(502);
    expect(backup.seen).toHaveLength(0);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(200);
    expect(backup.seen).toHaveLength(1);
    expect(fake.count('alpha')).toBe(0);
    expect(fake.count('beta')).toBe(5);
    expect(logOf(c)).toContain('outage: 3 requests failed in a row');
  });

  // Alpha's key is refused by Node; beta answers 200. The refusal is no failure of the provider, and the 200 is a verdict: the breaker stays closed.
  it('(OUT-15) an account whose key Node refuses, and a second account that answers 200: no infra failure, the breaker stays closed', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-invalid-ok', ['alpha', 'beta'], OUTAGE_POOL), backup);
    writeFileSync(join(c.dir, 'key-alpha'), `${KEYS.alpha}ĉ\n`, { mode: 0o600 });
    fake.answer = () => OK;
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    for (let i = 0; i < 4; i += 1) expect((await call(c, { body: FALLBACK_BODY })).status).toBe(200);
    expect(fake.count('alpha')).toBe(0);
    expect(fake.count('beta')).toBe(4);
    expect(backup.seen).toHaveLength(0);
    expect(logOf(c)).not.toContain('outage:');
  });

  it('(OUT-14) an open breaker with an exhausted fallback pool: the request stays on the main provider, and the client gets the main answer', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-fb-exhausted', ['alpha', 'beta'], OUTAGE_POOL), backup);
    fake.answer = () => OVERLOADED;
    backup.answer = () => OK;
    accounts.markFailure(loadProfile(c.env, { name: 'backup', file: join(c.dir, 'providers.jsonc') }).profile, c.env, { account: 'gamma', reason: 'quota', resetAt: Date.now() + HOUR });
    expect((await start(c)).code).toBe(0);

    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    const third = await call(c, { body: FALLBACK_BODY });
    expect(third.status).toBe(529);
    expect(third.text).toBe(OVERLOADED.body);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    expect(backup.seen).toHaveLength(0);
    // Four requests alternate the starting account (3 + 1 each): 8 on alpha, 8 on beta.
    expect(fake.count('alpha')).toBe(8);
    expect(fake.count('beta')).toBe(8);
    expect(logOf(c)).toContain('outage: 3 requests failed in a row');
    expect(benchRows(c, 'fallback_profile')).toHaveLength(0);
  });

  // Alpha's key is refused by Node, as in OUT-13, and the breaker opens on the third request. 61 s later the probe has no session, so it
  // starts on alpha: the refused key is no verdict, and beta's 200 decides the probe.
  it('(OUT-16) a probe whose first account has a refused key is decided by the next account', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-probe-invalid', ['alpha', 'beta'], OUTAGE_POOL), backup);
    writeFileSync(join(c.dir, 'key-alpha'), `${KEYS.alpha}ĉ\n`, { mode: 0o600 });
    fake.answer = () => OVERLOADED;
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(529);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(502);
    expect((await call(c, { body: FALLBACK_BODY })).status).toBe(200);
    expect(backup.seen).toHaveLength(1);

    await sleep(61_000);
    fake.answer = () => OK;
    const betaBefore = fake.count('beta');
    expect((await call(c, { session: null, body: FALLBACK_BODY })).status).toBe(200);
    expect(fake.count('alpha')).toBe(0);
    expect(fake.count('beta')).toBe(betaBefore + 1);
    expect(backup.seen).toHaveLength(1);
    expect(logOf(c)).toContain('outage: the main provider answers again; requests go to the main provider');
  }, 120_000);

  // Three requests with a thinking history get 529 and a 2 s pause (retry-after). In the pause a fourth request takes alpha and gets a
  // quota answer, which benches it. A thinking history is not sent to the fallback, so each request then ends locally with no account
  // left: that end is the provider's failure, and the three failures open the breaker. The quota answer's verdict came before them.
  it('(OUT-17) a request that got 529 and finds no account left after its pause counts the failure as its verdict', async () => {
    const fake = await makeFake();
    const backup = await makeFake();
    const c = withBackup(newCase(fake, 'outage-pause', ['alpha'], OUTAGE_POOL), backup);
    const thinking = '{"model":"acme-large","messages":[{"role":"assistant","content":[{"type":"thinking","thinking":"THINK","signature":"FAKE-SIGNATURE"}]},{"role":"user","content":"hi"}]}';
    fake.answer = (record) => {
      if (record.body.includes('THINK')) return { status: 529, headers: { 'retry-after': '2' }, body: OVERLOADED.body };
      if (record.body.includes('QUOTA')) return RATE_LIMIT('251000');
      return OK;
    };
    backup.answer = () => OK;
    expect((await start(c)).code).toBe(0);

    const paused = ['a1', 'a2', 'a3'].map((session) => call(c, { session, body: thinking }));
    expect(await waitFor(() => fake.seen.length === 3)).toBeTruthy();
    expect((await call(c, { session: 'b', body: withText('QUOTA') })).status).toBe(200);
    expect(fake.seen.some((r) => r.body.includes('QUOTA'))).toBe(true);

    const answers = await Promise.all(paused);
    expect(answers.map((answer) => answer.status)).not.toContain(200);
    expect(backup.seen.some((r) => r.body.includes('THINK'))).toBe(false);
    expect(logOf(c)).toContain('outage: 3 requests failed in a row');
  }, 30_000);
});
