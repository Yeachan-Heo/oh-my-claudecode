/**
 * The literal loopback exception to the Jev key rule. A 127.0.0.1 or [::1] endpoint needs no key and never receives
 * one. localhost is a remote address: it needs the key and receives it. The default endpoint with no key sends nothing.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { breakerSettings } from '../../../../scripts/lib/jev-breaker.mjs';
import { isLoopbackJevEndpoint } from '../../../../scripts/lib/jev-endpoint.mjs';
import { JEV_MODEL, queryJev } from '../client.js';
import { isJevEnabled, JEV_DEFAULT_ENDPOINT, parseJevConfig, pointState } from '../config.js';
import { jevEnvironmentFromSettings } from '../live-state.js';
import { resetJevResolverState, resolveJudgment } from '../resolver.js';
import type { JevQuestions } from '../types.js';

const ENV_KEYS = [
  'TYPESAFE_API_KEY',
  'OMC_JEV',
  'OMC_JEV_PROFILE',
  'OMC_JEV_ENDPOINT',
  'OMC_JEV_LOG_DIR',
  'OMC_JEV_MAX_REQUESTS',
  'OMC_JEV_BREAKER',
  'OMC_JEV_MAX_RPM',
  'OMC_JEV_BREAKER_DIR',
] as const;

// The checkout root is the git top level the hooks read. A test sets it; otherwise the real lookup runs.
const checkout = vi.hoisted(() => ({ root: undefined as string | undefined }));

vi.mock('../../../lib/worktree-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/worktree-paths.js')>();
  return { ...actual, getGitTopLevel: (cwd?: string) => checkout.root ?? actual.getGitTopLevel(cwd) };
});

const LOOPBACK = 'http://127.0.0.1:9/v1/systemone';
const LOOPBACK_V6 = 'http://[::1]:9/v1/systemone';
const LOCALHOST = 'http://localhost:9/v1/systemone';
const REMOTE = 'https://jev.example.test/v1/systemone';

const QUESTIONS: JevQuestions = {
  route: { type: 'choice', criteria: { haiku: 'simple', sonnet: 'standard', opus: 'complex' } },
};

interface Sent {
  url: string;
  headers: Record<string, string>;
}

function answered(): Response {
  return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) } as unknown as Response;
}

/** A failed response with a Retry-After, so that no body is read for the retry time. */
function failed(status: number, retryAfter: string): Response {
  return {
    ok: false,
    status,
    headers: { get: (name: string) => (name.toLowerCase() === 'retry-after' ? retryAfter : null) },
  } as unknown as Response;
}

/** A transport that records each request's URL and headers, and answers with `respond`. */
function recording(respond: () => Response = answered): { fetchFn: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetchFn = (async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
    return respond();
  }) as unknown as typeof fetch;
  return { fetchFn, sent };
}

let dir = '';
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  resetJevResolverState();
  dir = await mkdtemp(join(tmpdir(), 'jev-loopback-key-'));
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.OMC_JEV = 'model-routing';
  process.env.OMC_JEV_LOG_DIR = join(dir, 'log');
  process.env.OMC_JEV_BREAKER_DIR = join(dir, 'breaker');
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await rm(dir, { recursive: true, force: true });
});

/** One route judgment through the resolver, with the given endpoint and key (undefined = not set). */
function judge(endpoint: string | undefined, key: string | undefined, fetchFn: typeof fetch) {
  if (endpoint === undefined) delete process.env.OMC_JEV_ENDPOINT;
  else process.env.OMC_JEV_ENDPOINT = endpoint;
  if (key === undefined) delete process.env.TYPESAFE_API_KEY;
  else process.env.TYPESAFE_API_KEY = key;
  return resolveJudgment({ point: 'model-routing', state: { task: 'x' }, questions: QUESTIONS, twin: () => 'sonnet', fetchFn });
}

describe('isLoopbackJevEndpoint', () => {
  it.each([LOOPBACK, LOOPBACK_V6, 'https://127.0.0.1/v1', 'http://0x7f.1/', 'http://[0:0:0:0:0:0:0:1]:9/'])('takes %s as literal loopback', (endpoint) => {
    expect(isLoopbackJevEndpoint(endpoint)).toBe(true);
  });

  it.each([LOCALHOST, 'http://127.0.0.2/', 'http://[::ffff:127.0.0.1]/', 'http://127.0.0.1@evil.example/', REMOTE, 'not a url'])('takes %s as not loopback', (endpoint) => {
    expect(isLoopbackJevEndpoint(endpoint)).toBe(false);
  });
});

describe('the key rule in the configuration', () => {
  const env = (values: Record<string, string>) => ({ OMC_JEV: 'context-pruning:active', OMC_JEV_LOG_DIR: 'jev-log-unused', ...values });

  it('a literal loopback endpoint enables Jev and its points without a key', () => {
    const config = parseJevConfig(env({ OMC_JEV_ENDPOINT: LOOPBACK }));
    expect(config.apiKey).toBeNull();
    expect(isJevEnabled(config)).toBe(true);
    expect(pointState('context-pruning', config)).toBe('active');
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

describe('the external LLM switch in the configuration', () => {
  /** The user config directory and the project directory of this test; neither holds a switch yet. */
  async function layout(): Promise<{ xdg: string; project: string }> {
    const xdg = join(dir, 'xdg');
    const project = join(dir, 'project');
    await mkdir(join(xdg, 'claude-omc'), { recursive: true });
    await mkdir(join(project, '.claude'), { recursive: true });
    return { xdg, project };
  }

  /** A default (remote) endpoint with a key, so that the switch alone decides whether the key is kept. */
  const keyed = (values: Record<string, string>) => ({ OMC_JEV_LOG_DIR: 'jev-log-unused', TYPESAFE_API_KEY: 'test-key', ...values });

  it('keeps the key when nothing disables external LLM use, and when the project file says false', async () => {
    const { xdg, project } = await layout();
    expect(parseJevConfig(keyed({ XDG_CONFIG_HOME: xdg, CLAUDE_PROJECT_DIR: project })).apiKey).toBe('test-key');
    await writeFile(join(project, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":false}}');
    expect(parseJevConfig(keyed({ XDG_CONFIG_HOME: xdg, CLAUDE_PROJECT_DIR: project })).apiKey).toBe('test-key');
  });

  it('OMC_SECURITY=strict set only in the settings env block drops the key', async () => {
    const { xdg, project } = await layout();
    const processEnv = keyed({ XDG_CONFIG_HOME: xdg, CLAUDE_PROJECT_DIR: project });
    expect(parseJevConfig(jevEnvironmentFromSettings(processEnv, { env: {} })).apiKey).toBe('test-key');
    const env = jevEnvironmentFromSettings(processEnv, { env: { OMC_SECURITY: 'strict' } });
    expect(env.OMC_SECURITY).toBe('strict');
    const config = parseJevConfig(env);
    expect(config.apiKey).toBeNull();
    expect(config.endpointProfileReason).toBe('external_llm_disabled');
    expect(isJevEnabled(config)).toBe(false);
  });

  it('disableExternalLLM in the user config drops the key', async () => {
    const { xdg, project } = await layout();
    await writeFile(join(xdg, 'claude-omc', 'config.jsonc'), '{"security":{"disableExternalLLM":true}}');
    expect(parseJevConfig(keyed({ XDG_CONFIG_HOME: xdg, CLAUDE_PROJECT_DIR: project })).apiKey).toBeNull();
  });

  it('disableExternalLLM only in the project file drops the key', async () => {
    const { xdg, project } = await layout();
    await writeFile(join(project, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":true}}');
    const config = parseJevConfig(keyed({ XDG_CONFIG_HOME: xdg, CLAUDE_PROJECT_DIR: project }));
    expect(config.apiKey).toBeNull();
    expect(config.endpointProfileReason).toBe('external_llm_disabled');
  });

  it('the switch does not touch a literal loopback endpoint, which needs no key', async () => {
    const { xdg, project } = await layout();
    await writeFile(join(project, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":true}}');
    const config = parseJevConfig(keyed({ XDG_CONFIG_HOME: xdg, CLAUDE_PROJECT_DIR: project, OMC_JEV_ENDPOINT: LOOPBACK }));
    expect(config.endpointProfileReason).toBeNull();
    expect(isJevEnabled(config)).toBe(true);
  });
});

describe('the external LLM ban of the checkout root, read from a subdirectory', () => {
  let sub = '';

  beforeEach(async () => {
    const root = join(dir, 'checkout');
    sub = join(root, 'packages', 'app');
    await mkdir(join(root, '.claude'), { recursive: true });
    await mkdir(sub, { recursive: true });
    await writeFile(join(root, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":true}}');
    checkout.root = realpathSync.native(root);
    sub = realpathSync.native(sub);
    vi.spyOn(process, 'cwd').mockReturnValue(sub);
  });

  afterEach(() => {
    checkout.root = undefined;
    vi.restoreAllMocks();
  });

  it.each([REMOTE, LOCALHOST])('drops the key and refuses %s, though the process runs in a subdirectory of the root', (endpoint) => {
    expect(process.cwd()).toBe(sub);
    const config = parseJevConfig({
      OMC_JEV: 'context-pruning:active',
      OMC_JEV_LOG_DIR: 'jev-log-unused',
      XDG_CONFIG_HOME: join(dir, 'xdg'),
      TYPESAFE_API_KEY: 'test-key',
      OMC_JEV_ENDPOINT: endpoint,
    });
    expect(config.apiKey).toBeNull();
    expect(config.endpointProfileReason).toBe('external_llm_disabled');
    expect(isJevEnabled(config)).toBe(false);
  });
});

describe('the Authorization header of a Jev request', () => {
  const ANSWER = { answers: { trigger: { type: 'choice', choice: 'ralph' } } };
  const questions: JevQuestions = { trigger: { type: 'choice', criteria: { ralph: 'persistent loop', tdd: 'test first' } } };

  it.each([
    ['a literal loopback address with no key', LOOPBACK, null, undefined],
    ['a literal loopback address with a key', LOOPBACK_V6, 'test-key', undefined],
    ['localhost with a key', LOCALHOST, 'test-key', 'Bearer test-key'],
    ['a remote address with a key', REMOTE, 'test-key', 'Bearer test-key'],
  ])('%s', async (_label, endpoint, apiKey, expected) => {
    const { fetchFn, sent } = recording(() => ({ ok: true, status: 200, json: async () => ANSWER }) as unknown as Response);
    await queryJev({}, questions, { endpoint, apiKey, timeoutMs: 1000, fetchFn, model: JEV_MODEL });
    expect(sent).toHaveLength(1);
    expect(sent[0].headers.Authorization).toBe(expected);
  });
});

describe('resolveJudgment: who is asked, and with which header', () => {
  it('a literal loopback endpoint with no key is asked once, with no Authorization header', async () => {
    const { fetchFn, sent } = recording();
    const result = await judge(LOOPBACK, undefined, fetchFn);
    expect(result.mode).toBe('shadow');
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(LOOPBACK);
    expect(sent[0].headers).not.toHaveProperty('Authorization');
  });

  it('a literal loopback endpoint with a key is asked once, and the key is still not sent', async () => {
    const { fetchFn, sent } = recording();
    expect((await judge(LOOPBACK, 'test-key', fetchFn)).mode).toBe('shadow');
    expect(sent).toHaveLength(1);
    expect(sent[0].headers).not.toHaveProperty('Authorization');
  });

  it('localhost with a key is asked with the key', async () => {
    const { fetchFn, sent } = recording();
    expect((await judge(LOCALHOST, 'test-key', fetchFn)).mode).toBe('shadow');
    expect(sent).toHaveLength(1);
    expect(sent[0].headers.Authorization).toBe('Bearer test-key');
  });

  it('localhost with no key is not asked at all', async () => {
    const { fetchFn, sent } = recording();
    expect((await judge(LOCALHOST, undefined, fetchFn)).mode).toBe('off');
    expect(sent).toHaveLength(0);
  });

  it('the default endpoint with no key is not asked at all', async () => {
    const { fetchFn, sent } = recording();
    expect((await judge(undefined, undefined, fetchFn)).mode).toBe('off');
    expect(sent).toHaveLength(0);
  });

  it('OMC_JEV=off with a loopback endpoint is not asked at all', async () => {
    process.env.OMC_JEV = 'off';
    const { fetchFn, sent } = recording();
    expect((await judge(LOOPBACK, undefined, fetchFn)).mode).toBe('off');
    expect(sent).toHaveLength(0);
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

  it('a 429 opens it, and the next call is circuit-open without a request', async () => {
    process.env.OMC_JEV_BREAKER = '1';
    const { fetchFn, sent } = recording(() => failed(429, '120'));
    expect((await judge(LOOPBACK, undefined, fetchFn)).mode).toBe('degraded');
    expect((await judge(LOOPBACK, undefined, fetchFn)).mode).toBe('circuit-open');
    expect(sent).toHaveLength(1);
    const scope = breakerSettings({ OMC_JEV_BREAKER: '1', OMC_JEV_BREAKER_DIR: join(dir, 'breaker') }, LOOPBACK, undefined)?.dir ?? '';
    expect(existsSync(join(scope, 'breaker.json'))).toBe(true);
  });
});
