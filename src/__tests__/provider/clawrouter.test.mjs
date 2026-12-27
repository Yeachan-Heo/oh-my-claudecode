/* global process, URL */
// ClawRouter as a provider: the budget read through quota.adapter "clawrouter-usage" (the gate and the printed quota),
// the catalog import of provider-models.cjs, the --raw recording of provider-quota.cjs, and the identity headers the
// proxy sends upstream. The usage and catalog shapes are assumed until the recording (provider-quota --raw) is on record.
// Loopback servers run in this process; the CLIs and the proxy run as children.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, PLACEHOLDER_KEY, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const LIB = fileURLToPath(new URL('../../../scripts/provider/lib/', import.meta.url));
const SCRIPTS = fileURLToPath(new URL('../../../scripts/provider/', import.meta.url));
const PROXY = join(SCRIPTS, 'provider-proxy.mjs');
const QUOTA_CLI = join(SCRIPTS, 'provider-quota.cjs');
const MODELS_CLI = join(SCRIPTS, 'provider-models.cjs');
const { loadProfile } = require(join(LIB, 'profile.cjs'));
const { gate, readQuota } = require(join(LIB, 'quota.cjs'));
const { EXIT, GATE_REASONS } = require(join(LIB, 'vocab.cjs'));

const USAGE_URL = 'https://router.acme.example/v1/usage';
const RESET = 1830000000000;
const budget = (usedUsd, limitUsd) => ({ budget: { usedUsd, limitUsd, resetAt: RESET } });
const answer = (res, status, body) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };

// Loopback endpoint in this process; hits records the path and the Authorization header of each request.
function serve(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ url: req.url, authorization: req.headers.authorization ?? null });
    handler(req, res);
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({
    origin: `http://127.0.0.1:${server.address().port}`,
    hits,
    close: () => new Promise((closed) => server.close(() => closed())),
  })));
}

// Loopback upstream for the proxy: records the request headers and answers 200.
function upstream() {
  const headers = [];
  const server = http.createServer((req, res) => {
    headers.push(req.headers);
    req.resume();
    req.on('end', () => answer(res, 200, { type: 'message' }));
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({
    origin: `http://127.0.0.1:${server.address().port}`,
    headers,
    close: () => new Promise((closed) => server.close(() => closed())),
  })));
}

// Runs node with arguments and an explicit environment; resolves with status, stdout and stderr.
function runAsync(args, env) {
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => done({ status, stdout, stderr }));
  });
}

describe.skipIf(process.platform === 'win32')('ClawRouter provider', () => {
  let tmp;
  beforeAll(() => { tmp = makeTmp('provider-clawrouter-'); });
  afterAll(() => tmp.cleanup());

  const profileIn = (name, overrides = {}) => {
    const dir = join(tmp.dir, name);
    mkdirSync(dir, { recursive: true });
    return { dir, ...writeProfile(dir, overrides) };
  };
  const clawProfile = (name, overrides = {}) => profileIn(name, { quota: { adapter: 'clawrouter-usage', url: USAGE_URL }, ...overrides });

  it('usage 80 of 100 USD: the budget is a BUDGET limit at 80 percent and the gate lets the start through', async () => {
    const srv = await serve((req, res) => answer(res, 200, budget(80, 100)));
    try {
      const p = clawProfile('cr-80');
      const env = { ...p.env, OMC_PROVIDER_QUOTA_URL: srv.origin };
      const profile = loadProfile(env).profile;
      expect(profile.quota.adapter).toBe('clawrouter-usage');
      const read = await readQuota(profile, env, PLACEHOLDER_KEY, { fresh: true });
      expect(read.error).toBeUndefined();
      expect(read.data.data.limits).toEqual([{ type: 'BUDGET', unit: 5, number: 1, percentage: 80, nextResetTime: RESET, currentValue: 80, usage: 100, remaining: 20 }]);
      expect(srv.hits[0].url).toBe('/v1/usage');
      expect(srv.hits[0].authorization).toBe(`Bearer ${PLACEHOLDER_KEY}`);
      expect((await gate(profile, env, PLACEHOLDER_KEY)).refuse).toBe(false);
    } finally {
      await srv.close();
    }
  }, 60_000);

  it('usage 99.5 of 100 USD: the gate refuses the start with code 4 and names the budget', async () => {
    const srv = await serve((req, res) => answer(res, 200, budget(99.5, 100)));
    try {
      const p = clawProfile('cr-99');
      const env = { ...p.env, OMC_PROVIDER_QUOTA_URL: srv.origin };
      const profile = loadProfile(env).profile;
      const result = await gate(profile, env, PLACEHOLDER_KEY);
      expect(result).toMatchObject({ refuse: true, code: EXIT.QUOTA_REFUSED, limit: 'budget', percent: 99.5 });
      expect(result.code).toBe(4);
      expect(result.message).toMatch(/budget used at 99.5%/);
    } finally {
      await srv.close();
    }
  }, 60_000);

  it('a budget refusal leaves no breaker: the next gate is not refused by a breaker', async () => {
    const srv = await serve((req, res) => answer(res, 200, budget(99.5, 100)));
    try {
      const p = clawProfile('cr-budget-breaker');
      const env = { ...p.env, OMC_PROVIDER_QUOTA_URL: srv.origin };
      const profile = loadProfile(env).profile;
      expect(await gate(profile, env, PLACEHOLDER_KEY)).toMatchObject({ refuse: true, limit: 'budget' });
      const again = await gate(profile, env, PLACEHOLDER_KEY);
      expect(again.reason).not.toBe(GATE_REASONS.BREAKER);
    } finally {
      await srv.close();
    }
  }, 60_000);

  it('resetAt as an ISO date, as epoch seconds or as epoch milliseconds: the BUDGET limit carries the same reset time in ms', async () => {
    const iso = '2027-01-15T00:00:00Z';
    const seconds = 1800000000;
    const forms = [[iso, Date.parse(iso)], [seconds, seconds * 1000], [RESET, RESET]];
    for (const [index, [resetAt, expected]] of forms.entries()) {
      const srv = await serve((req, res) => answer(res, 200, { budget: { usedUsd: 80, limitUsd: 100, resetAt } }));
      try {
        const p = clawProfile(`cr-reset-${index}`);
        const env = { ...p.env, OMC_PROVIDER_QUOTA_URL: srv.origin };
        const profile = loadProfile(env).profile;
        const read = await readQuota(profile, env, PLACEHOLDER_KEY, { fresh: true });
        expect(read.data.data.limits[0].nextResetTime, String(resetAt)).toBe(expected);
      } finally {
        await srv.close();
      }
    }
  }, 60_000);

  it('no budget on the key: no percentage is read and the gate lets the start through', async () => {
    const srv = await serve((req, res) => answer(res, 200, budget(5, null)));
    try {
      const p = clawProfile('cr-nobudget');
      const env = { ...p.env, OMC_PROVIDER_QUOTA_URL: srv.origin };
      const profile = loadProfile(env).profile;
      const read = await readQuota(profile, env, PLACEHOLDER_KEY, { fresh: true });
      expect(read.data.data.limits).toEqual([]);
      expect((await gate(profile, env, PLACEHOLDER_KEY)).refuse).toBe(false);
    } finally {
      await srv.close();
    }
  }, 60_000);

  it('HTTP 401 on the usage read is an authentication refusal (auth:true)', async () => {
    const srv = await serve((req, res) => answer(res, 401, { success: false, msg: 'invalid key' }));
    try {
      const p = clawProfile('cr-401');
      const env = { ...p.env, OMC_PROVIDER_QUOTA_URL: srv.origin };
      const profile = loadProfile(env).profile;
      const read = await readQuota(profile, env, PLACEHOLDER_KEY, { fresh: true });
      expect(read.auth).toBe(true);
      expect((await gate(profile, env, PLACEHOLDER_KEY)).refuse).toBe(true);
    } finally {
      await srv.close();
    }
  }, 60_000);

  it('catalog import: provider-models discover --clawrouter prints the chat, responses and messages models with their wireApi; image.generation is left out', async () => {
    const srv = await serve((req, res) => answer(res, 200, { data: [
      { id: 'claude-x', api: 'llm.messages', input: ['text', 'image'] },
      { id: 'gpt-x', api: 'llm.chat', input: ['text'] },
      { id: 'resp-x', api: 'llm.responses', input: ['text'] },
      { id: 'img-x', api: 'image.generation', input: ['text'] },
    ] }));
    try {
      const p = profileIn('cr-catalog', { baseUrl: srv.origin });
      const result = await runAsync([MODELS_CLI, 'discover', '--profile', 'acme', '--clawrouter'], p.env);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual([
        { id: 'claude-x', wireApi: 'anthropic', input: ['text', 'image'] },
        { id: 'gpt-x', wireApi: 'chat-completions', input: ['text'] },
        { id: 'resp-x', wireApi: 'responses', input: ['text'] },
      ]);
      expect(srv.hits[0].url).toBe('/v1/catalog');
      expect(srv.hits[0].authorization).toBe(`Bearer ${PLACEHOLDER_KEY}`);
      expect(result.stdout.includes(PLACEHOLDER_KEY)).toBe(false);
    } finally {
      await srv.close();
    }
  }, 60_000);

  it('recording: provider-quota --raw prints the usage and catalog answers as they came, without the key', async () => {
    const srv = await serve((req, res) => (req.url === '/v1/usage'
      ? answer(res, 200, budget(80, 100))
      : answer(res, 200, { data: [{ id: 'gpt-x', api: 'llm.chat', input: ['text'] }] })));
    try {
      const p = clawProfile('cr-raw', { baseUrl: srv.origin });
      const result = await runAsync([QUOTA_CLI, '--raw'], { ...p.env, OMC_PROVIDER_QUOTA_URL: srv.origin });
      expect(result.status, result.stderr).toBe(0);
      const fixture = JSON.parse(result.stdout);
      expect(fixture.usage).toEqual(budget(80, 100));
      expect(fixture.catalog.data[0].id).toBe('gpt-x');
      expect(result.stdout.includes(PLACEHOLDER_KEY)).toBe(false);
    } finally {
      await srv.close();
    }
  }, 60_000);

  it('identity headers: the clawrouter-usage profile makes the proxy send the agent and session ids, capped at 256 characters', async () => {
    const { identityHeaders } = require(join(LIB, 'clawrouter.cjs'));
    expect(identityHeaders({})).toEqual({ 'X-ClawRouter-Client': 'omc' });
    const long = 's'.repeat(300);
    expect(identityHeaders({ 'x-claude-code-session-id': long, 'x-claude-code-agent-id': 'a1' })).toEqual({
      'X-ClawRouter-Client': 'omc',
      'X-ClawRouter-Session-Id': long.slice(0, 256),
      'X-ClawRouter-Agent-Id': 'a1',
    });
  });

  it('proxy: the agent id reaches the upstream as x-clawrouter-agent-id only when quota.adapter is clawrouter-usage', async () => {
    const fake = await upstream();
    const stops = [];
    const run = (args, env) => new Promise((done) => {
      const child = spawn(process.execPath, [PROXY, ...args], { env: { PATH: process.env.PATH, HOME: tmp.dir, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('close', (code) => done({ code, out }));
    });
    const send = (port, headers) => new Promise((done) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
        res.resume();
        res.on('end', () => done(res.statusCode));
      });
      req.end('{}');
    });
    try {
      const on = clawProfile('cr-proxy-on', { baseUrl: fake.origin, proxy: { clientToken: 'none' } });
      expect((await run(['start', '--profile', 'acme', '--port', '0'], on.env)).code).toBe(0);
      const onInfo = JSON.parse((await run(['status', '--json', '--profile', 'acme'], on.env)).out);
      stops.push(() => run(['stop', '--profile', 'acme'], on.env));
      expect(await send(onInfo.port, { 'x-claude-code-agent-id': 'a1', 'x-claude-code-session-id': 'ses-1' })).toBe(200);
      expect(fake.headers[0]['x-clawrouter-agent-id']).toBe('a1');
      expect(fake.headers[0]['x-clawrouter-session-id']).toBe('ses-1');
      expect(fake.headers[0]['x-clawrouter-client']).toBe('omc');
      await stops.pop()();

      const off = profileIn('cr-proxy-off', { baseUrl: fake.origin, proxy: { clientToken: 'none' } });
      expect((await run(['start', '--profile', 'acme', '--port', '0'], off.env)).code).toBe(0);
      const offInfo = JSON.parse((await run(['status', '--json', '--profile', 'acme'], off.env)).out);
      stops.push(() => run(['stop', '--profile', 'acme'], off.env));
      expect(await send(offInfo.port, { 'x-claude-code-agent-id': 'a1' })).toBe(200);
      expect(fake.headers[1]['x-clawrouter-agent-id']).toBeUndefined();
      expect(fake.headers[1]['x-clawrouter-client']).toBeUndefined();
      await stops.pop()();
    } finally {
      for (const stop of stops) await stop();
      await fake.close();
    }
  }, 120_000);
});
