// Endpoint profile registry (scripts/lib/endpoint-profiles.mjs): file rules, limits, credential rules and presets.
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  EndpointProfileError,
  authorizationHeaders,
  endpointProfilesFilePath,
  keysFor,
  loadEndpointRegistry,
  parseEndpointRegistry,
  poolOf,
} from '../../scripts/lib/endpoint-profiles.mjs';

const boxes = [];
function box() {
  const root = mkdtempSync(join(tmpdir(), 'endpoint-profiles-'));
  boxes.push(root);
  return root;
}
afterAll(() => {
  for (const root of boxes) rmSync(root, { recursive: true, force: true });
});

const KEYS = { OMC_ENDPOINT_KEY_1: 'k1-secret', OMC_ENDPOINT_KEY_2: 'k2-secret' };
const doc = (profiles, extra = {}) => JSON.stringify({ ...extra, profiles });
const local = { kind: 'openai-chat', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' };

describe('endpoint profile file', () => {
  it('resolves the file path like the provider profiles: env, then XDG, then HOME', () => {
    expect(endpointProfilesFilePath({ OMC_ENDPOINT_PROFILES_FILE: '/tmp/x.jsonc' })).toBe('/tmp/x.jsonc');
    expect(endpointProfilesFilePath({ XDG_CONFIG_HOME: '/cfg', HOME: '/home/u' })).toBe(join('/cfg', 'claude-omc', 'endpoints.jsonc'));
    expect(endpointProfilesFilePath({ HOME: '/home/u' })).toBe(join('/home/u', '.config', 'claude-omc', 'endpoints.jsonc'));
  });

  it('a missing file gives null and writes nothing', () => {
    const dir = box();
    const file = join(dir, 'none', 'endpoints.jsonc');
    expect(loadEndpointRegistry({ OMC_ENDPOINT_PROFILES_FILE: file })).toBeNull();
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(dir, 'none'))).toBe(false);
  });

  it('accepts comments and reads primary and fallback', () => {
    const text = `// mine\n{ "primary": "a", /* block */ "fallback": "b", "profiles": { "a": ${JSON.stringify(local)}, "b": ${JSON.stringify({ ...local, baseUrl: 'http://localhost:9/v1' })} } }`;
    const registry = parseEndpointRegistry(text);
    expect(registry.primary).toBe('a');
    expect(registry.fallback).toBe('b');
    expect(Object.keys(registry.profiles)).toEqual(['a', 'b']);
    expect(registry.profiles.a.models).toEqual(['m']);
  });

  it('refuses more than 32 profiles and names the limit', () => {
    const profiles = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`p${i}`, local]));
    expect(() => parseEndpointRegistry(doc(profiles))).toThrow(/32/);
  });

  it('refuses a profile name longer than 64 characters', () => {
    expect(() => parseEndpointRegistry(doc({ ['x'.repeat(65)]: local }))).toThrow(EndpointProfileError);
    expect(() => parseEndpointRegistry(doc({ ['x'.repeat(64)]: local }))).not.toThrow();
  });

  it('drops a credential field with one warning that names the profile and not the value', () => {
    const warnings = [];
    const registry = parseEndpointRegistry(doc({ a: { ...local, apiKey: 'sk-test-123' } }), { onWarning: (text) => warnings.push(text) });
    expect(registry.profiles.a.baseUrl).toBe(local.baseUrl);
    expect(warnings.join('\n')).toContain('"a"');
    expect(warnings.join('\n')).not.toContain('sk-test-123');
  });

  it('refuses extraBody with a credential-like key or a field the request already sets', () => {
    expect(() => parseEndpointRegistry(doc({ a: { ...local, extraBody: { model: 'x' } } }))).toThrow(EndpointProfileError);
    expect(() => parseEndpointRegistry(doc({ a: { ...local, extraBody: { max_tokens: 5 } } }))).toThrow(EndpointProfileError);
    expect(() => parseEndpointRegistry(doc({ a: { ...local, extraBody: { api_secret: 'x' } } }))).toThrow(EndpointProfileError);
    expect(parseEndpointRegistry(doc({ a: { ...local, extraBody: { temperature: 0 } } })).profiles.a.extraBody).toEqual({ temperature: 0 });
  });

  it('a loopback primary without keySlots takes no key, even with two keys set', () => {
    const registry = parseEndpointRegistry(doc({ a: local }), {});
    expect(keysFor(registry.profiles.a, KEYS, 'primary')).toEqual([]);
  });

  it('with two keys set, a primary profile without keySlots is refused as key_pool_ambiguous', () => {
    const registry = parseEndpointRegistry(doc({ a: { ...remote(), keySlots: undefined } }), {});
    const profile = registry.profiles.a;
    let code = null;
    try {
      keysFor(profile, KEYS, 'primary');
    } catch (error) {
      code = error.code;
    }
    expect(code).toBe('key_pool_ambiguous');
  });

  it('a preset without a model is refused and the error names the field', () => {
    expect(() => parseEndpointRegistry(doc({ a: { preset: 'openrouter' } }))).toThrow(/model/);
    const ok = parseEndpointRegistry(doc({ a: { preset: 'openrouter', model: 'x/y' } })).profiles.a;
    expect(ok.baseUrl).toBe('https://openrouter.ai/api/v1');
  });

  it('a remote address must be https; http is accepted only for loopback names, and no user info', () => {
    expect(() => parseEndpointRegistry(doc({ a: { ...local, baseUrl: 'http://example.test/v1' } }))).toThrow(EndpointProfileError);
    expect(() => parseEndpointRegistry(doc({ a: { ...local, baseUrl: 'https://u:p@example.test/v1' } }))).toThrow(EndpointProfileError);
    expect(() => parseEndpointRegistry(doc({ a: { ...local, baseUrl: 'https://example.test/v1' } }))).not.toThrow();
  });

  it('the pool drops a fallback that is the same profile as the primary, with a warning', () => {
    const registry = parseEndpointRegistry(doc({ a: local, b: local }, { primary: 'a', fallback: 'b' }));
    const warnings = [];
    const pool = poolOf(registry, (text) => warnings.push(text));
    expect(pool.map((profile) => profile.role)).toEqual(['primary']);
    expect(warnings.length).toBe(1);
  });
});

function remote() {
  return { kind: 'openai-chat', baseUrl: 'https://example.test/v1', model: 'm' };
}

describe('keys and headers', () => {
  it('a key is never sent to a literal loopback address, and localhost takes the key', () => {
    const registry = parseEndpointRegistry(doc({
      loop: { ...local, keySlots: [1] },
      host: { ...local, baseUrl: 'http://localhost:9/v1', keySlots: [1] },
    }));
    expect(authorizationHeaders(registry.profiles.loop, KEYS, 'primary')).toEqual({});
    expect(authorizationHeaders(registry.profiles.host, KEYS, 'primary')).toEqual({ Authorization: 'Bearer k1-secret' });
  });

  it('a fallback without keySlots gets no key', () => {
    const registry = parseEndpointRegistry(doc({ f: remote() }));
    expect(keysFor(registry.profiles.f, KEYS, 'fallback')).toEqual([]);
  });

  it('a preset carries its address only; the profile baseUrl overrides it', () => {
    const registry = parseEndpointRegistry(doc({ o: { preset: 'ollama', model: 'llama' }, p: { preset: 'ollama', model: 'llama', baseUrl: 'http://localhost:11434/v1' } }));
    expect(registry.profiles.o.baseUrl).toBe('http://127.0.0.1:11434/v1');
    expect(registry.profiles.p.baseUrl).toBe('http://localhost:11434/v1');
  });
});
