/**
 * The literal loopback exception to the Jev key rule, as the configuration and the breaker scope see it. A 127.0.0.1 or
 * [::1] endpoint needs no key; localhost is a remote address and needs one. The request that carries or withholds the
 * key is checked on the script side (src/__tests__/jev-resolve-script.test.mjs).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { breakerSettings } from '../../../../scripts/lib/jev-breaker.mjs';
import { isLoopbackJevEndpoint } from '../../../../scripts/lib/jev-endpoint.mjs';
import { isJevEnabled, JEV_DEFAULT_ENDPOINT, parseJevConfig, pointState } from '../config.js';

const LOOPBACK = 'http://127.0.0.1:9/v1/systemone';
const LOOPBACK_V6 = 'http://[::1]:9/v1/systemone';
const LOCALHOST = 'http://localhost:9/v1/systemone';
const REMOTE = 'https://jev.example.test/v1/systemone';

let dir = '';

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'jev-loopback-key-'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('isLoopbackJevEndpoint', () => {
  it.each([LOOPBACK, LOOPBACK_V6, 'https://127.0.0.1/v1', 'http://0x7f.1/', 'http://[0:0:0:0:0:0:0:1]:9/'])('takes %s as literal loopback', (endpoint) => {
    expect(isLoopbackJevEndpoint(endpoint)).toBe(true);
  });

  it.each([LOCALHOST, 'http://127.0.0.2/', 'http://[::ffff:127.0.0.1]/', 'http://127.0.0.1@evil.example/', REMOTE, 'not a url'])('takes %s as not loopback', (endpoint) => {
    expect(isLoopbackJevEndpoint(endpoint)).toBe(false);
  });
});

describe('the key rule in the configuration', () => {
  const env = (values: Record<string, string>) => ({ OMC_JEV: 'model-routing:active', OMC_JEV_LOG_DIR: 'jev-log-unused', ...values });

  it('a literal loopback endpoint enables Jev and its points without a key', () => {
    const config = parseJevConfig(env({ OMC_JEV_ENDPOINT: LOOPBACK }));
    expect(config.apiKey).toBeNull();
    expect(isJevEnabled(config)).toBe(true);
    expect(pointState('model-routing', config)).toBe('active');
  });

  it('localhost and the default endpoint keep the key rule: off without a key', () => {
    expect(isJevEnabled(parseJevConfig(env({ OMC_JEV_ENDPOINT: LOCALHOST })))).toBe(false);
    expect(isJevEnabled(parseJevConfig(env({})))).toBe(false);
    expect(parseJevConfig(env({})).endpoint).toBe(JEV_DEFAULT_ENDPOINT);
  });

  it('OMC_JEV=off switches a loopback endpoint off too', () => {
    expect(isJevEnabled(parseJevConfig(env({ OMC_JEV: 'off', OMC_JEV_ENDPOINT: LOOPBACK })))).toBe(false);
  });
});

describe('the shared breaker of a literal loopback endpoint with no key', () => {
  it('its scope is the endpoint alone: the same directory for no key as for an empty key, another one with a key', () => {
    const breaker = { OMC_JEV_BREAKER: '1', OMC_JEV_BREAKER_DIR: join(dir, 'breaker') };
    const none = breakerSettings(breaker, LOOPBACK, undefined);
    expect(none?.dir).toBe(breakerSettings(breaker, LOOPBACK, null)?.dir);
    expect(none?.dir).toBe(breakerSettings(breaker, LOOPBACK, '')?.dir);
    expect(none?.dir).not.toBe(breakerSettings(breaker, LOOPBACK, 'test-key')?.dir);
  });
});
