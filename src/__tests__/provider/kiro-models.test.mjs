// Kiro model roster: ListAvailableModels paged by nextToken, cached per key and region. The fetch is replaced in-process.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const PROVIDER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'provider');
const models = require(join(PROVIDER_DIR, 'provider-models.cjs'));

const json = (body) => ({ ok: true, status: 200, json: async () => body });

describe('Kiro model discovery', () => {
  let dir;
  let file;
  let stateDir;
  let realFetch;
  let calls;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-kiro-models-'));
    stateDir = join(dir, 'state');
    writeFileSync(join(dir, 'key-a'), 'ksk_key_a\n', { mode: 0o600 });
    writeFileSync(join(dir, 'key-b'), 'ksk_key_b\n', { mode: 0o600 });
    const model = { id: 'auto', wireApi: 'kiro' };
    const profile = (key) => ({
      baseUrl: 'https://runtime.us-east-1.kiro.dev/',
      apiKey: { file: join(dir, key) },
      models: { opus: model, sonnet: model, haiku: model, default: 'sonnet' },
      stateDir,
    });
    file = join(dir, 'providers.json');
    writeFileSync(file, JSON.stringify({ defaultProfile: 'a', profiles: { a: profile('key-a'), b: profile('key-b') } }), { mode: 0o600 });
    realFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function fakeRoster() {
    calls = [];
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), auth: init.headers.authorization, body });
      if (body.nextToken === 'page-2') return json({ models: [{ modelId: 'deepseek-v3' }] });
      return json({ models: [{ modelId: 'auto', modelName: 'Auto' }, { modelId: 'claude-sonnet' }, { name: 'no id' }], nextToken: 'page-2' });
    };
  }

  const env = { OMC_KIRO: '1' };

  // A profile file with the given key, whose roster cache has its own state directory.
  function profileFile(name, key = 'key-a') {
    const path = join(dir, `${name}.json`);
    const model = { id: 'auto', wireApi: 'kiro' };
    const profiles = { [name]: { baseUrl: 'https://runtime.us-east-1.kiro.dev/', apiKey: { file: join(dir, key) }, models: { opus: model, sonnet: model, haiku: model, default: 'sonnet' }, stateDir: join(dir, `state-${name}`) } };
    writeFileSync(path, JSON.stringify({ defaultProfile: name, profiles }), { mode: 0o600 });
    return path;
  }

  it('pages through ListAvailableModels and caches the roster per key', async () => {
    fakeRoster();
    const ids = await models.discover(env, { name: 'a', file });
    expect(ids).toEqual(['auto', 'claude-sonnet', 'deepseek-v3']);
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe('https://management.us-east-1.kiro.dev/');
    expect(calls[0].auth).toBe('Bearer ksk_key_a');
    expect(calls[0].body).toEqual({ origin: 'KIRO_CLI' });
    expect(calls[1].body).toEqual({ origin: 'KIRO_CLI', nextToken: 'page-2' });
    expect(JSON.stringify(calls[0].body)).not.toContain('ksk_key_a');
  });

  it('answers the same key from its cache without a request', async () => {
    fakeRoster();
    const again = await models.discover(env, { name: 'a', file });
    expect(again).toEqual(['auto', 'claude-sonnet', 'deepseek-v3']);
    expect(calls).toHaveLength(0);
  });

  it('keeps a separate cache file for each key', async () => {
    fakeRoster();
    await models.discover(env, { name: 'b', file });
    expect(calls).toHaveLength(2);
    const cacheDir = join(stateDir, 'kiro-models');
    expect(readdirSync(cacheDir)).toHaveLength(2);
    for (const name of readdirSync(cacheDir)) {
      expect(name).not.toContain('ksk_');
    }
  });

  it('without OMC_KIRO nothing is sent and nothing is cached', async () => {
    fakeRoster();
    await expect(models.discover({}, { name: 'off', file: profileFile('off') })).rejects.toThrow(/OMC_KIRO/);
    expect(calls).toHaveLength(0);
    expect(existsSync(join(dir, 'state-off', 'kiro-models'))).toBe(false);
  });

  it('a refused answer is an error and caches nothing', async () => {
    calls = [];
    globalThis.fetch = async (url) => {
      calls.push({ url: String(url) });
      return { ok: false, status: 403, json: async () => ({}) };
    };
    await expect(models.discover(env, { name: 'denied', file: profileFile('denied') })).rejects.toThrow(/answered 403/);
    expect(calls).toHaveLength(1);
    expect(existsSync(join(dir, 'state-denied', 'kiro-models'))).toBe(false);
  });

  it('a roster older than a day is fetched again, and a damaged cache file too', async () => {
    const path = profileFile('aged');
    fakeRoster();
    await models.discover(env, { name: 'aged', file: path });
    const cacheDir = join(dir, 'state-aged', 'kiro-models');
    const [name] = readdirSync(cacheDir);
    writeFileSync(join(cacheDir, name), JSON.stringify({ fetchedAt: new Date(Date.now() - 25 * 3600 * 1000).toISOString(), models: ['stale'] }));
    fakeRoster();
    expect(await models.discover(env, { name: 'aged', file: path })).toEqual(['auto', 'claude-sonnet', 'deepseek-v3']);
    expect(calls).toHaveLength(2);
    writeFileSync(join(cacheDir, name), '{"fetchedAt":');
    fakeRoster();
    expect(await models.discover(env, { name: 'aged', file: path })).toEqual(['auto', 'claude-sonnet', 'deepseek-v3']);
    expect(calls).toHaveLength(2);
  });

  it('drops an id with a control character from a fetched roster, and fetches again a cache that holds one', async () => {
    const path = profileFile('ctl');
    calls = [];
    globalThis.fetch = async (url) => {
      calls.push({ url: String(url) });
      return json({ models: [{ modelId: 'auto' }, { modelId: 'auto\u001b[2J' }, { modelId: 'bad\u0007id' }, { modelId: 'claude-sonnet' }] });
    };
    expect(await models.discover(env, { name: 'ctl', file: path })).toEqual(['auto', 'claude-sonnet']);
    const cacheDir = join(dir, 'state-ctl', 'kiro-models');
    const [name] = readdirSync(cacheDir);
    writeFileSync(join(cacheDir, name), JSON.stringify({ fetchedAt: new Date().toISOString(), models: ['auto', 'evil\u001b[2J'] }));
    fakeRoster();
    expect(await models.discover(env, { name: 'ctl', file: path })).toEqual(['auto', 'claude-sonnet', 'deepseek-v3']);
    expect(calls).toHaveLength(2);
  });

  it('stops after 50 pages when every answer carries a new nextToken', async () => {
    calls = [];
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      return json({ models: [{ modelId: `m${calls.length}` }], nextToken: `t${calls.length}` });
    };
    await expect(models.discover(env, { name: 'endless', file: profileFile('endless') })).rejects.toThrow(/more than 50 times/);
    expect(calls).toHaveLength(50);
  });
});
