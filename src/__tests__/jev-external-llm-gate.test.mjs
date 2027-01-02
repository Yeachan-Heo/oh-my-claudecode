/* global process */
/**
 * security.disableExternalLLM on the Jev channel: no route sends a request to a remote address.
 *
 * Covers the pure selection (resolveJevProfile, jevSelectionMayAsk, jevProfileSelection), the real resolver script
 * (node scripts/jev-resolve.mjs) with a preload that records and refuses every fetch, a literal loopback endpoint against a
 * local stub server, and the TypeScript configuration (parseJevCore, endpointProfileText).
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { jevProfileSelection, jevSelectionMayAsk, resolveJevProfile } from '../../scripts/lib/jev-profile.mjs';
import { clearSecurityConfigCache } from '../lib/security-config.js';
import { endpointProfileText, isJevEnabled, parseJevCore } from '../hooks/jev/config.ts';

const root = join(fileURLToPath(import.meta.url), '..', '..', '..');
const NODE = process.execPath;
const SCRIPT = join(root, 'scripts', 'jev-resolve.mjs');
const DEFAULT_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
const REFUSED = 'external_llm_disabled';

const tmp = mkdtempSync(join(tmpdir(), 'jev-external-llm-gate-'));
const afterHooks = [];
afterAll(async () => {
  for (const fn of afterHooks.reverse()) await fn();
  rmSync(tmp, { recursive: true, force: true });
});

// Endpoint profiles file: one remote profile per key slot, one loopback profile, one remote fallback.
const REGISTRY = JSON.stringify({
  profiles: {
    fast: { kind: 'jev', baseUrl: 'https://remote.example.test/v1', model: 'm-fast', keySlots: [2] },
    local: { kind: 'jev', baseUrl: 'http://127.0.0.1:9/v1', model: 'm-local' },
    slow: { kind: 'jev', baseUrl: 'https://slow.example.test/v1', model: 'm-slow', keySlots: [1] },
  },
});
const registryFile = join(tmp, 'endpoints.jsonc');
writeFileSync(registryFile, REGISTRY);
const KEYS = { OMC_ENDPOINT_KEY_1: 'k1', OMC_ENDPOINT_KEY_2: 'k2' };
const PROFILE_ENV = { OMC_ENDPOINT_PROFILES_FILE: registryFile, ...KEYS };

// The preload replaces fetch: every request is recorded in the log named by JEV_FETCH_LOG and then refused, so no test reaches a network.
const preloadFile = join(tmp, 'record-fetch.mjs');
writeFileSync(preloadFile, [
  "import { appendFileSync } from 'node:fs';",
  'globalThis.fetch = async (url) => {',
  '  appendFileSync(process.env.JEV_FETCH_LOG, `${url}\\n`);',
  "  throw new Error('test preload: the request is refused');",
  '};',
  '',
].join('\n'));

const QUESTIONS = { route: { type: 'choice', criteria: { haiku: 'simple', sonnet: 'standard', opus: 'complex' } } };
const SWITCH = { OMC_SECURITY: 'strict' };
const JEV_ON = { TYPESAFE_API_KEY: 'test-key', OMC_JEV: 'model-routing:active' };

let runs = 0;
// Runs the real resolver with a clean environment. `fetched` lists the URLs the preload saw (each one was refused).
function resolverChild(request, env, { cwd = tmp, preload = true } = {}) {
  const log = join(tmp, `fetch-${++runs}.log`);
  const args = preload ? ['--import', pathToFileURL(preloadFile).href, SCRIPT] : [SCRIPT];
  const options = { cwd, env: { PATH: process.env.PATH ?? '', HOME: tmp, OMC_JEV_LOG_DIR: tmp, OMC_JEV_QUIET: '1', JEV_FETCH_LOG: log, ...env } };
  return { args, log, options, input: JSON.stringify(request) };
}

function resolverResult(stdout, log) {
  const fetched = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  const lines = stdout.trim().split('\n');
  return { result: JSON.parse(lines.at(-1)), fetched };
}

function runResolver(request, env, opts) {
  const child = resolverChild(request, env, opts);
  const out = spawnSync(NODE, child.args, { ...child.options, input: child.input, encoding: 'utf8' });
  return resolverResult(out.stdout, child.log);
}

// For a test that serves the endpoint from this process: spawnSync would block that server while the resolver waits for it.
async function runResolverAsync(request, env, opts) {
  const child = resolverChild(request, env, opts);
  const stdout = await new Promise((resolve, reject) => {
    const proc = spawn(NODE, child.args, child.options);
    let out = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => { out += chunk; });
    proc.on('error', reject);
    proc.on('close', () => resolve(out));
    proc.stdin.end(child.input);
  });
  return resolverResult(stdout, child.log);
}

describe('resolveJevProfile with the external LLM switch', () => {
  it('refuses the default address when it has a key', () => {
    expect(resolveJevProfile({ TYPESAFE_API_KEY: 'tk' }, undefined, false, true)).toEqual({
      endpoint: DEFAULT_ENDPOINT,
      model: 'jev-latest',
      key: undefined,
      reason: REFUSED,
    });
  });

  it('leaves the default address as it is without the switch', () => {
    expect(resolveJevProfile({ TYPESAFE_API_KEY: 'tk' }, undefined, false, false)).toEqual({ endpoint: DEFAULT_ENDPOINT, model: 'jev-latest', key: 'tk' });
    expect(resolveJevProfile({ TYPESAFE_API_KEY: 'tk' }, undefined, false)).toEqual({ endpoint: DEFAULT_ENDPOINT, model: 'jev-latest', key: 'tk' });
  });

  it('keeps a literal loopback address usable, with or without a key', () => {
    const loopback = { OMC_JEV_ENDPOINT: 'http://127.0.0.1:9/v1', TYPESAFE_API_KEY: 'tk' };
    expect(resolveJevProfile(loopback, undefined, false, true)).toEqual({ endpoint: 'http://127.0.0.1:9/v1', model: 'jev-latest', key: 'tk' });
    expect(resolveJevProfile({ OMC_JEV_ENDPOINT: 'http://[::1]:9/v1' }, undefined, false, true)).toMatchObject({ endpoint: 'http://[::1]:9/v1' });
  });

  it('refuses a remote named profile and keeps its name', () => {
    const chosen = resolveJevProfile({ OMC_JEV_ENDPOINT_PROFILE: 'fast', ...KEYS }, REGISTRY, false, true);
    expect(chosen).toMatchObject({ endpoint: 'https://remote.example.test/v1', profile: 'fast', reason: REFUSED });
    expect(chosen.key).toBeUndefined();
  });

  it('uses a loopback named profile with the switch on', () => {
    const chosen = resolveJevProfile({ OMC_JEV_ENDPOINT_PROFILE: 'local' }, REGISTRY, false, true);
    expect(chosen).toMatchObject({ endpoint: 'http://127.0.0.1:9/v1', profile: 'local' });
    expect(chosen.reason).toBeUndefined();
  });

  it('keeps the reason of a profile that cannot be used, rather than the switch', () => {
    expect(resolveJevProfile({ OMC_JEV_ENDPOINT_PROFILE: 'missing' }, REGISTRY, false, true)).toMatchObject({ reason: 'profile_missing' });
  });

  it('refuses a remote fallback taken while the breaker is open, and takes a loopback one', () => {
    const env = { OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_JEV_FALLBACK_PROFILE: 'slow', ...KEYS };
    expect(resolveJevProfile(env, REGISTRY, true, true)).toMatchObject({ profile: 'slow', reason: REFUSED });
    const loopbackFallback = { OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_JEV_FALLBACK_PROFILE: 'local', ...KEYS };
    expect(resolveJevProfile(loopbackFallback, REGISTRY, true, true)).toMatchObject({ profile: 'local', endpoint: 'http://127.0.0.1:9/v1' });
    expect(resolveJevProfile(loopbackFallback, REGISTRY, true, true).reason).toBeUndefined();
  });

  it('refuses the primary while the breaker is closed', () => {
    const env = { OMC_JEV_ENDPOINT_PROFILE: 'fast', OMC_JEV_FALLBACK_PROFILE: 'local', ...KEYS };
    expect(resolveJevProfile(env, REGISTRY, false, true)).toMatchObject({ profile: 'fast', reason: REFUSED });
  });
});

describe('jevSelectionMayAsk and jevProfileSelection with the external LLM switch', () => {
  it('may ask the default address only without the switch', () => {
    expect(jevSelectionMayAsk({ TYPESAFE_API_KEY: 'tk' }, true)).toBe(false);
    expect(jevSelectionMayAsk({ TYPESAFE_API_KEY: 'tk' }, false)).toBe(true);
    expect(jevSelectionMayAsk({ TYPESAFE_API_KEY: 'tk' })).toBe(true);
  });

  it('may ask a loopback endpoint with the switch and no key', () => {
    expect(jevSelectionMayAsk({ OMC_JEV_ENDPOINT: 'http://127.0.0.1:9/v1' }, true)).toBe(true);
  });

  it('may not ask a remote named profile with the switch', () => {
    expect(jevSelectionMayAsk({ ...PROFILE_ENV, OMC_JEV_ENDPOINT_PROFILE: 'fast' }, true)).toBe(false);
    expect(jevSelectionMayAsk({ ...PROFILE_ENV, OMC_JEV_ENDPOINT_PROFILE: 'fast' }, false)).toBe(true);
  });

  it('reports the refusal to the TypeScript side selection', () => {
    expect(jevProfileSelection({ TYPESAFE_API_KEY: 'tk' }, true)).toMatchObject({ reason: REFUSED });
    expect(jevProfileSelection({ TYPESAFE_API_KEY: 'tk' }, false)).toEqual({ endpoint: DEFAULT_ENDPOINT, model: 'jev-latest', key: 'tk' });
  });
});

describe('jev-resolve.mjs as a real child process', () => {
  const request = { point: 'model-routing', state: { prompt: 'hi' }, questions: QUESTIONS };

  it('sends nothing from a subdirectory of a checkout whose root project file sets disableExternalLLM', () => {
    const checkout = join(realpathSync.native(tmp), 'checkout-root-switch');
    mkdirSync(join(checkout, '.git'), { recursive: true });
    mkdirSync(join(checkout, '.claude'), { recursive: true });
    writeFileSync(join(checkout, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const subdirectory = join(checkout, 'packages', 'api');
    mkdirSync(subdirectory, { recursive: true });
    const { result, fetched } = runResolver(request, JEV_ON, { cwd: realpathSync.native(subdirectory) });
    expect(fetched).toEqual([]);
    expect(result.mode).toBe('off');
  });

  it('sends from a subdirectory of a checkout without the switch, as before', () => {
    const checkout = join(realpathSync.native(tmp), 'checkout-no-switch');
    mkdirSync(join(checkout, '.git'), { recursive: true });
    const subdirectory = join(checkout, 'packages', 'api');
    mkdirSync(subdirectory, { recursive: true });
    const { result, fetched } = runResolver(request, JEV_ON, { cwd: realpathSync.native(subdirectory) });
    expect(fetched).toEqual([DEFAULT_ENDPOINT]);
    expect(result.mode).not.toBe('off');
  });

  it('sends nothing to the default address with the switch on', () => {
    const { result, fetched } = runResolver(request, { ...JEV_ON, ...SWITCH });
    expect(fetched).toEqual([]);
    expect(result.mode).toBe('off');
  });

  it('sends nothing when a project file of the working directory sets disableExternalLLM', () => {
    const project = join(tmp, 'project');
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const { result, fetched } = runResolver(request, JEV_ON, { cwd: project });
    expect(fetched).toEqual([]);
    expect(result.mode).toBe('off');
  });

  it('sends nothing to a named remote profile with the switch on', () => {
    const { result, fetched } = runResolver(request, { ...JEV_ON, ...PROFILE_ENV, ...SWITCH, OMC_JEV_ENDPOINT_PROFILE: 'fast' });
    expect(fetched).toEqual([]);
    expect(result.mode).toBe('off');
  });

  it('sends nothing to a remote fallback profile alone with the switch on', () => {
    const { result, fetched } = runResolver(request, { ...JEV_ON, ...PROFILE_ENV, ...SWITCH, OMC_JEV_FALLBACK_PROFILE: 'slow' });
    expect(fetched).toEqual([]);
    expect(result.mode).toBe('off');
  });

  it('sends nothing with a forced spawn mode and the switch on', () => {
    const { result, fetched } = runResolver({ ...request, spawnMode: 'active' }, { TYPESAFE_API_KEY: 'test-key', ...SWITCH });
    expect(fetched).toEqual([]);
    expect(result.mode).toBe('off');
  });

  it('control: without the switch the same request reaches the default address', () => {
    const { result, fetched } = runResolver(request, JEV_ON);
    expect(fetched).toEqual([DEFAULT_ENDPOINT]);
    expect(result.mode).not.toBe('off');
  });

  it('a literal loopback endpoint works with the switch on and needs no key', async () => {
    const seen = [];
    const server = createServer((req, res) => {
      seen.push(req.headers.authorization);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ answers: { route: { type: 'choice', choice: 'opus', confidence: 0.9 } } }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    afterHooks.push(() => new Promise((resolve) => server.close(resolve)));
    const port = server.address().port;

    const { result } = await runResolverAsync(request, { OMC_JEV: 'model-routing:active', OMC_JEV_ENDPOINT: `http://127.0.0.1:${port}`, ...SWITCH }, { preload: false });
    expect(result).toMatchObject({ mode: 'active', answer: { type: 'choice', choice: 'opus' } });
    expect(seen).toEqual([undefined]);
  });
});

describe('endpoint configuration of src/hooks/jev/config.ts with the switch', () => {
  beforeEach(() => {
    vi.stubEnv('OMC_SECURITY', '');
    clearSecurityConfigCache();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    clearSecurityConfigCache();
  });

  it('turns Jev off with the reason when the switch is on and the default address has a key', () => {
    vi.stubEnv('OMC_SECURITY', 'strict');
    clearSecurityConfigCache();
    const config = parseJevCore({ TYPESAFE_API_KEY: 'tk', OMC_JEV: 'model-routing:active' });
    expect(config.apiKey).toBeNull();
    expect(config.endpointProfileReason).toBe(REFUSED);
    expect(isJevEnabled(config)).toBe(false);
    expect(endpointProfileText(REFUSED)).toContain('disableExternalLLM');
  });

  it('keeps a loopback endpoint enabled with the switch on', () => {
    vi.stubEnv('OMC_SECURITY', 'strict');
    clearSecurityConfigCache();
    const config = parseJevCore({ OMC_JEV_ENDPOINT: 'http://127.0.0.1:9/v1', OMC_JEV: 'model-routing:active' });
    expect(config.endpointProfileReason).toBeNull();
    expect(isJevEnabled(config)).toBe(true);
  });

  it('leaves the selection as it is without the switch', () => {
    const config = parseJevCore({ TYPESAFE_API_KEY: 'tk', OMC_JEV: 'model-routing:active' });
    expect(config.endpointProfileReason).toBeNull();
    expect(config.apiKey).toBe('tk');
    expect(config.endpoint).toBe(DEFAULT_ENDPOINT);
  });
});
