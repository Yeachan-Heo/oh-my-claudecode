/* global process, Response, ReadableStream, TextEncoder */
// Model catalog: projection of the models.dev payload onto the catalog shape, the bundled snapshot,
// the context window of each model tier in the session environment, the refresh (ETag, 24 h interval,
// timeout, size limit) and the switches that keep all of it off by default.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { makeTmp, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const catalog = require('../../../scripts/provider/lib/model-catalog.cjs');
const profile = require('../../../scripts/provider/lib/profile.cjs');
const env = require('../../../scripts/provider/lib/env.cjs');

const HOUR = 3600 * 1000;
const T0 = Date.parse('2026-12-18T08:00:00.000Z');
const SWITCHES = { OMC_PROVIDER_MODEL_CATALOG: '1' };

const model = (context, output, extra = {}) => ({
  tool_call: true,
  modalities: { input: ['text'], output: ['text'] },
  limit: { context, output },
  ...extra,
});

// Each model carries its id, as in models.dev. Keys of the models object are the ids.
const withIds = (models) => Object.fromEntries(Object.entries(models).map(([id, m]) => [id, { id, ...m }]));

// models.dev shape: provider id -> { models: { id -> model } }. Only first-party providers feed the limits.
const UPSTREAM = {
  zai: {
    models: withIds({
      'glm-5': model(1000000, 131072),
      'glm-4.6': model(200000, 131072),
      'glm-chat-no-tools': model(200000, 4096, { tool_call: false }),
      'glm-image-only': model(200000, 4096, { modalities: { input: ['text'], output: ['image'] } }),
      'glm-bad-limits': model(0, 1.5),
    }),
  },
  alibaba: { models: withIds({ 'glm-5': model(1000000, 131072) }) },
  anthropic: { models: withIds({ 'anthropic/Fancy-1[1m]': model(500000, 64000) }) },
  modelscope: { models: withIds({ 'glm-4.6': model(5000, 4096) }) }, // a mirror: its limits must not count
};

// Two first-party providers disagree on the context window of one model id: the key is dropped.
const CONFLICT = {
  zai: { models: withIds({ 'fixture-conflict': model(128000, 8192) }) },
  alibaba: { models: withIds({ 'fixture-conflict': model(256000, 8192) }) },
};

const fixtureCache = (models, fetchedAt = new Date().toISOString()) => ({
  projectionVersion: catalog.PROJECTION_VERSION,
  fetchedAt,
  source: 'fixture',
  models,
});

function fakeFetch(responder) {
  const calls = [];
  const fetchImpl = (url, init = {}) => {
    calls.push({ url, headers: init.headers ?? {} });
    return responder(url, init);
  };
  return { calls, fetchImpl };
}

const ok = (body, headers = {}) => () => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers }));

describe.skipIf(process.platform === 'win32')('model catalog', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('provider-model-catalog-');
  });
  afterAll(() => {
    tmp.cleanup();
  });

  // A profile whose state directory holds the given catalog cache (or none).
  function fixture(name, { models, cache, extra = {} } = {}) {
    const dir = join(tmp.dir, name);
    const { env: base } = writeProfile(dir, { ...(models ? { models } : {}), ...extra });
    if (cache) {
      mkdirSync(join(dir, 'state', 'catalog'), { recursive: true });
      writeFileSync(join(dir, 'state', 'catalog', 'models.json'), JSON.stringify(cache));
    }
    return base;
  }

  function sessionEnv(base, switches = SWITCHES) {
    const { profile: p } = profile.loadProfile({ ...base, ...switches });
    return env.providerEnv(p);
  }

  describe('projection of the models.dev payload', () => {
    const projected = catalog.trimModelsDevCatalog(UPSTREAM, '2026-12-18T08:00:00.000Z', 'fixture');

    it('records the limits of agent models from first-party providers, keyed by the normalized id', () => {
      expect(projected.projectionVersion).toBe(catalog.PROJECTION_VERSION);
      expect(projected.models['glm-5']).toEqual({ context: 1000000, output: 131072 });
      expect(projected.models['glm-4.6']).toEqual({ context: 200000, output: 131072 });
      expect(projected.models['fancy-1']).toEqual({ context: 500000, output: 64000 });
    });

    it('keeps only models that can drive the agent loop and positive whole token limits', () => {
      expect(projected.models).not.toHaveProperty('glm-chat-no-tools');
      expect(projected.models).not.toHaveProperty('glm-image-only');
      expect(projected.models).not.toHaveProperty('glm-bad-limits');
    });

    it('drops a key whose first-party providers disagree on the limits', () => {
      const conflicting = catalog.trimModelsDevCatalog(CONFLICT, '2026-12-18T08:00:00.000Z', 'fixture');
      expect(conflicting.models).not.toHaveProperty('fixture-conflict');
    });

    it('builds the bundled snapshot from the same projection, within 200 KiB, with a projection version', () => {
      const snapshot = catalog.readBundledSnapshot();
      expect(snapshot.projectionVersion).toBe(catalog.PROJECTION_VERSION);
      expect(Object.keys(snapshot.models).length).toBeGreaterThan(0);
      expect(statSync(catalog.SNAPSHOT_PATH).size).toBeLessThanOrEqual(200 * 1024);
    });
  });

  describe('context window of each tier', () => {
    it('takes the default model window from the catalog and sets both window variables from it', () => {
      const base = fixture('glm-5', { models: { sonnet: { id: 'glm-5' }, default: 'sonnet' }, cache: fixtureCache({ 'glm-5': { context: 1000000 } }) });
      const e = sessionEnv(base);
      expect(e.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1000000');
      expect(e.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('1000000');
    });

    it('a known default window is a hard window: the compaction window equals it, also below 100000', () => {
      const base = fixture('64k', { models: { sonnet: { id: 'fixture-64k' }, default: 'sonnet' }, cache: fixtureCache({ 'fixture-64k': { context: 64000 } }) });
      const e = sessionEnv(base);
      expect(e.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('64000');
      expect(e.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('64000');
    });

    it('lets an explicit profile contextWindow win over the catalog', () => {
      const base = fixture('explicit', {
        models: { sonnet: { id: 'glm-5' }, default: 'sonnet' },
        extra: { contextWindow: 100000 },
        cache: fixtureCache({ 'glm-5': { context: 1000000 } }),
      });
      const e = sessionEnv(base);
      expect(e.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('100000');
      expect(e.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('100000');
    });

    it('falls back to 200000 when the catalog has no entry or its entry was dropped as conflicting, and sets no model window for that guess', () => {
      const base = fixture('conflict', {
        models: { sonnet: { id: 'fixture-conflict' }, default: 'sonnet' },
        cache: catalog.trimModelsDevCatalog(CONFLICT, new Date().toISOString(), 'fixture'),
      });
      const e = sessionEnv(base);
      expect(e).not.toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS');
      expect(e.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('200000');
    });

    it('takes the prompt window of an entry: the smaller of its context and input limits', () => {
      const base = fixture('prompt', {
        models: { sonnet: { id: 'fixture-input' }, default: 'sonnet' },
        cache: fixtureCache({ 'fixture-input': { context: 400000, input: 272000 } }),
      });
      const e = sessionEnv(base);
      expect(e.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('272000');
      expect(e.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('272000');
    });

    it('a [1m] id marker is a one-million window unless the tier or the profile sets its own', () => {
      const marked = fixture('marker', { models: { sonnet: { id: 'fixture-unknown[1m]' }, default: 'sonnet' } });
      expect(sessionEnv(marked).CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1000000');
      const explicit = fixture('marker-explicit', { models: { sonnet: { id: 'fixture-unknown[1m]', contextWindow: 300000 }, default: 'sonnet' } });
      expect(sessionEnv(explicit).CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('300000');
    });

    it('a default tier with no window of its own, no catalog entry and no marker sets no model window', () => {
      const base = fixture('no-window', { models: { sonnet: { id: 'fixture-unlisted' }, default: 'sonnet' } });
      const e = sessionEnv(base);
      expect(e).not.toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS');
      expect(e.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('200000');
    });

    it('describes each tier with its own window; both window variables take the smallest tier window', () => {
      const base = fixture('tiers', {
        models: { sonnet: { id: 'glm-5' }, haiku: { id: 'fixture-small', contextWindow: 128000 }, default: 'sonnet' },
        cache: fixtureCache({ 'glm-5': { context: 1000000 } }),
      });
      const e = sessionEnv(base);
      expect(e.ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION).toContain('context 1000000 tokens');
      expect(e.ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION).toContain('context 128000 tokens');
      expect(e.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('128000');
      expect(e.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('128000');
    });

    it('ignores a cache whose projection version is older or whose stamp is not a valid time', () => {
      const base = fixture('stale', {
        models: { sonnet: { id: 'fixture-big' }, default: 'sonnet' },
        cache: { ...fixtureCache({ 'fixture-big': { context: 1000000 } }), projectionVersion: 0 },
      });
      const e = sessionEnv(base);
      expect(e).not.toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS');
      expect(e.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('200000');
    });

    it('with the switch off the cache is not read and the environment is unchanged', () => {
      const base = fixture('off', {
        models: { sonnet: { id: 'glm-5' }, default: 'sonnet' },
        cache: fixtureCache({ 'glm-5': { context: 1000000 } }),
      });
      const e = sessionEnv(base, {});
      expect(e).not.toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS');
      expect(e.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('200000');
      expect(e.ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION).toContain('context 200000 tokens');
    });

    it('a per-tier maxOutput or input is not read: the tier keeps its context window and nothing else from the catalog', () => {
      const base = fixture('tier-limits', {
        models: { sonnet: { id: 'glm-5', maxOutput: 32000, input: 900000 }, default: 'sonnet' },
        cache: fixtureCache({ 'glm-5': { context: 1000000, output: 131072 } }),
      });
      const { profile: p } = profile.loadProfile({ ...base, ...SWITCHES });
      expect(p.windows.sonnet).toEqual({ contextWindow: 1000000, fallback: false });
      expect(p.models.sonnet).not.toHaveProperty('maxOutput');
      expect(p.models.sonnet).not.toHaveProperty('input');
    });

    it('the new variable is in the deny-list of non-provider processes even with the switch off', () => {
      expect(env.DENY_ENV).toContain('CLAUDE_CODE_MAX_CONTEXT_TOKENS');
    });
  });

  describe('wire API of the tiers', () => {
    it('a profile whose tiers mix anthropic and a translated wireApi is a profile error that names the tier', () => {
      const base = fixture('mixed', {
        models: {
          opus: { id: 'fixture-opus', wireApi: 'chat-completions' },
          sonnet: { id: 'fixture-sonnet', wireApi: 'chat-completions' },
          haiku: { id: 'fixture-haiku', wireApi: 'anthropic' },
          default: 'opus',
        },
      });
      expect(() => profile.loadProfile(base)).toThrow(/models\.haiku\.wireApi/);
    });

    it('a profile that translates every tier loads, each tier keeping its own translated wireApi', () => {
      const base = fixture('all-translated', {
        models: {
          opus: { id: 'fixture-opus', wireApi: 'responses' },
          sonnet: { id: 'fixture-sonnet', wireApi: 'chat-completions' },
          haiku: { id: 'fixture-haiku', wireApi: 'chat-completions' },
          default: 'opus',
        },
      });
      const { profile: loaded } = profile.loadProfile(base);
      expect(loaded.models.opus.wireApi).toBe('responses');
      expect(loaded.models.haiku.wireApi).toBe('chat-completions');
    });
  });

  describe('refresh of the cache', () => {
    it('a partial payload keeps the bundled entries it does not list, and its own entries win', async () => {
      const dir = join(tmp.dir, 'partial');
      mkdirSync(dir, { recursive: true });
      const bundled = catalog.readBundledSnapshot().models;
      const known = Object.keys(bundled).find((key) => key !== 'glm-5');
      const partial = { zai: { models: withIds({ 'glm-5': model(1000000, 131072) }) } };
      expect(await catalog.refreshCatalog({ stateDir: dir, fetchImpl: fakeFetch(ok(partial)).fetchImpl, now: T0 })).toMatchObject({ status: 'updated', models: 1 });
      const cache = JSON.parse(readFileSync(catalog.cacheFile(dir), 'utf8'));
      expect(cache.models[known]).toEqual(bundled[known]);
      expect(cache.models['glm-5']).toEqual({ context: 1000000, output: 131072 });
    });

    it('downloads without a validator, skips the request for 24 h, then revalidates with the ETag and gets 304', async () => {
      const dir = join(tmp.dir, 'refresh');
      mkdirSync(dir, { recursive: true });
      const first = fakeFetch(ok(UPSTREAM, { etag: '"a"' }));
      expect(await catalog.refreshCatalog({ stateDir: dir, fetchImpl: first.fetchImpl, now: T0 })).toMatchObject({ status: 'updated' });
      expect(first.calls).toHaveLength(1);
      expect(first.calls[0].headers['If-None-Match']).toBeUndefined();

      const within = fakeFetch(ok(UPSTREAM, { etag: '"a"' }));
      expect(await catalog.refreshCatalog({ stateDir: dir, fetchImpl: within.fetchImpl, now: T0 + 23 * HOUR })).toMatchObject({ status: 'fresh' });
      expect(within.calls).toHaveLength(0);

      const later = fakeFetch(() => Promise.resolve(new Response(null, { status: 304 })));
      expect(await catalog.refreshCatalog({ stateDir: dir, fetchImpl: later.fetchImpl, now: T0 + 25 * HOUR })).toMatchObject({ status: 'revalidated' });
      expect(later.calls).toHaveLength(1);
      expect(later.calls[0].headers['If-None-Match']).toBe('"a"');
      expect(JSON.parse(readFileSync(catalog.cacheFile(dir), 'utf8')).fetchedAt).toBe(new Date(T0 + 25 * HOUR).toISOString());
    });

    it('a key that two providers answer with different limits loses its bundled entry in the refreshed cache', async () => {
      const dir = join(tmp.dir, 'conflict-refresh');
      mkdirSync(dir, { recursive: true });
      const bundled = catalog.readBundledSnapshot().models;
      const known = Object.keys(bundled).find((key) => key !== 'glm-5');
      const conflict = { zai: { models: withIds({ [known]: model(128000, 8192), 'glm-5': model(1000000, 131072) }) }, alibaba: { models: withIds({ [known]: model(256000, 8192) }) } };
      expect(await catalog.refreshCatalog({ stateDir: dir, fetchImpl: fakeFetch(ok(conflict)).fetchImpl, now: T0 })).toMatchObject({ status: 'updated' });
      const cache = JSON.parse(readFileSync(catalog.cacheFile(dir), 'utf8'));
      expect(cache.models).not.toHaveProperty(known);
      expect(cache.models['glm-5']).toEqual({ context: 1000000, output: 131072 });
    });

    it('a failed refresh is not retried within 24 h: a later start with both switches on starts nothing', async () => {
      const dir = join(tmp.dir, 'throttle');
      mkdirSync(dir, { recursive: true });
      const now = Date.now();
      expect(await catalog.refreshCatalog({ stateDir: dir, fetchImpl: fakeFetch(ok({})).fetchImpl, now })).toMatchObject({ status: 'failed' });
      expect(JSON.parse(readFileSync(catalog.attemptFile(dir), 'utf8')).attemptedAt).toBe(new Date(now).toISOString());
      expect(catalog.startCatalogRefresh({ OMC_PROVIDER_MODEL_CATALOG: '1', OMC_PROVIDER_MODEL_CATALOG_REFRESH: '1' }, dir)).toBe(false);
    });

    it('a silent upstream ends at the timeout with status failed and leaves the cache as it was', async () => {
      const dir = join(tmp.dir, 'silent');
      mkdirSync(join(dir, 'catalog'), { recursive: true });
      writeFileSync(catalog.cacheFile(dir), JSON.stringify(fixtureCache({ 'fixture-big': { context: 1000000 } }, new Date(T0).toISOString())));
      const before = readFileSync(catalog.cacheFile(dir), 'utf8');
      const silent = fakeFetch(() => new Promise(() => {}));
      const started = Date.now();
      const result = await catalog.refreshCatalog({ stateDir: dir, fetchImpl: silent.fetchImpl, now: T0 + 30 * HOUR, timeoutMs: 200 });
      expect(result.status).toBe('failed');
      expect(Date.now() - started).toBeLessThan(5000);
      expect(readFileSync(catalog.cacheFile(dir), 'utf8')).toBe(before);
    });

    it('each rejected download fails with its own reason and leaves the cache as it was', async () => {
      const dir = join(tmp.dir, 'reject');
      mkdirSync(join(dir, 'catalog'), { recursive: true });
      writeFileSync(catalog.cacheFile(dir), JSON.stringify(fixtureCache({ 'fixture-big': { context: 1000000 } }, new Date(T0).toISOString())));
      const before = readFileSync(catalog.cacheFile(dir), 'utf8');
      // Each refused download comes 25 h after the previous attempt, so the interval after a failure never holds it back.
      let at = T0 + 30 * HOUR;
      const refuse = async (responder) => {
        at += 25 * HOUR;
        const result = await catalog.refreshCatalog({ stateDir: dir, fetchImpl: fakeFetch(responder).fetchImpl, now: at });
        expect(result.status).toBe('failed');
        expect(readFileSync(catalog.cacheFile(dir), 'utf8')).toBe(before);
        return result.reason;
      };
      const LIMIT = 16 * 1024 * 1024;
      // A valid payload that only the declared length makes too large: without the check the body parses and is accepted.
      expect(await refuse(ok(UPSTREAM, { 'content-length': String(LIMIT + 1) }))).toMatch(/too large/);
      // A valid payload, padded past the limit with no declared length: only the streamed count can stop it.
      const padded = new TextEncoder().encode(`${JSON.stringify(UPSTREAM)}${' '.repeat(LIMIT + 1)}`);
      const stream = () => new ReadableStream({ start(controller) { controller.enqueue(padded); controller.close(); } });
      expect(await refuse(() => Promise.resolve(new Response(stream(), { status: 200 })))).toMatch(/too large/);
      // A truncated body fails in the parser.
      expect(await refuse(() => Promise.resolve(new Response('{"zai":', { status: 200 })))).toBeTruthy();
      // An answer without a body.
      expect(await refuse(() => Promise.resolve(new Response(null, { status: 200 })))).toMatch(/without a body/);
      // A complete payload with no usable model.
      expect(await refuse(ok({}))).toMatch(/no usable models/);
    });

    it('a conflicting key has no entry after a refresh, even when the bundled snapshot has one', async () => {
      const dir = join(tmp.dir, 'conflict-refresh');
      mkdirSync(dir, { recursive: true });
      const known = Object.keys(catalog.readBundledSnapshot().models)[0];
      expect(known).toBeDefined();
      const payload = {
        zai: { models: withIds({ 'glm-5': model(1000000, 131072), [known]: model(128000, 8192) }) },
        alibaba: { models: withIds({ [known]: model(256000, 8192) }) },
      };
      expect(await catalog.refreshCatalog({ stateDir: dir, fetchImpl: fakeFetch(ok(payload)).fetchImpl, now: T0 })).toMatchObject({ status: 'updated', models: 1 });
      const cache = JSON.parse(readFileSync(catalog.cacheFile(dir), 'utf8'));
      expect(cache.models).not.toHaveProperty(known);
      expect(cache.models['glm-5']).toEqual({ context: 1000000, output: 131072 });
    });

    it('a failed attempt starts the 24 h interval as well, also when no cache exists', async () => {
      const dir = join(tmp.dir, 'failed-attempt');
      mkdirSync(dir, { recursive: true });
      const broken = fakeFetch(() => Promise.resolve(new Response('{"zai":', { status: 200 })));
      expect(await catalog.refreshCatalog({ stateDir: dir, fetchImpl: broken.fetchImpl, now: T0 })).toMatchObject({ status: 'failed' });
      expect(broken.calls).toHaveLength(1);
      expect(existsSync(catalog.cacheFile(dir))).toBe(false);

      const next = fakeFetch(ok(UPSTREAM));
      expect(await catalog.refreshCatalog({ stateDir: dir, fetchImpl: next.fetchImpl, now: T0 + 23 * HOUR })).toMatchObject({ status: 'fresh' });
      expect(next.calls).toHaveLength(0);
      expect(await catalog.refreshCatalog({ stateDir: dir, fetchImpl: next.fetchImpl, now: T0 + 25 * HOUR })).toMatchObject({ status: 'updated' });
      expect(next.calls).toHaveLength(1);
    });

    it('a stamp of a failed attempt that is ahead of the clock does not block the refresh', async () => {
      const dir = join(tmp.dir, 'future-attempt');
      mkdirSync(join(dir, 'catalog'), { recursive: true });
      writeFileSync(catalog.attemptFile(dir), JSON.stringify({ attemptedAt: new Date(T0 + 100 * HOUR).toISOString() }));
      const after = fakeFetch(ok(UPSTREAM));
      expect(await catalog.refreshCatalog({ stateDir: dir, fetchImpl: after.fetchImpl, now: T0 })).toMatchObject({ status: 'updated' });
      expect(after.calls).toHaveLength(1);
    });

    it('takes the registry address from OMC_PROVIDER_MODEL_CATALOG_URL only for a loopback http or https URL', () => {
      expect(catalog.refreshUrl({})).toBe(catalog.MODELS_DEV_URL);
      expect(catalog.refreshUrl({ OMC_PROVIDER_MODEL_CATALOG_URL: '  ' })).toBe(catalog.MODELS_DEV_URL);
      for (const loopback of ['http://127.0.0.1:9/api.json', 'http://localhost:9/api.json', 'https://[::1]:9/api.json']) {
        expect(catalog.refreshUrl({ OMC_PROVIDER_MODEL_CATALOG_URL: loopback })).toBe(loopback);
      }
      for (const foreign of ['https://example.com/api.json', 'http://127.0.0.1.example.com/api.json', 'ftp://127.0.0.1/api.json', 'not a url']) {
        expect(catalog.refreshUrl({ OMC_PROVIDER_MODEL_CATALOG_URL: foreign })).toBe(catalog.MODELS_DEV_URL);
      }
    });

    it('starts nothing unless both the catalog and its refresh switch are on', () => {
      const dir = join(tmp.dir, 'switches');
      mkdirSync(dir, { recursive: true });
      expect(catalog.startCatalogRefresh({}, dir)).toBe(false);
      expect(catalog.startCatalogRefresh({ OMC_PROVIDER_MODEL_CATALOG_REFRESH: '1' }, dir)).toBe(false);
      expect(catalog.startCatalogRefresh({ OMC_PROVIDER_MODEL_CATALOG: '1' }, dir)).toBe(false);
      expect(existsSync(catalog.cacheFile(dir))).toBe(false);
    });
  });
});
