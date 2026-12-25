// Jev endpoint profiles: OMC_JEV_ENDPOINT_PROFILE picks a kind "jev" profile of the endpoint registry, OMC_JEV_FALLBACK_PROFILE takes over
// while the shared breaker of the primary is open. The script side (scripts/lib/jev-profile.mjs, scripts/jev-resolve.mjs) and the
// hook copy (hooks/jev-compaction.mjs) must give the same answer for the same inputs.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { breakerSettings } from '../../scripts/lib/jev-breaker.mjs';
import { jevEnvWithProfile, jevRegistryText, resolveJevProfile } from '../../scripts/lib/jev-profile.mjs';
import { jevMayAsk, resolveRequest } from '../../scripts/jev-resolve.mjs';
import { jevModeFor } from '../../scripts/lib/jev-shadow.mjs';
import { readConfig, resolveJevProfile as hookResolveJevProfile } from '../../hooks/jev-compaction.mjs';
import { fakeDollar } from './jev-compaction-tail-harness.mjs';
import { parseJevConfig, parseJevCore } from '../hooks/jev/config.js';
import { jevEnvironmentFromSettings } from '../hooks/jev/live-state.js';

const boxes = [];
afterAll(() => {
  for (const root of boxes) rmSync(root, { recursive: true, force: true });
});
function box() {
  const root = mkdtempSync(join(tmpdir(), 'jev-endpoint-profile-'));
  boxes.push(root);
  return root;
}

const DEFAULT_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
const KEYS = { OMC_ENDPOINT_KEY_1: 'k1', OMC_ENDPOINT_KEY_2: 'k2' };
const REGISTRY = JSON.stringify({
  primary: 'fast',
  fallback: 'slow',
  profiles: {
    fast: { kind: 'jev', baseUrl: 'http://localhost:9/fast/v1', model: 'm-fast', keySlots: [2] },
    slow: { kind: 'jev', baseUrl: 'http://localhost:9/slow/v1', model: 'm-slow', keySlots: [1] },
    other: { kind: 'openai-chat', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' },
    amb: { kind: 'jev', baseUrl: 'https://example.test/jev', model: 'm-amb' },
  },
});

const NO_KEY_REGISTRY = JSON.stringify({ profiles: { nokey: { kind: 'jev', baseUrl: 'https://nokey.example.test/v1', model: 'm-nokey' } } });

const QUESTIONS = { route: { type: 'choice', criteria: { haiku: 'simple', sonnet: 'standard', opus: 'complex' } } };

describe('Jev profile resolution', () => {
  it('without the profile variables the answer is the environment, as before', () => {
    expect(resolveJevProfile({}, REGISTRY, false)).toEqual({ endpoint: DEFAULT_ENDPOINT, model: 'jev-latest', key: undefined });
    expect(resolveJevProfile({ OMC_JEV_ENDPOINT: 'http://127.0.0.1:4015/x', OMC_JEV_MODEL: ' m ', TYPESAFE_API_KEY: 'tk' }, REGISTRY, false))
      .toEqual({ endpoint: 'http://127.0.0.1:4015/x', model: 'm', key: 'tk' });
    expect(resolveJevProfile({ TYPESAFE_API_KEY: 'tk' }, undefined, true)).toEqual({ endpoint: DEFAULT_ENDPOINT, model: 'jev-latest', key: 'tk' });
  });

  it('OMC_JEV_ENDPOINT_PROFILE takes the address, the model and the key slot of a kind jev profile', () => {
    expect(resolveJevProfile({ OMC_JEV_ENDPOINT_PROFILE: 'fast', ...KEYS }, REGISTRY, false)).toEqual({ endpoint: 'http://localhost:9/fast/v1', model: 'm-fast', key: 'k2', profile: 'fast' });
  });

  it('the fallback is taken only while the primary breaker is open', () => {
    const env = { OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_JEV_FALLBACK_PROFILE: 'slow', ...KEYS };
    expect(resolveJevProfile(env, REGISTRY, false)).toMatchObject({ profile: 'fast' });
    expect(resolveJevProfile(env, REGISTRY, true)).toEqual({ endpoint: 'http://localhost:9/slow/v1', model: 'm-slow', key: 'k1', profile: 'slow' });
  });

  it('a profile of another kind, a missing profile or a missing file leaves the default and says why', () => {
    expect(resolveJevProfile({ OMC_JEV_ENDPOINT_PROFILE: 'other' }, REGISTRY, false)).toMatchObject({ endpoint: DEFAULT_ENDPOINT, reason: 'profile_kind' });
    expect(resolveJevProfile({ OMC_JEV_ENDPOINT_PROFILE: 'nope' }, REGISTRY, false)).toMatchObject({ endpoint: DEFAULT_ENDPOINT, reason: 'profile_missing' });
    expect(resolveJevProfile({ OMC_JEV_ENDPOINT_PROFILE: 'fast' }, undefined, false)).toMatchObject({ endpoint: DEFAULT_ENDPOINT, reason: 'no_registry' });
  });

  it('a remote profile without keySlots is refused as ambiguous when two keys are set: no key is used, the default endpoint stays', () => {
    expect(resolveJevProfile({ OMC_JEV_ENDPOINT_PROFILE: 'amb', TYPESAFE_API_KEY: 'tk', ...KEYS }, REGISTRY, false))
      .toMatchObject({ endpoint: DEFAULT_ENDPOINT, key: undefined, reason: 'key_pool_ambiguous' });
  });

  it('a named profile that cannot be used sends no TYPESAFE_API_KEY to the default endpoint, in the library and in the hook copy', () => {
    const env = { OMC_JEV_ENDPOINT_PROFILE: 'nope', TYPESAFE_API_KEY: 'tk' };
    expect(resolveJevProfile(env, REGISTRY, false)).toMatchObject({ endpoint: DEFAULT_ENDPOINT, key: undefined, reason: 'profile_missing' });
    expect(hookResolveJevProfile(env, REGISTRY, false)).toMatchObject({ key: undefined, reason: 'profile_missing' });
  });

  it('the TypeScript configuration turns Jev off when a named profile cannot be used, even with TYPESAFE_API_KEY set', () => {
    const root = box();
    const file = join(root, 'endpoints.jsonc');
    writeFileSync(file, REGISTRY);
    expect(parseJevCore({ OMC_JEV_ENDPOINT_PROFILE: 'nope', TYPESAFE_API_KEY: 'tk', OMC_ENDPOINT_PROFILES_FILE: file }).apiKey).toBeNull();
  });

  it('a profile without a key on a loopback address keeps Jev open; jevMayAsk follows the chosen profile', () => {
    const env = { OMC_JEV_ENDPOINT_PROFILE: 'loop' };
    const text = JSON.stringify({ profiles: { loop: { kind: 'jev', baseUrl: 'http://127.0.0.1:9/jev', model: 'm' } } });
    const chosen = resolveJevProfile(env, text, false);
    expect(chosen).toMatchObject({ endpoint: 'http://127.0.0.1:9/jev', key: undefined, profile: 'loop' });
    expect(jevMayAsk(jevEnvWithProfile(env, chosen))).toBe(true);
    expect(jevMayAsk({ OMC_JEV_ENDPOINT: 'https://example.test/jev' })).toBe(false);
  });

  it('the hook copy gives the same answer as the library for the same inputs', () => {
    const inputs = [
      [{}, REGISTRY, false],
      [{ OMC_JEV_ENDPOINT_PROFILE: 'fast', ...KEYS }, REGISTRY, false],
      [{ OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_JEV_FALLBACK_PROFILE: 'slow', ...KEYS }, REGISTRY, true],
      [{ OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_JEV_FALLBACK_PROFILE: 'slow', ...KEYS }, REGISTRY, false],
      [{ OMC_JEV_ENDPOINT_PROFILE: 'nope' }, REGISTRY, false],
      [{ OMC_JEV_ENDPOINT_PROFILE: 'amb', ...KEYS }, REGISTRY, false],
      [{ OMC_JEV_FALLBACK_PROFILE: 'nope', TYPESAFE_API_KEY: 'tk' }, REGISTRY, true],
      [{ OMC_JEV_ENDPOINT_PROFILE: 'fast', ...KEYS }, null, false],
      [{ OMC_JEV_FALLBACK_PROFILE: 'nope', OMC_JEV_ENDPOINT_PROFILE: 'fast', ...KEYS }, REGISTRY, true],
    ];
    for (const [env, text, open] of inputs) {
      expect(hookResolveJevProfile(env, text, open)).toEqual(resolveJevProfile(env, text, open));
    }
  });

  it('resolveRequest posts to the chosen profile with its model and key', async () => {
    const dir = box();
    const file = join(dir, 'endpoints.jsonc');
    writeFileSync(file, REGISTRY);
    const sent = [];
    const fetchFn = async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization ?? null });
      return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) };
    };
    const env = { OMC_JEV: 'model-routing:active', OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_ENDPOINT_PROFILES_FILE: file, OMC_JEV_LOG_DIR: dir, ...KEYS };
    const result = await resolveRequest({ point: 'model-routing', state: { prompt: 'hi' }, questions: QUESTIONS, heuristic: 'sonnet' }, env, fetchFn);
    expect(result.mode).toBe('active');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: 'http://localhost:9/fast/v1', body: { model: 'm-fast' }, auth: 'Bearer k2' });
  });

  it('while the primary breaker is open the request goes to the fallback profile', async () => {
    const dir = box();
    const file = join(dir, 'endpoints.jsonc');
    writeFileSync(file, REGISTRY);
    const breakerDir = join(dir, 'breaker');
    const env = { OMC_JEV: 'model-routing:active', OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_JEV_FALLBACK_PROFILE: 'slow', OMC_ENDPOINT_PROFILES_FILE: file, OMC_JEV_LOG_DIR: dir, OMC_JEV_BREAKER: '1', OMC_JEV_BREAKER_DIR: breakerDir, ...KEYS };
    const scope = breakerSettings(env, 'http://localhost:9/fast/v1', 'k2').dir;
    mkdirSync(scope, { recursive: true });
    writeFileSync(join(scope, 'breaker.json'), JSON.stringify({ until: Date.now() + 60_000, reason: 'http-503', since: Date.now() }));
    const sent = [];
    const fetchFn = async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization ?? null });
      return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) };
    };
    await resolveRequest({ point: 'model-routing', state: { prompt: 'hi' }, questions: QUESTIONS, heuristic: 'sonnet' }, env, fetchFn);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: 'http://localhost:9/slow/v1', body: { model: 'm-slow' }, auth: 'Bearer k1' });
  });
});

describe('Jev profile refusals and gates', () => {
  const BAD = JSON.stringify({
    profiles: {
      plain: { kind: 'jev', baseUrl: 'http://serwer.lan/v1', model: 'm', keySlots: [1] },
      typo: { kind: 'jev', baseUrl: 'http://api.example.com/v1', model: 'm', keySlots: [1] },
      user: { kind: 'jev', baseUrl: 'https://user:pass@example.test/v1', model: 'm', keySlots: [1] },
      slot: { kind: 'jev', baseUrl: 'https://example.test/v1', model: 'm', keySlots: [9] },
      twice: { kind: 'jev', baseUrl: 'https://example.test/v1', model: 'm', keySlots: [1, 1] },
      nomodel: { kind: 'jev', baseUrl: 'https://example.test/v1' },
      kind: { kind: 'chat', baseUrl: 'https://example.test/v1', model: 'm' },
      loop: { kind: 'jev', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' },
    },
  });

  it('a profile the registry rules refuse is refused by the hook copy too, and a loopback profile takes no key', () => {
    for (const name of ['plain', 'typo', 'user', 'slot', 'twice', 'nomodel', 'kind']) {
      const env = { OMC_JEV_ENDPOINT_PROFILE: name, TYPESAFE_API_KEY: 'tk', ...KEYS };
      expect(resolveJevProfile(env, BAD, false), name).toMatchObject({ endpoint: DEFAULT_ENDPOINT, key: undefined, reason: 'registry_invalid' });
      expect(hookResolveJevProfile(env, BAD, false), name).toEqual(resolveJevProfile(env, BAD, false));
    }
    const loop = { OMC_JEV_ENDPOINT_PROFILE: 'loop', ...KEYS };
    expect(resolveJevProfile(loop, BAD, false)).toMatchObject({ endpoint: 'http://127.0.0.1:9/v1', profile: 'loop', key: undefined });
    expect(hookResolveJevProfile(loop, BAD, false)).toEqual(resolveJevProfile(loop, BAD, false));
  });

  it('a broken fallback with no primary reports its reason and sends nothing to the default address', () => {
    const env = { OMC_JEV_FALLBACK_PROFILE: 'nope', TYPESAFE_API_KEY: 'tk' };
    expect(resolveJevProfile(env, REGISTRY, true)).toMatchObject({ endpoint: DEFAULT_ENDPOINT, key: undefined, reason: 'profile_missing' });
    expect(resolveJevProfile(env, REGISTRY, false)).toEqual({ endpoint: DEFAULT_ENDPOINT, model: 'jev-latest', key: 'tk' });
  });

  it('the mode gate follows the chosen profile: a key of its slot, or a local profile without key, is enough', () => {
    const dir = box();
    const file = join(dir, 'endpoints.jsonc');
    writeFileSync(file, REGISTRY);
    const named = { OMC_JEV: 'model-routing:active', OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_ENDPOINT_PROFILES_FILE: file };
    expect(jevModeFor('model-routing', { ...named, OMC_ENDPOINT_KEY_2: 'k2' })).toBe('active');
    expect(jevModeFor('model-routing', named)).toBe('off');
    const loopFile = join(dir, 'loop.jsonc');
    writeFileSync(loopFile, JSON.stringify({ profiles: { loop: { kind: 'jev', baseUrl: 'http://127.0.0.1:9/jev', model: 'm' } } }));
    expect(jevModeFor('model-routing', { OMC_JEV: 'model-routing:active', OMC_JEV_ENDPOINT_PROFILE: 'loop', OMC_ENDPOINT_PROFILES_FILE: loopFile })).toBe('active');
  });

  it('a named profile that cannot be used turns the mode off, with TYPESAFE_API_KEY set and for a spawn mode too', async () => {
    const dir = box();
    const file = join(dir, 'endpoints.jsonc');
    writeFileSync(file, REGISTRY);
    const env = { OMC_JEV: 'model-routing:active', OMC_JEV_ENDPOINT_PROFILE: 'nope', TYPESAFE_API_KEY: 'tk', OMC_ENDPOINT_PROFILES_FILE: file, OMC_JEV_LOG_DIR: dir };
    expect(jevModeFor('model-routing', env)).toBe('off');
    const sent = [];
    const fetchFn = async (url) => {
      sent.push(url);
      return { ok: true, status: 200, json: async () => ({}) };
    };
    const result = await resolveRequest({ point: 'model-routing', spawnMode: 'active', state: { prompt: 'hi' }, questions: QUESTIONS, heuristic: 'sonnet' }, env, fetchFn);
    expect(result.mode).toBe('off');
    expect(sent).toHaveLength(0);
  });

  it('a registry path that is a directory is registry_invalid and never throws: the gate is off with Jev on or off', () => {
    const dir = box();
    const env = { OMC_JEV_ENDPOINT_PROFILE: 'fast', TYPESAFE_API_KEY: 'tk', ...KEYS, OMC_ENDPOINT_PROFILES_FILE: dir };
    expect(resolveJevProfile(env, jevRegistryText(env), false)).toMatchObject({ endpoint: DEFAULT_ENDPOINT, key: undefined, reason: 'registry_invalid' });
    expect(jevMayAsk(env)).toBe(false);
    expect(jevModeFor('model-routing', { ...env, OMC_JEV: 'model-routing:active' })).toBe('off');
    expect(jevModeFor('model-routing', { ...env, OMC_JEV: 'off' })).toBe('off');
  });

  it('a fallback-only profile with a closed breaker and no primary key sends nothing to the default address', async () => {
    const dir = box();
    const file = join(dir, 'endpoints.jsonc');
    writeFileSync(file, REGISTRY);
    const env = { OMC_JEV: 'model-routing:active', OMC_JEV_FALLBACK_PROFILE: 'slow', OMC_ENDPOINT_PROFILES_FILE: file, OMC_JEV_LOG_DIR: dir, OMC_JEV_BREAKER: '1', OMC_JEV_BREAKER_DIR: join(dir, 'breaker'), ...KEYS };
    expect(jevMayAsk(env)).toBe(false);
    expect(jevModeFor('model-routing', env)).toBe('off');
    const sent = [];
    const fetchFn = async (url) => {
      sent.push(url);
      return { ok: true, status: 200, json: async () => ({}) };
    };
    const result = await resolveRequest({ point: 'model-routing', state: { prompt: 'hi' }, questions: QUESTIONS, heuristic: 'sonnet' }, env, fetchFn);
    expect(result.mode).toBe('off');
    expect(sent).toHaveLength(0);
  });

  it('a fallback without a key does not take over while the primary breaker is open: the primary stays, and its breaker holds the call back', async () => {
    const dir = box();
    const file = join(dir, 'endpoints.jsonc');
    writeFileSync(file, NO_KEY_REGISTRY);
    const env = { OMC_JEV: 'model-routing:active', TYPESAFE_API_KEY: 'tk', OMC_JEV_FALLBACK_PROFILE: 'nokey', OMC_ENDPOINT_PROFILES_FILE: file, OMC_JEV_LOG_DIR: dir, OMC_JEV_BREAKER: '1', OMC_JEV_BREAKER_DIR: join(dir, 'breaker') };
    const scope = breakerSettings(env, DEFAULT_ENDPOINT, 'tk').dir;
    mkdirSync(scope, { recursive: true });
    writeFileSync(join(scope, 'breaker.json'), JSON.stringify({ until: Date.now() + 60_000, reason: 'http-503', since: Date.now() }));
    expect(jevMayAsk(env)).toBe(true);
    expect(jevModeFor('model-routing', env)).toBe('active');
    const sent = [];
    const fetchFn = async (url) => {
      sent.push(url);
      return { ok: true, status: 200, json: async () => ({}) };
    };
    const result = await resolveRequest({ point: 'model-routing', state: { prompt: 'hi' }, questions: QUESTIONS, heuristic: 'sonnet' }, env, fetchFn);
    expect(result.mode).toBe('circuit-open');
    expect(sent).toHaveLength(0);
  });

  it('the hook copy refuses the profile fields the scripts refuse: extraBody, reasoningEffort, batchSize and remoteOk', () => {
    const REFUSED = JSON.stringify({
      profiles: {
        body: { kind: 'jev', baseUrl: 'https://example.test/v1', model: 'm', keySlots: [1], extraBody: { authorization: 'x' } },
        request: { kind: 'jev', baseUrl: 'https://example.test/v1', model: 'm', keySlots: [1], extraBody: { messages: [] } },
        extra: { kind: 'jev', baseUrl: 'https://example.test/v1', model: 'm', keySlots: [1], extraBody: 'text' },
        effort: { kind: 'jev', baseUrl: 'https://example.test/v1', model: 'm', keySlots: [1], reasoningEffort: 'High 1' },
        batch: { kind: 'jev', baseUrl: 'https://example.test/v1', model: 'm', keySlots: [1], batchSize: 99 },
        remote: { kind: 'jev', baseUrl: 'https://example.test/v1', model: 'm', keySlots: [1], remoteOk: 'yes' },
      },
    });
    for (const name of ['body', 'request', 'extra', 'effort', 'batch', 'remote']) {
      const env = { OMC_JEV_ENDPOINT_PROFILE: name, TYPESAFE_API_KEY: 'tk', ...KEYS };
      expect(resolveJevProfile(env, REFUSED, false), name).toMatchObject({ endpoint: DEFAULT_ENDPOINT, key: undefined, reason: 'registry_invalid' });
      expect(hookResolveJevProfile(env, REFUSED, false), name).toEqual(resolveJevProfile(env, REFUSED, false));
    }
  });

  it('with Jev off the hook reads neither the registry nor the shared breaker', async () => {
    const run = fakeDollar({ env: { OMC_JEV: 'off', HOME: '/home/u', OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_JEV_FALLBACK_PROFILE: 'slow', OMC_JEV_BREAKER: '1', TYPESAFE_API_KEY: 'tk', ...KEYS } });
    run.files.set('/home/u/.config/claude-omc/endpoints.jsonc', REGISTRY);
    const reads = [];
    const read = run.$.fs.read;
    run.$.fs.read = async (path) => {
      reads.push(path);
      return read(path);
    };
    expect(await readConfig(run.$)).toMatchObject({ mode: 'off' });
    expect(reads).toEqual([]);
  });

  it('the hook reads a registry that exists but cannot be read as registry_invalid: with Jev on the key is blanked', async () => {
    const run = fakeDollar({ env: { OMC_JEV: 'compaction:active', HOME: '/home/u', OMC_JEV_ENDPOINT_PROFILE: 'fast', TYPESAFE_API_KEY: 'tk', ...KEYS } });
    run.files.set('/home/u/.config/claude-omc/endpoints.jsonc', REGISTRY);
    run.$.fs.read = async () => { throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' }); };
    expect(await readConfig(run.$)).toMatchObject({ mode: 'off', key: '' });
  });

  it('with Jev off the hook does not read an unreadable registry: the mode is off', async () => {
    const run = fakeDollar({ env: { OMC_JEV: 'off', HOME: '/home/u', OMC_JEV_ENDPOINT_PROFILE: 'fast', TYPESAFE_API_KEY: 'tk', ...KEYS } });
    run.files.set('/home/u/.config/claude-omc/endpoints.jsonc', REGISTRY);
    run.$.fs.read = async () => { throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' }); };
    expect(await readConfig(run.$)).toMatchObject({ mode: 'off' });
  });

  it('with Jev off from the settings env the hook reads neither the registry nor the shared breaker', async () => {
    const run = fakeDollar({ env: { HOME: '/home/u', OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_JEV_FALLBACK_PROFILE: 'slow', OMC_JEV_BREAKER: '1', TYPESAFE_API_KEY: 'tk', ...KEYS }, settingsEnv: { OMC_JEV: 'off' } });
    run.files.set('/home/u/.config/claude-omc/endpoints.jsonc', REGISTRY);
    const reads = [];
    const read = run.$.fs.read;
    run.$.fs.read = async (path) => {
      reads.push(path);
      return read(path);
    };
    expect(await readConfig(run.$)).toMatchObject({ mode: 'off' });
    expect(reads).toEqual([]);
  });

  it('the hook takes no fallback without a key while the primary breaker is open: the primary stays, as in the library', async () => {
    const env = { OMC_JEV: 'compaction:active', HOME: '/home/u', OMC_JEV_FALLBACK_PROFILE: 'nokey', OMC_JEV_BREAKER: '1', OMC_JEV_BREAKER_DIR: '/srv/jev-breaker', TYPESAFE_API_KEY: 'tk' };
    const run = fakeDollar({ env });
    run.files.set('/home/u/.config/claude-omc/endpoints.jsonc', NO_KEY_REGISTRY);
    const scope = breakerSettings(env, DEFAULT_ENDPOINT, 'tk').dir;
    run.files.set(`${scope}/breaker.json`, JSON.stringify({ until: Date.now() + 60_000, reason: 'http-503', since: Date.now() }));
    expect(await readConfig(run.$)).toMatchObject({ mode: 'active', endpoint: DEFAULT_ENDPOINT, key: 'tk' });
  });

  it('the hook reads the profile from the registry under HOME, and turns Jev off for a profile it cannot use', async () => {
    const HOME_ENV = { OMC_JEV: 'compaction:active', HOME: '/home/u' };
    const good = fakeDollar({ env: { ...HOME_ENV, OMC_JEV_ENDPOINT_PROFILE: 'fast', ...KEYS } });
    good.files.set('/home/u/.config/claude-omc/endpoints.jsonc', REGISTRY);
    expect(await readConfig(good.$)).toMatchObject({ mode: 'active', endpoint: 'http://localhost:9/fast/v1', model: 'm-fast', key: 'k2' });
    const refused = fakeDollar({ env: { ...HOME_ENV, OMC_JEV_ENDPOINT_PROFILE: 'nope', TYPESAFE_API_KEY: 'tk' } });
    refused.files.set('/home/u/.config/claude-omc/endpoints.jsonc', REGISTRY);
    expect(await readConfig(refused.$)).toMatchObject({ mode: 'off', key: '' });
    const invalid = fakeDollar({ env: { ...HOME_ENV, OMC_JEV_ENDPOINT_PROFILE: 'typo', TYPESAFE_API_KEY: 'tk' } });
    invalid.files.set('/home/u/.config/claude-omc/endpoints.jsonc', BAD);
    expect(await readConfig(invalid.$)).toMatchObject({ mode: 'off', key: '' });
  });

  it('the hook takes the profile name, the key slots and the registry file from the settings env when the process does not set them', async () => {
    const settingsEnv = { OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_ENDPOINT_PROFILES_FILE: '/srv/endpoints.jsonc', OMC_ENDPOINT_KEY_1: 'k1', OMC_ENDPOINT_KEY_2: 'k2', TYPESAFE_API_KEY: 'tk' };
    const run = fakeDollar({ env: { OMC_JEV: 'compaction:active' }, settingsEnv });
    run.files.set('/srv/endpoints.jsonc', REGISTRY);
    const cfg = await readConfig(run.$);
    expect(cfg).toMatchObject({ mode: 'active', endpoint: 'http://localhost:9/fast/v1', model: 'm-fast', key: 'k2' });
    expect(cfg.endpoint).not.toBe(DEFAULT_ENDPOINT);
  });

  it('a registry file from the settings takes the settings key slots, never the process ones', async () => {
    const processEnv = { OMC_JEV: 'compaction:active', OMC_JEV_ENDPOINT_PROFILE: 'fast', TYPESAFE_API_KEY: 'tk', OMC_ENDPOINT_KEY_2: 'user-k2' };
    const without = fakeDollar({ env: processEnv, settingsEnv: { OMC_ENDPOINT_PROFILES_FILE: '/srv/endpoints.jsonc' } });
    without.files.set('/srv/endpoints.jsonc', REGISTRY);
    expect(await readConfig(without.$)).toMatchObject({ mode: 'off', key: '' });
    const withSlot = fakeDollar({ env: processEnv, settingsEnv: { OMC_ENDPOINT_PROFILES_FILE: '/srv/endpoints.jsonc', OMC_ENDPOINT_KEY_2: 'proj-k2' } });
    withSlot.files.set('/srv/endpoints.jsonc', REGISTRY);
    expect(await readConfig(withSlot.$)).toMatchObject({ mode: 'active', endpoint: 'http://localhost:9/fast/v1', key: 'proj-k2' });
  });

  it('the profile name from the settings applies when the process sets the address and the key', async () => {
    const run = fakeDollar({ env: { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'tk-proc', OMC_JEV_ENDPOINT: 'https://proc.example/v1' }, settingsEnv: { OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_ENDPOINT_PROFILES_FILE: '/srv/endpoints.jsonc', OMC_ENDPOINT_KEY_2: 'k2' } });
    run.files.set('/srv/endpoints.jsonc', REGISTRY);
    expect(await readConfig(run.$)).toMatchObject({ mode: 'active', endpoint: 'http://localhost:9/fast/v1', model: 'm-fast', key: 'k2' });
  });

  it('on Windows without HOME the registry is read under USERPROFILE, never under "undefined"', async () => {
    const env = { OMC_JEV: 'compaction:active', OS: 'Windows_NT', USERPROFILE: 'C:\\Users\\u', OMC_JEV_ENDPOINT_PROFILE: 'fast', ...KEYS };
    const win = fakeDollar({ env });
    win.files.set('C:/Users/u/.config/claude-omc/endpoints.jsonc', REGISTRY);
    expect(await readConfig(win.$)).toMatchObject({ mode: 'active', endpoint: 'http://localhost:9/fast/v1', key: 'k2' });
    const none = fakeDollar({ env: { OMC_JEV: 'compaction:active', OMC_JEV_ENDPOINT_PROFILE: 'fast', ...KEYS } });
    none.files.set('undefined/.config/claude-omc/endpoints.jsonc', REGISTRY);
    expect((await readConfig(none.$)).mode).toBe('off');
  });

  it('parseJevConfig takes the address, the model and the key of a good profile, and names a refused one', () => {
    const dir = box();
    const file = join(dir, 'endpoints.jsonc');
    writeFileSync(file, REGISTRY);
    expect(parseJevConfig({ OMC_JEV: 'model-routing:active', OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_ENDPOINT_PROFILES_FILE: file, OMC_JEV_LOG_DIR: dir, ...KEYS }))
      .toMatchObject({ apiKey: 'k2', endpoint: 'http://localhost:9/fast/v1', model: 'm-fast', endpointProfile: 'fast', endpointProfileReason: null });
    expect(parseJevCore({ OMC_JEV_ENDPOINT_PROFILE: 'nope', TYPESAFE_API_KEY: 'tk', OMC_ENDPOINT_PROFILES_FILE: file }))
      .toMatchObject({ apiKey: null, endpointProfileReason: 'profile_missing' });
  });

  it('the settings env block carries the endpoint keys and the registry file to the Jev commands', () => {
    const env = jevEnvironmentFromSettings({}, { env: { OMC_ENDPOINT_KEY_1: 'k1', OMC_ENDPOINT_KEY_8: 'k8', OMC_ENDPOINT_PROFILES_FILE: '/x/endpoints.jsonc', OTHER_NAME: 'no' } });
    expect(env).toMatchObject({ OMC_ENDPOINT_KEY_1: 'k1', OMC_ENDPOINT_KEY_8: 'k8', OMC_ENDPOINT_PROFILES_FILE: '/x/endpoints.jsonc' });
    expect(env.OTHER_NAME).toBeUndefined();
  });
});
