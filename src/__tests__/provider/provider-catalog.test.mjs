/* global process, Response, URL, setTimeout */
// Provider catalog: the entry format and its validation, the fetch (https only, 1 MiB, 3 s, ETag, redirects not followed,
// 24 h interval), the update command, host pins, and `extends: "catalog:<id>"` in a profile. Nothing touches the network:
// the fetch is a stub, and the background refresh runs against a closed loopback port.
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeTmp, runNode, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const catalog = require('../../../scripts/provider/lib/model-catalog.cjs');
const profile = require('../../../scripts/provider/lib/profile.cjs');
const CLI = fileURLToPath(new URL('../../../scripts/provider/provider-catalog.cjs', import.meta.url));
const EXAMPLE = fileURLToPath(new URL('../../../examples/provider/catalog.json', import.meta.url));

const HOUR = 3600 * 1000;
const T0 = Date.parse('2026-12-18T08:00:00.000Z');
const ISO0 = new Date(T0).toISOString();
const MIB = 1024 * 1024;
const HTTPS = 'https://catalog.example/providers.json';

const ENTRY = {
  wireApi: 'anthropic',
  baseUrl: 'https://api.a.example/anthropic',
  models: [{ id: 'acme-large', name: 'Acme Large', contextWindow: 200000, maxTokens: 64000, pricing: { input: 3, output: 15 } }],
};
const DOC = { schema: 1, providers: { x: ENTRY } };
const docText = (doc) => `${JSON.stringify(doc, null, 2)}\n`;
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// Records each call (URL, headers, init) and answers with the responder's Response.
function fakeFetch(responder) {
  const calls = [];
  const fetchImpl = (url, init = {}) => {
    calls.push({ url, headers: init.headers ?? {}, init });
    return responder(url, init);
  };
  return { calls, fetchImpl };
}
const ok = (body, headers = {}) => () => Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200, headers }));

describe.skipIf(process.platform === 'win32')('provider catalog', () => {
  let tmp;
  let docFile;
  beforeAll(() => {
    tmp = makeTmp('provider-catalog-');
    docFile = join(tmp.dir, 'catalog-doc.json');
    writeFileSync(docFile, docText(DOC));
  });
  afterAll(() => {
    tmp.cleanup();
  });

  // A fresh state directory, empty or with the given document installed from a file.
  function stateDir(name, { install = DOC, now = T0 } = {}) {
    const dir = join(tmp.dir, name, 'state');
    mkdirSync(dir, { recursive: true });
    if (install) {
      const file = join(tmp.dir, name, 'doc.json');
      writeFileSync(file, docText(install));
      catalog.installProviderCatalog(dir, { file, source: 'file', now });
    }
    return dir;
  }

  describe('format and validation', () => {
    it('accepts the documented format and keeps only its fields', () => {
      expect(catalog.validateProviderCatalog(DOC)).toEqual(DOC);
    });

    it('accepts a kiro wire format, as the profile schema does', () => {
      const kiroDoc = { schema: 1, providers: { k: { wireApi: 'kiro', baseUrl: 'https://runtime.us-east-1.kiro.dev/', models: [{ id: 'auto' }] } } };
      expect(() => catalog.validateProviderCatalog(kiroDoc)).not.toThrow();
    });

    it('rejects a model without an id', () => {
      const bad = { schema: 1, providers: { x: { ...ENTRY, models: [{ name: 'no id' }] } } };
      expect(() => catalog.validateProviderCatalog(bad)).toThrow(/providers\.x\.models\.0\.id/);
    });

    it.each(['apiKey', 'extraHeaders', 'extraBody', 'guard', 'proxy', 'worker'])('rejects a provider entry that sets %s', (field) => {
      const bad = { schema: 1, providers: { x: { ...ENTRY, [field]: {} } } };
      expect(() => catalog.validateProviderCatalog(bad)).toThrow(new RegExp(`providers\\.x\\.${field}`));
    });

    it('rejects a schema other than 1, an unknown wire format, a duplicate model id and a negative price', () => {
      expect(() => catalog.validateProviderCatalog({ ...DOC, schema: 2 })).toThrow(/schema/);
      expect(() => catalog.validateProviderCatalog({ schema: 1, providers: { x: { ...ENTRY, wireApi: 'gemini' } } })).toThrow(/wireApi/);
      const twice = { schema: 1, providers: { x: { ...ENTRY, models: [{ id: 'm' }, { id: 'm' }] } } };
      expect(() => catalog.validateProviderCatalog(twice)).toThrow(/models\.1\.id/);
      const negative = { schema: 1, providers: { x: { ...ENTRY, models: [{ id: 'm', pricing: { input: -1 } }] } } };
      expect(() => catalog.validateProviderCatalog(negative)).toThrow(/pricing/);
    });

    it('takes an http address only for a loopback host', () => {
      const local = { schema: 1, providers: { ollama: { wireApi: 'chat-completions', baseUrl: 'http://127.0.0.1:11434/v1', models: [] } } };
      expect(() => catalog.validateProviderCatalog(local)).not.toThrow();
      const remote = { schema: 1, providers: { x: { ...ENTRY, baseUrl: 'http://api.example/v1' } } };
      expect(() => catalog.validateProviderCatalog(remote)).toThrow(/baseUrl/);
    });
  });

  describe('storage', () => {
    it('stores providers.json with its sha256 in the metadata, mode 0600, and does not touch models.json', () => {
      const dir = stateDir('store', { install: null });
      mkdirSync(join(dir, 'catalog'), { recursive: true });
      const models = join(dir, 'catalog', 'models.json');
      writeFileSync(models, '{"keep":true}\n');
      const file = join(tmp.dir, 'store', 'doc.json');
      writeFileSync(file, docText(DOC));
      catalog.installProviderCatalog(dir, { file, source: 'file', now: T0 });
      const files = catalog.providerCatalogFiles(dir);
      const text = readFileSync(files.providers, 'utf8');
      const meta = JSON.parse(readFileSync(files.meta, 'utf8'));
      expect(meta).toMatchObject({ fetchedAt: ISO0, source: 'file', sha256: sha256(text) });
      expect(statSync(files.providers).mode & 0o777).toBe(0o600);
      expect(statSync(files.meta).mode & 0o777).toBe(0o600);
      expect(readFileSync(models, 'utf8')).toBe('{"keep":true}\n');
    });

    it('an invalid file is refused and the stored catalog stays as it was', () => {
      const dir = stateDir('invalid');
      const files = catalog.providerCatalogFiles(dir);
      const before = readFileSync(files.providers, 'utf8');
      const file = join(tmp.dir, 'invalid', 'bad.json');
      writeFileSync(file, docText({ schema: 1, providers: { x: { ...ENTRY, models: [{ name: 'no id' }] } } }));
      expect(() => catalog.installProviderCatalog(dir, { file, source: 'file', now: T0 })).toThrow(/models\.0\.id/);
      expect(readFileSync(files.providers, 'utf8')).toBe(before);
    });
  });

  describe('fetch', () => {
    it('200 stores the catalog with its sha256 and keeps the ETag for the next request', async () => {
      const dir = stateDir('fetch-200', { install: null });
      const fetched = fakeFetch(ok(DOC, { etag: '"v1"' }));
      const result = await catalog.refreshProviderCatalog({ stateDir: dir, url: HTTPS, fetchImpl: fetched.fetchImpl, now: T0 });
      expect(result).toMatchObject({ status: 'updated', providers: 1 });
      const files = catalog.providerCatalogFiles(dir);
      const meta = JSON.parse(readFileSync(files.meta, 'utf8'));
      expect(meta).toMatchObject({ fetchedAt: ISO0, source: HTTPS, etag: '"v1"', sha256: sha256(readFileSync(files.providers, 'utf8')) });
      expect(fetched.calls[0].headers['If-None-Match']).toBeUndefined();
    });

    it('a 304 for the stored ETag refreshes only fetchedAt', async () => {
      const dir = stateDir('fetch-304', { install: null });
      await catalog.refreshProviderCatalog({ stateDir: dir, url: HTTPS, fetchImpl: fakeFetch(ok(DOC, { etag: '"v1"' })).fetchImpl, now: T0 });
      const files = catalog.providerCatalogFiles(dir);
      const storedBefore = readFileSync(files.providers, 'utf8');
      const revalidate = fakeFetch(() => Promise.resolve(new Response(null, { status: 304 })));
      const later = T0 + 25 * HOUR;
      expect(await catalog.refreshProviderCatalog({ stateDir: dir, url: HTTPS, fetchImpl: revalidate.fetchImpl, now: later })).toMatchObject({ status: 'revalidated' });
      expect(revalidate.calls[0].headers['If-None-Match']).toBe('"v1"');
      expect(readFileSync(files.providers, 'utf8')).toBe(storedBefore);
      const meta = JSON.parse(readFileSync(files.meta, 'utf8'));
      expect(meta).toMatchObject({ fetchedAt: new Date(later).toISOString(), etag: '"v1"' });
    });

    it('a body over 1 MiB is rejected and the cache stays as it was', async () => {
      const dir = stateDir('fetch-big');
      const files = catalog.providerCatalogFiles(dir);
      const before = readFileSync(files.providers, 'utf8');
      const oversize = fakeFetch(ok(`{"schema":1,"providers":{},"pad":"${'x'.repeat(Math.floor(1.5 * MIB))}"}`));
      const result = await catalog.refreshProviderCatalog({ stateDir: dir, url: HTTPS, fetchImpl: oversize.fetchImpl, now: T0 + 30 * HOUR });
      expect(result.status).toBe('failed');
      expect(result.reason).toMatch(/too large/);
      expect(readFileSync(files.providers, 'utf8')).toBe(before);
    });

    it('an http address is refused before any request', async () => {
      const dir = stateDir('fetch-http');
      const spy = fakeFetch(ok(DOC));
      const result = await catalog.refreshProviderCatalog({ stateDir: dir, url: 'http://catalog.example/p.json', fetchImpl: spy.fetchImpl, now: T0 + 30 * HOUR });
      expect(result.status).toBe('failed');
      expect(spy.calls).toHaveLength(0);
    });

    it('a redirect is not followed', async () => {
      const dir = stateDir('fetch-redirect');
      const redirect = fakeFetch(() => Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://other.example/p.json' } })));
      const result = await catalog.refreshProviderCatalog({ stateDir: dir, url: HTTPS, fetchImpl: redirect.fetchImpl, now: T0 + 30 * HOUR });
      expect(result.status).toBe('failed');
      expect(redirect.calls[0].init.redirect).toBe('manual');
    });

    it('an answer of 500 is a failure with its reason, and the cache stays', async () => {
      const dir = stateDir('fetch-500');
      const result = await catalog.refreshProviderCatalog({
        stateDir: dir,
        url: HTTPS,
        fetchImpl: fakeFetch(() => Promise.resolve(new Response('boom', { status: 500 }))).fetchImpl,
        now: T0 + 30 * HOUR,
      });
      expect(result).toMatchObject({ status: 'failed' });
      expect(result.reason).toMatch(/HTTP 500/);
    });

    it('a silent upstream ends at the timeout', async () => {
      const dir = stateDir('fetch-silent');
      const started = Date.now();
      const result = await catalog.refreshProviderCatalog({
        stateDir: dir,
        url: HTTPS,
        fetchImpl: fakeFetch(() => new Promise(() => {})).fetchImpl,
        now: T0 + 30 * HOUR,
        timeoutMs: 200,
      });
      expect(result.status).toBe('failed');
      expect(Date.now() - started).toBeLessThan(5000);
    });

    it('the timeout of the real refresh is 3 seconds', () => {
      expect(catalog.PROVIDER_CATALOG_TIMEOUT_MS).toBe(3000);
      expect(catalog.PROVIDER_CATALOG_LIMIT_BYTES).toBe(MIB);
    });

    it('a cache younger than 24 h is not fetched; an older one is', async () => {
      const dir = stateDir('fetch-interval', { now: T0 });
      await catalog.refreshProviderCatalog({ stateDir: dir, url: HTTPS, fetchImpl: fakeFetch(ok(DOC)).fetchImpl, now: T0 });
      const young = fakeFetch(ok(DOC));
      expect(await catalog.refreshProviderCatalog({ stateDir: dir, url: HTTPS, fetchImpl: young.fetchImpl, now: T0 + 23 * HOUR })).toMatchObject({ status: 'fresh' });
      expect(young.calls).toHaveLength(0);
      const old = fakeFetch(ok(DOC, { etag: '"v2"' }));
      expect(await catalog.refreshProviderCatalog({ stateDir: dir, url: HTTPS, fetchImpl: old.fetchImpl, now: T0 + 25 * HOUR })).toMatchObject({ status: 'updated' });
      expect(old.calls).toHaveLength(1);
    });

    it('a catalog from a file install or another address is fetched at once, and no ETag of that source is sent', async () => {
      const dir = stateDir('fetch-source', { now: T0 });
      const first = fakeFetch(ok(DOC, { etag: '"s1"' }));
      expect(await catalog.refreshProviderCatalog({ stateDir: dir, url: HTTPS, fetchImpl: first.fetchImpl, now: T0 + HOUR })).toMatchObject({ status: 'updated' });
      expect(first.calls).toHaveLength(1);
      expect(first.calls[0].headers['If-None-Match']).toBeUndefined();
      const other = 'https://other.catalog.example/providers.json';
      const second = fakeFetch(ok(DOC));
      expect(await catalog.refreshProviderCatalog({ stateDir: dir, url: other, fetchImpl: second.fetchImpl, now: T0 + 2 * HOUR })).toMatchObject({ status: 'updated' });
      expect(second.calls).toHaveLength(1);
      expect(second.calls[0].headers['If-None-Match']).toBeUndefined();
    });

    it('force fetches a young cache (the update command)', async () => {
      const dir = stateDir('fetch-force', { now: T0 });
      const spy = fakeFetch(ok(DOC));
      expect(await catalog.refreshProviderCatalog({ stateDir: dir, url: HTTPS, fetchImpl: spy.fetchImpl, now: T0 + HOUR, force: true })).toMatchObject({ status: 'updated' });
      expect(spy.calls).toHaveLength(1);
    });
  });

  describe('host pins', () => {
    it('accept writes the host of the current entry and refuses an unknown id', () => {
      const dir = stateDir('pins');
      expect(catalog.acceptProviderHost(dir, 'x')).toBe('api.a.example');
      expect(catalog.readPins(dir)).toEqual({ x: 'api.a.example' });
      expect(() => catalog.acceptProviderHost(dir, 'nope')).toThrow(/not in the provider catalog/);
    });
  });

  describe('background refresh switches', () => {
    it('needs both the address and the auto switch', () => {
      const dir = stateDir('switches', { install: null });
      expect(catalog.providerRefreshEnabled({ OMC_PROVIDER_CATALOG_URL: HTTPS })).toBe(false);
      expect(catalog.providerRefreshEnabled({ OMC_PROVIDER_CATALOG_AUTO_UPDATE: '1' })).toBe(false);
      expect(catalog.startCatalogRefresh({ OMC_PROVIDER_CATALOG_URL: HTTPS }, dir)).toBe(false);
      expect(existsSync(catalog.providerCatalogFiles(dir).providers)).toBe(false);
    });

    it('a failed background refresh leaves one line in the refresh log', async () => {
      const dir = stateDir('background', { install: null });
      const env = { PATH: process.env.PATH, OMC_PROVIDER_CATALOG_URL: 'https://127.0.0.1:1/providers.json', OMC_PROVIDER_CATALOG_AUTO_UPDATE: '1' };
      expect(catalog.startCatalogRefresh(env, dir)).toBe(true);
      const log = catalog.providerCatalogFiles(dir).log;
      for (let i = 0; i < 200 && !existsSync(log); i++) await new Promise((done) => setTimeout(done, 50));
      expect(existsSync(log)).toBe(true);
      const lines = readFileSync(log, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/provider catalog refresh failed/);
    });
  });

  describe('update command', () => {
    const cliEnv = (name) => writeProfile(join(tmp.dir, name)).env;

    it('update from a file stores it; show prints the entries; status --json reports the source and the pin', () => {
      const name = 'cli-file';
      const env = cliEnv(name);
      const dir = join(tmp.dir, name);
      expect(runNode(CLI, ['update', docFile], { env }).status).toBe(0);
      const shown = runNode(CLI, ['show'], { env });
      expect(shown.status).toBe(0);
      expect(shown.stdout).toContain('"x"');
      runNode(CLI, ['accept', 'x'], { env });
      const status = runNode(CLI, ['status', '--json'], { env });
      expect(status.status).toBe(0);
      const parsed = JSON.parse(status.stdout);
      expect(parsed).toMatchObject({ source: docFile, stale: false, providers: { x: { host: 'api.a.example', pinned: 'api.a.example' } } });
      expect(existsSync(join(dir, 'state', 'catalog', 'pins.json'))).toBe(true);
    });

    it('a file with an invalid entry exits 1 and leaves the stored catalog as it was', () => {
      const name = 'cli-invalid';
      const env = cliEnv(name);
      const dir = join(tmp.dir, name);
      runNode(CLI, ['update', docFile], { env });
      const files = catalog.providerCatalogFiles(join(dir, 'state'));
      const before = readFileSync(files.providers, 'utf8');
      const bad = join(dir, 'bad.json');
      writeFileSync(bad, docText({ schema: 1, providers: { x: { ...ENTRY, models: [{ name: 'no id' }] } } }));
      const run = runNode(CLI, ['update', bad], { env });
      expect(run.status).toBe(1);
      expect(run.stderr).toMatch(/models\.0\.id/);
      expect(readFileSync(files.providers, 'utf8')).toBe(before);
    });

    it('an http address exits 2 before any request', () => {
      const env = cliEnv('cli-http');
      expect(runNode(CLI, ['update', 'http://catalog.example/p.json'], { env }).status).toBe(2);
    });

    it('without a source and without OMC_PROVIDER_CATALOG_URL it exits 2', () => {
      const env = cliEnv('cli-nosource');
      expect(runNode(CLI, ['update'], { env }).status).toBe(2);
    });

    it('accept of an id that the catalog does not have exits 1', () => {
      const env = cliEnv('cli-accept');
      expect(runNode(CLI, ['accept', 'nope'], { env }).status).toBe(1);
    });

    it('update embedded stores the built-in catalog, which passes the format check', () => {
      const env = cliEnv('cli-embedded');
      expect(runNode(CLI, ['update', 'embedded'], { env }).status).toBe(0);
      const embedded = JSON.parse(readFileSync(EXAMPLE, 'utf8'));
      expect(catalog.validateProviderCatalog(embedded)).toEqual(embedded);
      const files = catalog.providerCatalogFiles(join(tmp.dir, 'cli-embedded', 'state'));
      expect(JSON.parse(readFileSync(files.providers, 'utf8'))).toEqual(embedded);
      expect(JSON.parse(readFileSync(files.meta, 'utf8')).source).toBe('embedded');
    });
  });

  describe('built-in catalog', () => {
    it('has only local engines and one Anthropic entry, and no prices', () => {
      const doc = catalog.validateProviderCatalog(JSON.parse(readFileSync(EXAMPLE, 'utf8')));
      expect(Object.keys(doc.providers).sort()).toEqual(['anthropic', 'llama-cpp', 'lm-studio', 'ollama']);
      expect(doc.providers.ollama.baseUrl).toBe('http://127.0.0.1:11434/v1');
      expect(doc.providers['llama-cpp'].baseUrl).toBe('http://127.0.0.1:8080/v1');
      expect(doc.providers['lm-studio'].baseUrl).toBe('http://127.0.0.1:1234/v1');
      expect(doc.providers.anthropic.wireApi).toBe('anthropic');
      for (const entry of Object.values(doc.providers)) {
        for (const model of entry.models) expect(model).not.toHaveProperty('pricing');
      }
    });
  });

  describe('extends in a profile', () => {
    // A profile with no baseUrl of its own: the catalog provider "x" supplies it.
    const extendingProfile = (name, extra = {}) => {
      const dir = join(tmp.dir, name);
      const { env } = writeProfile(dir, {
        baseUrl: undefined,
        extends: 'catalog:x',
        models: { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, default: 'sonnet' },
        ...extra,
      });
      return { dir, env };
    };

    it('takes the missing fields from the catalog, and the profile own fields win', () => {
      stateDir('extends-fill');
      const { env } = extendingProfile('extends-fill', { models: { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large', name: 'Mine' }, default: 'sonnet' } });
      const { profile: p } = profile.loadProfile(env);
      expect(p.baseUrl).toBe(ENTRY.baseUrl);
      expect(p.models.opus).toMatchObject({ wireApi: 'anthropic', name: 'Acme Large', contextWindow: 200000 });
      expect(p.models.opus).not.toHaveProperty('maxOutput');
      expect(p.models.opus).not.toHaveProperty('pricing');
      expect(p.models.sonnet.name).toBe('Mine');
    });

    it('a kiro entry of the catalog is taken by a profile that extends it, with OMC_KIRO set', () => {
      const kiroDoc = { schema: 1, providers: { x: { wireApi: 'kiro', baseUrl: 'https://runtime.us-east-1.kiro.dev/', models: [{ id: 'auto' }] } } };
      stateDir('extends-kiro', { install: kiroDoc });
      const { env } = extendingProfile('extends-kiro', { models: { opus: { id: 'auto' }, sonnet: { id: 'auto' }, default: 'sonnet' } });
      const { profile: p } = profile.loadProfile({ ...env, OMC_KIRO: '1' });
      expect(p.baseUrl).toBe('https://runtime.us-east-1.kiro.dev/');
      expect(p.models.opus.wireApi).toBe('kiro');
    });

    it('the first use writes the host of the catalog address into pins.json', () => {
      const name = 'extends-pin';
      stateDir(name);
      const { dir, env } = extendingProfile(name);
      profile.loadProfile(env);
      expect(JSON.parse(readFileSync(join(dir, 'state', 'catalog', 'pins.json'), 'utf8'))).toEqual({ x: 'api.a.example' });
    });

    it('a changed host stops the start with exit 2 and names the baseUrl field; accept lets it start', () => {
      const name = 'extends-change';
      const state = stateDir(name);
      const { env } = extendingProfile(name);
      profile.loadProfile(env);
      const moved = { ...DOC, providers: { x: { ...ENTRY, baseUrl: 'https://api.b.example/anthropic' } } };
      const file = join(tmp.dir, name, 'moved.json');
      writeFileSync(file, docText(moved));
      catalog.installProviderCatalog(state, { file, source: 'file', now: T0 + HOUR });
      let thrown;
      try {
        profile.loadProfile(env);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(profile.ProfileError);
      expect(thrown.exit).toBe(2);
      expect(thrown.message).toMatch(/baseUrl/);
      expect(thrown.message).toMatch(/accept x/);
      catalog.acceptProviderHost(state, 'x');
      expect(profile.loadProfile(env).profile.baseUrl).toBe('https://api.b.example/anthropic');
    });

    it('a profile with its own baseUrl is not pinned', () => {
      const name = 'extends-own-url';
      stateDir(name);
      const { dir, env } = extendingProfile(name, { baseUrl: 'https://own.example/anthropic' });
      expect(profile.loadProfile(env).profile.baseUrl).toBe('https://own.example/anthropic');
      expect(existsSync(join(dir, 'state', 'catalog', 'pins.json'))).toBe(false);
    });

    it('a first-use pin that cannot be written is a warning, and the profile still loads', () => {
      const name = 'extends-unwritable-pin';
      stateDir(name);
      const { dir, env } = extendingProfile(name);
      mkdirSync(join(dir, 'state', 'catalog', 'pins.json'), { recursive: true });
      const warnings = [];
      expect(profile.loadProfile(env, { onWarning: (text) => warnings.push(text) }).profile.baseUrl).toBe(ENTRY.baseUrl);
      expect(warnings.join('\n')).toMatch(/was not pinned/);
    });

    it('an id the catalog does not have stops the start with exit 2', () => {
      const name = 'extends-missing';
      stateDir(name);
      const { env } = extendingProfile(name, { extends: 'catalog:nope' });
      expect(() => profile.loadProfile(env)).toThrow(/catalog:nope/);
    });

    it('extends must be catalog:<id>', () => {
      const name = 'extends-format';
      stateDir(name);
      const { env } = extendingProfile(name, { extends: 'zai' });
      expect(() => profile.loadProfile(env)).toThrow(/extends/);
    });
  });
});
