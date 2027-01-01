import { execFileSync, spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseJevConfig } from '../../hooks/jev/config.js';
import { diagnoseJev, doctorJevCommand, type JevCheck } from '../commands/doctor-jev.js';
import { holdsPartOfKey, withheldText } from '../../../scripts/lib/jev-key-check.mjs';
import { jevEnvironment, jevEnvironmentFromSettings } from '../../hooks/jev/live-state.js';
import type { JevRegistry } from '../commands/jev-status.js';

const KEY = 'tsk-probe-SECRET-KEY-6d5c4b3a';
const ENDPOINT = 'https://jev.example.test/v1/systemone';
// The placeholder of every key these tests use: none of those keys holds it.
const WITHHELD = '[withheld]';
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TSX_LOADER = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
const DOCTOR_URL = pathToFileURL(join(REPO_ROOT, 'src', 'cli', 'commands', 'doctor-jev.ts')).href;
// A child that waits on a named pipe (the old code) is ended by this timeout, so its test fails instead of hanging the run.
const CHILD_TIMEOUT_MS = 30000;

/** Every substring of `secret` that is `size` characters long. */
function fragments(secret: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i + size <= secret.length; i += 1) out.push(secret.slice(i, i + size));
  return out;
}

/** An environment that names no state directory of its own: the doctor reads no state files. */
function envFor(values: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { OMC_JEV_LOG_DIR: 'jev-log-unused', ...values };
}

/**
 * Removes the key from the process environment for a test that has none. A blank key is not a missing one: it keeps the settings
 * key out, so the variable is deleted, not set to ''. vi.stubEnv records the value first and vi.unstubAllEnvs puts it back.
 */
function unsetKey(): void {
  vi.stubEnv('TYPESAFE_API_KEY', '');
  delete process.env.TYPESAFE_API_KEY;
}

interface FetchCall {
  url: string;
  init: RequestInit;
}

/** A stand-in transport that records each call and answers with `respond`. */
function fakeFetch(respond: (init: RequestInit) => Promise<Response> | Response): { fetchFn: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchFn = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return respond(init ?? {});
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

function status(response: number): () => Response {
  return () => new Response(null, { status: response });
}

/** A loopback server that reads each request and answers `status`, with a Location header when `location` is given; `hits` counts its requests. */
async function listenLoopback(servers: Server[], status: number, location?: string): Promise<{ url: string; hits: () => number }> {
  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    req.resume();
    req.on('end', () => {
      res.writeHead(status, location === undefined ? {} : { location });
      res.end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1/systemone`, hits: () => hits };
}

/** The environment of a child process: the process environment without the Jev variables, then `values`. */
function childEnv(values: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith('OMC_JEV') && name !== 'TYPESAFE_API_KEY' && name !== 'OMC_STATE_DIR' && name !== 'OMC_DISABLE_MULTIREPO') env[name] = value;
  }
  return { ...env, ...values };
}

/**
 * Runs `script` as an ES module in a child Node process, with the TypeScript loader. The timeout ends a child that waits on a
 * named pipe, so its status is null and the test fails instead of hanging the run.
 */
function runChild(script: string, env: NodeJS.ProcessEnv): { status: number | null; stdout: string; detail: string } {
  const result = spawnSync(process.execPath, ['--import', TSX_LOADER, '--input-type=module', '--eval', script], {
    encoding: 'utf8',
    env,
    timeout: CHILD_TIMEOUT_MS,
  });
  return { status: result.status, stdout: result.stdout, detail: result.error?.message ?? result.stderr };
}

function checkOf(checks: JevCheck[], id: JevCheck['id']): JevCheck {
  const check = checks.find((item) => item.id === id);
  if (!check) throw new Error(`no ${id} check`);
  return check;
}

const enabled = { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: ENDPOINT };

/** A registry in which the one enabled point, content-rule-judge, records the given calibration version. */
const calibrated = (calibrationModel: string): JevRegistry =>
  ({ 'content-rule-judge': { status: 'experimental', calibrationModel } }) as unknown as JevRegistry;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('diagnoseJev', () => {
  it('sends one probe with the key in the header, the configured model and no redirect, and shows neither the key nor a fragment', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const exitCode = await doctorJevCommand({}, envFor({ ...enabled, TYPESAFE_API_KEY: KEY, OMC_JEV_MODEL: 'jev-2026-12-01' }), fetchFn);

    expect(exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(ENDPOINT);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.redirect).toBe('manual');
    expect(calls[0].init.headers).toEqual({ 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` });
    const body = JSON.parse(String(calls[0].init.body)) as { state: unknown; model: string; questions: Record<string, { type: string }> };
    expect(body).toMatchObject({ state: {}, model: 'jev-2026-12-01' });
    expect(body.questions.probe?.type).toBe('noul');

    const printed = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(printed).toContain('HTTP 200: endpoint reachable, key accepted');
    expect(printed).toContain('jev-2026-12-01 accepted by the endpoint');
    for (const fragment of [KEY, ...fragments(KEY, 8)]) {
      expect(printed).not.toContain(fragment);
    }
  });

  it('diagnoses an error from the endpoint and keeps exit code 0, as doctor team-routing does for warnings', async () => {
    const { fetchFn, calls } = fakeFetch(status(500));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const env = envFor({ ...enabled, TYPESAFE_API_KEY: KEY });

    expect(await doctorJevCommand({}, env, fetchFn)).toBe(0);
    expect(calls).toHaveLength(1);
    const checks = await diagnoseJev(env, fetchFn);
    expect(checkOf(checks, 'probe')).toMatchObject({ status: 'warn', message: 'HTTP 500: the endpoint answered with an error' });
    expect(checkOf(checks, 'model')).toMatchObject({ status: 'warn', message: 'jev-latest not confirmed: HTTP 500' });
  });

  it('reports a rejected key', async () => {
    const { fetchFn } = fakeFetch(status(401));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn);
    expect(checkOf(checks, 'probe')).toMatchObject({ status: 'warn', message: 'HTTP 401: the key was rejected' });
  });

  it('reports a redirect without following it, so the key is not sent to the new address', async () => {
    const { fetchFn, calls } = fakeFetch(status(302));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn);
    expect(calls[0].init.redirect).toBe('manual');
    expect(checkOf(checks, 'probe').message).toBe('HTTP 302: redirect not followed, so the probe failed and the key was not sent to the new address');
  });

  it.each([307, 308])('a %i from a loopback endpoint fails the probe, and the address it names gets no request', async (code) => {
    const servers: Server[] = [];
    try {
      const elsewhere = await listenLoopback(servers, 200);
      const redirecting = await listenLoopback(servers, code, elsewhere.url);
      const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY, OMC_JEV_ENDPOINT: redirecting.url }), fetch);
      expect(checkOf(checks, 'probe')).toMatchObject({ status: 'warn', message: `HTTP ${code}: redirect not followed, so the probe failed` });
      expect(redirecting.hits()).toBe(1);
      expect(elsewhere.hits()).toBe(0);
    } finally {
      for (const server of servers) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it('reports a network failure by its error code, never by the message', async () => {
    const { fetchFn } = fakeFetch(() => Promise.reject(Object.assign(new TypeError('fetch failed at https://jev.example.test'), { cause: { code: 'ECONNREFUSED' } })));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn);
    expect(checkOf(checks, 'probe')).toMatchObject({ status: 'warn', message: 'no response: ECONNREFUSED' });
    expect(JSON.stringify(checks)).not.toContain('fetch failed');
  });

  it('reports a timeout with the configured limit', async () => {
    const { fetchFn } = fakeFetch((init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY, OMC_JEV_TIMEOUT_MS: '20' }), fetchFn);
    expect(checkOf(checks, 'probe')).toMatchObject({ status: 'warn', message: 'no response within 20 ms (OMC_JEV_TIMEOUT_MS)' });
  });

  it('warns when the model the endpoint served differs from the calibration version of an enabled point', async () => {
    const { fetchFn } = fakeFetch(() => new Response(JSON.stringify({ model: 'jev-2026-11-01' }), { status: 200 }));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn, calibrated('jev-2026-12-01'));
    expect(checkOf(checks, 'probe').status).toBe('ok');
    expect(checkOf(checks, 'model')).toMatchObject({
      status: 'warn',
      message: 'served jev-2026-11-01 differs from the calibration version jev-2026-12-01 of content-rule-judge',
    });
  });

  it('says the calibration version is unknown when the registry records none', async () => {
    const { fetchFn } = fakeFetch(() => new Response(JSON.stringify({ model: 'jev-2026-12-01' }), { status: 200 }));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn, calibrated('not recorded'));
    expect(checkOf(checks, 'model')).toMatchObject({
      status: 'info',
      message: 'calibration version unknown (not recorded in the registry) for content-rule-judge; served jev-2026-12-01',
    });
  });

  it('accepts a served model that is the calibration version of every enabled point', async () => {
    const { fetchFn } = fakeFetch(() => new Response(JSON.stringify({ model: 'jev-2026-12-01' }), { status: 200 }));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn, calibrated('jev-2026-12-01'));
    expect(checkOf(checks, 'model')).toMatchObject({
      status: 'ok',
      message: 'jev-2026-12-01 served; it is the calibration version of every enabled point',
    });
  });

  it('does not compare with the calibration when the endpoint names no served model', async () => {
    const { fetchFn } = fakeFetch(() => new Response('{}', { status: 200 }));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn, calibrated('jev-2026-12-01'));
    expect(checkOf(checks, 'model')).toMatchObject({
      status: 'ok',
      message: 'jev-latest accepted by the endpoint (it named no served model, so the calibration is not compared)',
    });
  });

  it('reads no served model from a body longer than 64 KiB, and says that is the reason', async () => {
    const body = JSON.stringify({ pad: 'a'.repeat(70 * 1024), model: 'zz-body-marker' });
    const { fetchFn } = fakeFetch(() => new Response(body, { status: 200 }));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn, calibrated('jev-2026-12-01'));
    expect(checkOf(checks, 'model')).toMatchObject({
      status: 'info',
      message: 'jev-latest accepted by the endpoint (the body is longer than 64 KiB, so no served model is read and the calibration is not compared)',
    });
    expect(JSON.stringify(checks)).not.toContain('zz-body-marker');
  });

  it('says the body is not JSON when a 2xx body is not JSON, and shows nothing from it', async () => {
    const { fetchFn } = fakeFetch(() => new Response('<html>zz-body-marker</html>', { status: 200 }));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn, calibrated('jev-2026-12-01'));
    expect(checkOf(checks, 'model')).toMatchObject({
      status: 'info',
      message: 'jev-latest accepted by the endpoint (the body is not JSON, so no served model is read and the calibration is not compared)',
    });
    expect(JSON.stringify(checks)).not.toContain('zz-body-marker');
  });

  it('does not compare a point marked retired in the registry: no warning, and the message says so', async () => {
    const { fetchFn } = fakeFetch(() => new Response(JSON.stringify({ model: 'jev-2026-12-01' }), { status: 200 }));
    const registry = { 'content-rule-judge': { status: 'retired', calibrationModel: 'jev-2026-11-01' } } as unknown as JevRegistry;
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn, registry);
    expect(checkOf(checks, 'model')).toMatchObject({
      status: 'ok',
      message: 'jev-2026-12-01 served; no enabled point is compared (retired points are skipped)',
    });
  });

  it('reports a differing calibration version as a warning alone, without the unknown-version note', async () => {
    const { fetchFn } = fakeFetch(() => new Response(JSON.stringify({ model: 'jev-2026-11-01' }), { status: 200 }));
    const registry = {
      'content-rule-judge': { status: 'experimental', calibrationModel: 'jev-2026-12-01' },
      'model-routing': { status: 'experimental', calibrationModel: 'not recorded' },
    } as unknown as JevRegistry;
    const checks = await diagnoseJev(envFor({ OMC_JEV: 'content-rule-judge,model-routing', OMC_JEV_ENDPOINT: ENDPOINT, TYPESAFE_API_KEY: KEY }), fetchFn, registry);
    expect(checkOf(checks, 'model')).toMatchObject({
      status: 'warn',
      message: 'served jev-2026-11-01 differs from the calibration version jev-2026-12-01 of content-rule-judge',
    });
  });

  it('shows a served model name cleaned of control characters and white space', async () => {
    const { fetchFn } = fakeFetch(() => new Response('{"model":"jev-2026-12-01\\r\\n"}', { status: 200 }));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn, calibrated('jev-2026-12-01'));
    expect(checkOf(checks, 'model')).toMatchObject({
      status: 'ok',
      message: 'jev-2026-12-01 served; it is the calibration version of every enabled point',
    });
  });

  it('withholds a served model name with an escape sequence, and shows none of its characters', async () => {
    const { fetchFn } = fakeFetch(() => new Response('{"model":"jev-2026-12-01\\u001b[31m"}', { status: 200 }));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn, calibrated('jev-2026-12-01'));
    expect(checkOf(checks, 'model')).toMatchObject({
      status: 'warn',
      message: 'served model name not shown: it has characters other than letters, digits and . _ : / @ + -; not compared',
    });
    expect(checkOf(checks, 'model').message).not.toContain('\u001b');
  });

  it('withholds a served model name longer than 100 characters', async () => {
    const { fetchFn } = fakeFetch(() => new Response(JSON.stringify({ model: 'a'.repeat(101) }), { status: 200 }));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn);
    expect(checkOf(checks, 'model')).toMatchObject({
      status: 'warn',
      message: 'served model name not shown: it is longer than 100 characters; not compared',
    });
  });

  it('withholds a served model name that holds the key, and prints no part of it', async () => {
    const { fetchFn } = fakeFetch(() => new Response(JSON.stringify({ model: `jev-${KEY}` }), { status: 200 }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await doctorJevCommand({}, envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn)).toBe(0);
    const printed = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(printed).toContain('served model name not shown: it holds part of the key; not compared');
    for (const fragment of [KEY, ...fragments(KEY, 8)]) {
      expect(printed).not.toContain(fragment);
    }
  });

  it('withholds a configured model name that holds the key, in every check, and keeps the request body', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY, OMC_JEV_MODEL: `jev-${KEY}` }), fetchFn);
    expect(JSON.parse(String(calls[0].init.body)).model).toBe(`jev-${KEY}`);
    expect(checkOf(checks, 'model')).toMatchObject({
      status: 'info',
      message: `${WITHHELD} accepted by the endpoint (the body is empty, so no served model is read and the calibration is not compared)`,
    });
    const text = JSON.stringify(checks);
    for (const fragment of [KEY, ...fragments(KEY, 8)]) {
      expect(text).not.toContain(fragment);
    }
  });

  it('withholds an endpoint whose address holds part of the key, and still probes the endpoint as configured', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const checks = await diagnoseJev(envFor({ OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: `https://jev.example.test/${KEY}/v1`, TYPESAFE_API_KEY: KEY }), fetchFn);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://jev.example.test/${KEY}/v1`);
    expect(checkOf(checks, 'endpoint')).toMatchObject({ status: 'ok', message: WITHHELD });
    const text = JSON.stringify(checks);
    for (const fragment of [KEY, ...fragments(KEY, 8)]) {
      expect(text).not.toContain(fragment);
    }
  });

  it('reports a body with no bytes as empty', async () => {
    const { fetchFn } = fakeFetch(() => new Response('', { status: 200 }));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn, calibrated('jev-2026-12-01'));
    expect(checkOf(checks, 'model')).toMatchObject({
      status: 'info',
      message: 'jev-latest accepted by the endpoint (the body is empty, so no served model is read and the calibration is not compared)',
    });
  });

  it('withholds a served model name that holds a run of 8 characters of the key', async () => {
    const { fetchFn } = fakeFetch(() => new Response(JSON.stringify({ model: `jev-${KEY.slice(4, 14)}` }), { status: 200 }));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn);
    expect(checkOf(checks, 'model')).toMatchObject({
      status: 'warn',
      message: 'served model name not shown: it holds part of the key; not compared',
    });
  });

  it('never prints the body, even when the endpoint echoes the key in it', async () => {
    const { fetchFn } = fakeFetch(() => new Response(`{"model":"jev-2026-12-01","echo":"${KEY}"}`, { status: 200 }));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await doctorJevCommand({}, envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn)).toBe(0);
    const printed = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    for (const fragment of [KEY, ...fragments(KEY, 8)]) {
      expect(printed).not.toContain(fragment);
    }
  });

  it('sends nothing without a key and says so', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const checks = await diagnoseJev(envFor({ ...enabled }), fetchFn);
    expect(calls).toHaveLength(0);
    expect(checkOf(checks, 'key')).toMatchObject({
      status: 'warn',
      message: 'TYPESAFE_API_KEY is not set (in the process environment or the env block of settings.json): no Jev request can be sent',
    });
    expect(checkOf(checks, 'probe')).toMatchObject({ status: 'skip', message: 'not sent: no key' });
  });

  it('an empty key in the process environment is reported as empty, also when the settings hold a key, and no key is sent', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const env = jevEnvironmentFromSettings(envFor({ ...enabled, TYPESAFE_API_KEY: '' }), { env: { TYPESAFE_API_KEY: KEY } });
    // The merged environment keeps the blank key blank, so the settings key is not used (a mutant that fills it fails here).
    expect(env.TYPESAFE_API_KEY).toBe('');
    const checks = await diagnoseJev(env, fetchFn);
    expect(calls).toHaveLength(0);
    expect(checkOf(checks, 'key')).toMatchObject({
      status: 'warn',
      message: 'TYPESAFE_API_KEY is set but empty: the empty value hides any key of the settings, so no Jev request can be sent',
    });
    expect(JSON.stringify(checks)).not.toContain(KEY);
  });

  it('a literal loopback endpoint needs no key: the probe goes out with no Authorization header and the key check does not warn', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const checks = await diagnoseJev(envFor({ OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: 'http://127.0.0.1:9/v1/systemone' }), fetchFn);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(checkOf(checks, 'key')).toMatchObject({ status: 'ok' });
    expect(checkOf(checks, 'probe')).toMatchObject({ status: 'ok' });
    expect(checkOf(checks, 'probe').message).not.toContain('key accepted');
  });

  it('a loopback endpoint with a key still gets no key in the probe', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    await diagnoseJev(envFor({ OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: 'http://[::1]:9/v1/systemone', TYPESAFE_API_KEY: KEY }), fetchFn);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('localhost without a key is not probed: only the literal loopback addresses need no key', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const checks = await diagnoseJev(envFor({ OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: 'http://localhost:9/v1/systemone' }), fetchFn);
    expect(calls).toHaveLength(0);
    expect(checkOf(checks, 'probe')).toMatchObject({ status: 'skip', message: 'not sent: no key' });
  });

  it('flags a blank key and still lets the endpoint answer for it', async () => {
    const { fetchFn, calls } = fakeFetch(status(401));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: '   ' }), fetchFn);
    expect(checkOf(checks, 'key')).toMatchObject({ status: 'warn', message: 'TYPESAFE_API_KEY is set but blank' });
    expect(calls).toHaveLength(1);
  });

  it('sends nothing when OMC_JEV=off, even with a key', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const checks = await diagnoseJev(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV: 'off', OMC_JEV_ENDPOINT: ENDPOINT }), fetchFn);
    expect(calls).toHaveLength(0);
    expect(checkOf(checks, 'points')).toMatchObject({ status: 'warn', message: 'OMC_JEV=off: every point is off' });
    expect(checkOf(checks, 'probe')).toMatchObject({ status: 'skip', message: 'not sent: OMC_JEV=off' });
  });

  it('sends nothing when no point is enabled, since a key alone sends nothing', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const checks = await diagnoseJev(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV_ENDPOINT: ENDPOINT }), fetchFn);
    expect(calls).toHaveLength(0);
    expect(checkOf(checks, 'points')).toMatchObject({ status: 'warn', message: 'no point is enabled: set OMC_JEV or OMC_JEV_PROFILE (a key alone sends nothing)' });
    expect(checkOf(checks, 'probe')).toMatchObject({ status: 'skip', message: 'not sent: no point is enabled' });
  });

  it('says the key or the endpoint is the cause when a point is named but neither can be used, and sends nothing', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const message = 'no point is enabled: the key or the endpoint cannot be used (see the key check)';
    const noKey = await diagnoseJev(envFor({ OMC_JEV: 'content-rule-judge', OMC_JEV_ENDPOINT: ENDPOINT }), fetchFn);
    expect(checkOf(noKey, 'points')).toMatchObject({ status: 'warn', message });
    const blankKey = await diagnoseJev(envFor({ TYPESAFE_API_KEY: '', OMC_JEV: 'content-rule-judge', OMC_JEV_ENDPOINT: ENDPOINT }), fetchFn);
    expect(checkOf(blankKey, 'points')).toMatchObject({ status: 'warn', message });
    const strict = await diagnoseJev(envFor({ TYPESAFE_API_KEY: KEY, OMC_SECURITY: 'strict', OMC_JEV: 'content-rule-judge', OMC_JEV_ENDPOINT: ENDPOINT }), fetchFn);
    expect(checkOf(strict, 'points')).toMatchObject({ status: 'warn', message });
    expect(calls).toHaveLength(0);
    expect(JSON.stringify([noKey, blankKey, strict])).not.toContain(KEY);
  });

  it('names the removed points of OMC_JEV as ignored, with and without an enabled point', async () => {
    const { fetchFn } = fakeFetch(status(200));
    const env = { TYPESAFE_API_KEY: KEY, OMC_JEV_ENDPOINT: ENDPOINT };
    const none = await diagnoseJev(envFor({ ...env, OMC_JEV: 'skill-trigger:active' }), fetchFn);
    expect(checkOf(none, 'points')).toMatchObject({
      status: 'warn',
      message: 'no point is enabled: set OMC_JEV or OMC_JEV_PROFILE (a key alone sends nothing); ignored, unknown points: skill-trigger',
    });
    const one = await diagnoseJev(envFor({ ...env, OMC_JEV: 'content-rule-judge,task-size' }), fetchFn);
    expect(checkOf(one, 'points')).toMatchObject({
      status: 'ok',
      message: '1 enabled (0 active, 1 shadow); ignored, unknown points: task-size',
    });
  });

  it('prints no part of a profile that holds the key, and sends nothing', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const checks = await diagnoseJev(envFor({ TYPESAFE_API_KEY: KEY, OMC_JEV_ENDPOINT: ENDPOINT, OMC_JEV_PROFILE: `minimal-${KEY}` }), fetchFn);
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(checks)).not.toContain(KEY);
  });

  it('does not send the key over plain http to a remote host', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY, OMC_JEV_ENDPOINT: 'http://jev.example.test/v1/systemone' }), fetchFn);
    expect(calls).toHaveLength(0);
    expect(checkOf(checks, 'endpoint').status).toBe('warn');
    expect(checkOf(checks, 'endpoint').message).toContain('must use https');
    expect(checkOf(checks, 'probe')).toMatchObject({ status: 'skip', message: 'not sent: endpoint is not safe for the key' });
  });

  it('probes plain http to a loopback host', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY, OMC_JEV_ENDPOINT: 'http://127.0.0.1:9/v1' }), fetchFn);
    expect(calls).toHaveLength(1);
    expect(checkOf(checks, 'endpoint').status).toBe('ok');
  });

  it('reports an endpoint that is not a URL and does not probe it', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY, OMC_JEV_ENDPOINT: 'not a url' }), fetchFn);
    expect(calls).toHaveLength(0);
    expect(checkOf(checks, 'endpoint')).toMatchObject({ status: 'warn', message: 'not a valid URL' });
  });
});

describe('doctorJevCommand', () => {
  it('prints the checks as JSON with --json and exits 0 without a key', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const exitCode = await doctorJevCommand({ json: true }, envFor({ ...enabled }), fetchFn);

    expect(exitCode).toBe(0);
    expect(calls).toHaveLength(0);
    const printed = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as { checks: JevCheck[] };
    expect(printed.checks.map((check) => check.id)).toEqual(['key', 'points', 'endpoint', 'probe', 'model']);
  });
});

describe('the key check of what the doctor prints', () => {
  /** The last 8 characters of KEY: a fragment of exactly the length the check holds. */
  const FRAGMENT = KEY.slice(-8);

  it('withholds a fragment in the endpoint address and in the model, in the whole text and in the JSON', async () => {
    const endpoint = `https://jev.example.test/${FRAGMENT}/v1`;
    const { fetchFn, calls } = fakeFetch(() => new Response('{}', { status: 200 }));
    const env = envFor({ OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: endpoint, TYPESAFE_API_KEY: KEY, OMC_JEV_MODEL: `jev-${FRAGMENT}` });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await doctorJevCommand({}, env, fetchFn)).toBe(0);
    expect(await doctorJevCommand({ json: true }, env, fetchFn)).toBe(0);

    // The request still carries the configured address and model: only the printed text is checked.
    expect(calls.map((call) => call.url)).toEqual([endpoint, endpoint]);
    expect(JSON.parse(String(calls[0].init.body)).model).toBe(`jev-${FRAGMENT}`);
    const [text = '', json = ''] = logSpy.mock.calls.map((call) => String(call[0]));
    expect(text).toContain(`endpoint: ${WITHHELD}`);
    expect(text).toContain(`${WITHHELD} accepted by the endpoint`);
    for (const output of [text, json]) {
      expect(output).not.toContain(FRAGMENT);
      expect(output).not.toContain(KEY);
      expect(holdsPartOfKey(output, KEY)).toBe(false);
    }
  });

  it('withholds a fragment in the reason an endpoint over plain http is not used, and sends nothing', async () => {
    const { fetchFn, calls } = fakeFetch(status(200));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const env = envFor({ ...enabled, TYPESAFE_API_KEY: KEY, OMC_JEV_ENDPOINT: `http://jev.example.test/${FRAGMENT}/v1` });

    expect(await doctorJevCommand({}, env, fetchFn)).toBe(0);

    expect(calls).toHaveLength(0);
    const text = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(text).toContain(`endpoint: ${WITHHELD}: must use https`);
    expect(text).not.toContain(FRAGMENT);
    expect(holdsPartOfKey(text, KEY)).toBe(false);
  });

  it('withholds a fragment in the error line it prints when the configuration cannot be read', async () => {
    const env = new Proxy({ TYPESAFE_API_KEY: KEY } as NodeJS.ProcessEnv, {
      get(target, name) {
        if (name === 'OMC_JEV') throw new Error(`cannot read ${FRAGMENT}`);
        return Reflect.get(target, name);
      },
    });
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    const { fetchFn, calls } = fakeFetch(status(200));

    expect(await doctorJevCommand({}, env, fetchFn)).toBe(1);

    expect(calls).toHaveLength(0);
    // The error text holds the fragment, so the whole text is withheld; the line keeps its prefix.
    expect(errors).toEqual([`[OMC] Failed to load Jev configuration: ${WITHHELD}`]);
    expect(errors[0]).not.toContain(FRAGMENT);
  });
});

describe('the key check of the doctor, beyond the endpoint and the model', () => {
  /** The last 8 characters of KEY: a fragment of exactly the length the check holds. */
  const FRAGMENT = KEY.slice(-8);

  it('withholds a fragment in the calibration version of the registry, in the check and in the JSON', async () => {
    const { fetchFn } = fakeFetch(() => new Response(JSON.stringify({ model: 'jev-2026-11-01' }), { status: 200 }));
    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn, calibrated(`jev-${FRAGMENT}`));
    expect(checkOf(checks, 'model')).toMatchObject({ status: 'warn', message: WITHHELD });
    const text = JSON.stringify(checks);
    expect(text).not.toContain(FRAGMENT);
    expect(holdsPartOfKey(text, KEY)).toBe(false);
  });

  it('withholds a fragment in the error line when the key is only in the env block of settings.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jev-doctor-block-'));
    try {
      writeFileSync(join(dir, 'settings.json'), JSON.stringify({ env: { TYPESAFE_API_KEY: KEY, ...enabled } }));
      // The variables the command reads by default, with the Jev read failing on the one variable that holds the endpoint.
      const source = jevEnvironment({}, join(dir, 'settings.json')).env;
      const env = new Proxy(source, {
        get(target, name) {
          if (name === 'OMC_JEV') throw new Error(`cannot read ${FRAGMENT}`);
          return Reflect.get(target, name);
        },
      });
      const errors: string[] = [];
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        errors.push(args.map(String).join(' '));
      });
      const { fetchFn, calls } = fakeFetch(status(200));

      expect(await doctorJevCommand({}, env, fetchFn)).toBe(1);

      expect(calls).toHaveLength(0);
      expect(errors).toEqual([`[OMC] Failed to load Jev configuration: ${WITHHELD}`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('withholds every status that the key equals, and prints no undefined when the key is a short word', async () => {
    const env = envFor({ ...enabled, TYPESAFE_API_KEY: 'ok' });
    const checks = await diagnoseJev(env, fakeFetch(status(200)).fetchFn);
    for (const check of checks) expect(['info', 'warn', 'skip', WITHHELD]).toContain(check.status);
    expect(checkOf(checks, 'key').status).toBe(WITHHELD);

    const printed = await printedFor('ok', false);
    expect(printed).not.toContain('undefined');
  });
});

describe('the settings env block the doctor reads', () => {
  it('reads OMC_STATE_DIR from settings.json, so its configuration resolves the log directory the hooks use', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jev-doctor-state-'));
    try {
      const central = join(dir, 'central');
      writeFileSync(join(dir, 'settings.json'), JSON.stringify({ env: { OMC_STATE_DIR: central, TYPESAFE_API_KEY: KEY, ...enabled } }));
      const env = jevEnvironment({}, join(dir, 'settings.json')).env;
      // What a hook resolves: Claude Code gives the hook the env block, so its process environment holds OMC_STATE_DIR.
      vi.stubEnv('OMC_STATE_DIR', central);
      vi.stubEnv('OMC_JEV_LOG_DIR', '');
      const hookLogDir = parseJevConfig(process.env).logDir;
      vi.unstubAllEnvs();

      expect(parseJevConfig(env).logDir).toBe(hookLogDir);
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const { fetchFn, calls } = fakeFetch(status(200));
      expect(await doctorJevCommand({ json: true }, env, fetchFn)).toBe(0);
      expect(calls).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the notice that the legacy and the centralized state directory both exist, in the doctor', () => {
  it('withholds the notice when the centralized path holds a fragment of the key, in stderr and in the output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jev-doctor-notice-'));
    try {
      const central = join(dir, `state-${KEY.slice(-8)}`);
      // A project outside git with a legacy .omc directory; getOmcRoot finds the centralized directory of such a project under `non-git`.
      mkdirSync(join(dir, 'project', '.omc'), { recursive: true });
      mkdirSync(join(central, 'non-git'), { recursive: true });
      vi.spyOn(process, 'cwd').mockReturnValue(join(dir, 'project'));
      const stderr: string[] = [];
      const stdout: string[] = [];
      const recordInto = (sink: string[]) => (...args: unknown[]) => {
        sink.push(args.map(String).join(' '));
      };
      vi.spyOn(console, 'warn').mockImplementation(recordInto(stderr));
      vi.spyOn(console, 'error').mockImplementation(recordInto(stderr));
      vi.spyOn(console, 'log').mockImplementation(recordInto(stdout));
      const { fetchFn } = fakeFetch(status(200));
      const env = { TYPESAFE_API_KEY: KEY, ...enabled, OMC_STATE_DIR: central, OMC_JEV_LOG_DIR: '' };

      expect(await doctorJevCommand({}, env, fetchFn)).toBe(0);

      expect(stderr).toEqual([WITHHELD]);
      const output = [...stderr, ...stdout].join('\n');
      expect(output).not.toContain(KEY.slice(-8));
      expect(holdsPartOfKey(output, KEY)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the settings file that cannot be read, in the doctor', () => {
  const JEV_NAMES = ['TYPESAFE_API_KEY', 'OMC_JEV', 'OMC_JEV_PROFILE', 'OMC_JEV_ENDPOINT', 'OMC_STATE_DIR', 'OMC_DISABLE_MULTIREPO', 'OMC_JEV_LOG_DIR'];

  /**
   * Runs the doctor as the CLI does, with no env argument: the Jev variables come from the process environment (the given
   * values, the others empty) and from the settings.json that `write` leaves in the configuration directory.
   */
  async function runAsCli(write: (settingsPath: string) => void, processValues: Record<string, string> = {}) {
    const configDir = mkdtempSync(join(tmpdir(), 'jev-doctor-config-'));
    const settingsPath = join(configDir, 'settings.json');
    try {
      write(settingsPath);
      for (const name of JEV_NAMES) {
        if (name === 'TYPESAFE_API_KEY' && processValues[name] === undefined) unsetKey();
        else vi.stubEnv(name, processValues[name] ?? '');
      }
      vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
      const stderr: string[] = [];
      const stdout: string[] = [];
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        stderr.push(args.map(String).join(' '));
      });
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        stdout.push(args.map(String).join(' '));
      });
      const { fetchFn, calls } = fakeFetch(status(200));
      const exitCode = await doctorJevCommand({}, undefined, fetchFn);
      return { exitCode, stderr, stdout, probes: calls.length, settingsPath };
    } finally {
      vi.unstubAllEnvs();
      rmSync(configDir, { recursive: true, force: true });
    }
  }

  const UNREADABLE: Array<[string, (settingsPath: string) => void]> = [
    ['is not valid JSON', (path) => writeFileSync(path, '{broken')],
    ['cannot be read, because it is a directory', (path) => mkdirSync(path)],
    ['is a JSON array, not an object', (path) => writeFileSync(path, '[]')],
    ['has an env block that is not an object', (path) => writeFileSync(path, JSON.stringify({ env: [KEY] }))],
  ];

  it.each(UNREADABLE)('exits 1 with the read error when the settings file %s, and no variable is in the process', async (_case, write) => {
    const run = await runAsCli(write);

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toEqual([
      `[OMC] Failed to load Jev configuration: settings file ${run.settingsPath} cannot be read, or is not a JSON object whose env block, if any, is an object`,
    ]);
    expect(run.stdout).toEqual([]);
    expect(run.probes).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('a named pipe as the settings file is not waited for: exits 1 with the same read error and sends no probe', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'jev-doctor-config-'));
    try {
      const settingsPath = join(configDir, 'settings.json');
      execFileSync('mkfifo', [settingsPath]);
      const run = runChild(
        `const { doctorJevCommand } = await import(${JSON.stringify(DOCTOR_URL)});\n` +
          'const out = [];\nconst err = [];\n' +
          'console.log = (...args) => out.push(args.map(String).join(" "));\n' +
          'console.error = (...args) => err.push(args.map(String).join(" "));\n' +
          'let probes = 0;\n' +
          'const fetchFn = async () => { probes += 1; return new Response(null, { status: 200 }); };\n' +
          'const exitCode = await doctorJevCommand({}, undefined, fetchFn);\n' +
          'process.stdout.write(JSON.stringify({ exitCode, stdout: out, stderr: err, probes }));',
        childEnv({ CLAUDE_CONFIG_DIR: configDir }),
      );

      expect(run.status, `the doctor returns (a read that waits for a named pipe never ends): ${run.detail}`).toBe(0);
      expect(JSON.parse(run.stdout)).toEqual({
        exitCode: 1,
        stdout: [],
        stderr: [
          `[OMC] Failed to load Jev configuration: settings file ${settingsPath} cannot be read, or is not a JSON object whose env block, if any, is an object`,
        ],
        probes: 0,
      });
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('exits 1 with the same read error when the variables are also in the process, and sends no probe', async () => {
    const run = await runAsCli((path) => writeFileSync(path, '{broken'), { TYPESAFE_API_KEY: KEY, OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: ENDPOINT });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toEqual([
      `[OMC] Failed to load Jev configuration: settings file ${run.settingsPath} cannot be read, or is not a JSON object whose env block, if any, is an object`,
    ]);
    expect(run.probes).toBe(0);
    expect(run.stderr.join('\n')).not.toContain(KEY.slice(-8));
  });

  it('exits 1 with the same read error for a literal loopback endpoint with no key, and sends no probe', async () => {
    const run = await runAsCli((path) => writeFileSync(path, '{broken'), { OMC_JEV: 'content-rule-judge:active', OMC_JEV_ENDPOINT: 'http://127.0.0.1:9/v1/systemone' });

    expect(run.exitCode).toBe(1);
    expect(run.stderr).toEqual([
      `[OMC] Failed to load Jev configuration: settings file ${run.settingsPath} cannot be read, or is not a JSON object whose env block, if any, is an object`,
    ]);
    expect(run.stdout).toEqual([]);
    expect(run.probes).toBe(0);
  });

  it('does not fail on a settings file that does not exist: exit 0, and the key is reported missing', async () => {
    const run = await runAsCli(() => {});

    expect(run.exitCode).toBe(0);
    expect(run.stderr).toEqual([]);
    expect(run.stdout.join('\n')).toContain('TYPESAFE_API_KEY is not set');
  });
});

describe('the label, the heading and the mark that the key equals, in the doctor text', () => {
  it('withholds the check line whose label the key equals as a word', async () => {
    const { fetchFn } = fakeFetch(status(200));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await doctorJevCommand({}, envFor({ ...enabled, TYPESAFE_API_KEY: 'model' }), fetchFn)).toBe(0);

    const printed = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(printed).toContain(WITHHELD);
    expect(printed).not.toContain('model:');
  });

  it('withholds the check line whose label is a key of 8 characters, which the label holds in full', async () => {
    const { fetchFn } = fakeFetch(status(200));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await doctorJevCommand({}, envFor({ ...enabled, TYPESAFE_API_KEY: 'endpoint' }), fetchFn)).toBe(0);

    const printed = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(printed).toContain(WITHHELD);
    expect(printed).not.toContain('endpoint:');
  });

  it('withholds the status mark that the key equals', async () => {
    const { fetchFn } = fakeFetch(status(200));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await doctorJevCommand({}, envFor({ TYPESAFE_API_KEY: 'skip' }), fetchFn)).toBe(0);

    const printed = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(printed).toContain(WITHHELD);
    expect(printed).not.toContain('skip');
  });

  it('withholds the heading when the key equals a word of it', async () => {
    const { fetchFn } = fakeFetch(status(200));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await doctorJevCommand({}, envFor({ TYPESAFE_API_KEY: 'diagnosis' }), fetchFn)).toBe(0);

    const printed = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(printed).toContain(WITHHELD);
    expect(printed).not.toContain('diagnosis');
  });

  it('withholds the error line when the key equals a word of its prefix', async () => {
    const env = new Proxy({ TYPESAFE_API_KEY: 'configuration' } as NodeJS.ProcessEnv, {
      get(target, name) {
        if (name === 'OMC_JEV') throw new Error('cannot read the file');
        return Reflect.get(target, name);
      },
    });
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    const { fetchFn, calls } = fakeFetch(status(200));

    expect(await doctorJevCommand({}, env, fetchFn)).toBe(1);

    expect(calls).toHaveLength(0);
    expect(errors).toEqual([WITHHELD]);
  });
});

/** The lines `omc doctor jev` prints with `env`, colour codes removed: what the reader sees. The probe answers 200 with `body`. */
async function seenLines(env: NodeJS.ProcessEnv, body: string | null = null): Promise<string[]> {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const { fetchFn } = fakeFetch(() => new Response(body, { status: 200 }));
  expect(await doctorJevCommand({}, env, fetchFn)).toBe(0);
  return logSpy.mock.calls
    .map((call) => String(call[0]).replace(/\u001b\[[0-9;]*m/g, ''))
    .join('\n')
    .split('\n');
}

describe('the whole check line, its mark included, in the doctor text', () => {
  it('withholds the skipped model line when the key is skipmodel, which the skip mark and the id model make up together', async () => {
    const lines = await seenLines(envFor({ TYPESAFE_API_KEY: 'skipmodel' }));
    expect(lines).toContain(WITHHELD);
    for (const line of lines) expect(holdsPartOfKey(line, 'skipmodel')).toBe(false);
  });

  it.each(['okmodel', 'ok model'])('withholds the ok model line when the key is %s, which the ok mark and the id model make up together', async (key) => {
    const lines = await seenLines(envFor({ ...enabled, TYPESAFE_API_KEY: key }), '{}');
    expect(lines).toContain(WITHHELD);
    for (const line of lines) expect(holdsPartOfKey(line, key)).toBe(false);
  });

  it('withholds the value of the model line when the key is a short key with a space that the model name holds, and keeps the label', async () => {
    const lines = await seenLines(envFor({ ...enabled, TYPESAFE_API_KEY: 'API key', OMC_JEV_MODEL: 'API key' }), '{}');
    expect(lines).toContain(`  ok   model: ${WITHHELD} accepted by the endpoint (it named no served model, so the calibration is not compared)`);
    for (const line of lines) expect(holdsPartOfKey(line, 'API key')).toBe(false);
  });

  it('withholds the endpoint check line when the endpoint holds a short key with a space, which the rewritten URL would encode', async () => {
    const env = envFor({ ...enabled, TYPESAFE_API_KEY: 'API key', OMC_JEV_ENDPOINT: 'https://jev.example.test/API key' });
    const lines = await seenLines(env, '{}');
    expect(lines).toContain(`  ok   endpoint: ${WITHHELD}`);
    expect(lines.join('\n')).not.toContain('%20');
    for (const line of lines) expect(holdsPartOfKey(line, 'API key')).toBe(false);
  });

  it('withholds the endpoint in the JSON when the endpoint holds a key of 8 characters or more split by spaces', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const env = envFor({ ...enabled, TYPESAFE_API_KEY: 'tsk test key 12', OMC_JEV_ENDPOINT: 'https://jev.example.test/tsk test key 12' });
    expect(await doctorJevCommand({ json: true }, env, fakeFetch(status(200)).fetchFn)).toBe(0);
    const printed = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(printed).toContain(`"message": "${WITHHELD}"`);
    expect(printed).not.toContain('%20');
    expect(holdsPartOfKey(printed, 'tsk test key 12')).toBe(false);
  });

  it('withholds the line when the key runs from the id into the start of the model value', async () => {
    const lines = await seenLines(envFor({ TYPESAFE_API_KEY: 'model:gpt-5', OMC_JEV_MODEL: 'gpt-5-mini' }));
    expect(lines).toContain(WITHHELD);
    expect(lines.join('\n')).not.toContain('gpt-5');
    for (const line of lines) expect(holdsPartOfKey(line, 'model:gpt-5')).toBe(false);
  });

  it('masks only the value of an ordinary key that the model holds: the label and the mark stay', async () => {
    const lines = await seenLines(envFor({ ...enabled, TYPESAFE_API_KEY: KEY, OMC_JEV_MODEL: `jev-${KEY}` }), '{}');
    expect(lines).toContain(`  ok   model: ${WITHHELD} accepted by the endpoint (it named no served model, so the calibration is not compared)`);
  });
});

/** Words the output prints, each of them a value a key may equal: the output must not show such a key in any form. */
const COLLIDING_KEYS = ['key', 'set', 'withheld', 'ok', 'unset', '***', '[withheld]'];

/** The shape of a JSON value: its property names at every depth, each other value replaced by the word leaf. */
function shapeOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shapeOf);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, shapeOf(item)]));
  }
  return 'leaf';
}

/** Every string value of a JSON value, at any depth. */
function stringsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(stringsOf);
  return [];
}

/** What `omc doctor jev` prints with the enabled Jev variables and the key `key`: the text, or the JSON when `json` is set. */
async function printedFor(key: string, json: boolean): Promise<string> {
  const printed: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    printed.push(String(line));
  });
  expect(await doctorJevCommand({ json }, envFor({ ...enabled, TYPESAFE_API_KEY: key }), fakeFetch(status(200)).fetchFn)).toBe(0);
  return printed.join('\n');
}

describe('a key equal to a word the doctor prints', () => {
  it.each([
    ['key', '[withheld]'],
    ['set', '[withheld]'],
    ['ok', '[withheld]'],
    ['unset', '[withheld]'],
    ['withheld', '***'],
    ['[withheld]', '***'],
    ['***', '[withheld]'],
    [KEY, '[withheld]'],
  ])('the placeholder for the key %s is %s', (key, placeholder) => {
    expect(withheldText(key)).toBe(placeholder);
  });

  it.each(COLLIDING_KEYS)('withholds the key %s in the text and in the JSON, and keeps the shape of the checks', async (key) => {
    const text = await printedFor(key, false);
    const json = await printedFor(key, true);
    for (const line of text.split('\n')) expect(holdsPartOfKey(line, key)).toBe(false);
    for (const value of stringsOf(JSON.parse(json))) expect(holdsPartOfKey(value, key)).toBe(false);
    expect(holdsPartOfKey(withheldText(key), key)).toBe(false);
    expect(shapeOf(JSON.parse(json))).toEqual(shapeOf(JSON.parse(await printedFor('unrelated-key-0987', true))));
  });

  it('withholds the message of the key check, which holds the word set, in the JSON and in the text', async () => {
    const json = JSON.parse(await printedFor('set', true)) as { checks: JevCheck[] };
    expect(json.checks.find((check) => check.id === 'key')).toMatchObject({ status: 'ok', message: WITHHELD });
    expect(await printedFor('set', false)).toContain(`key: ${WITHHELD}`);
  });
});

describe('a key equal to a JSON property name of the doctor', () => {
  it.each(['checks', 'message'])('prints the literal null with exit code 0 when the key is the property name %s, the second one at depth 2', async (key) => {
    expect(await printedFor(key, true)).toBe('null');
  });

  it('prints the checks as an object when the key equals no property name', async () => {
    expect(JSON.parse(await printedFor('unrelated-key-0987', true))).toMatchObject({ checks: expect.any(Array) });
  });
});

describe('the external LLM switch read from the project root, from a subdirectory', () => {
  let base: string;
  let root: string;
  let sub: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'jev-doctor-project-')));
    root = join(base, 'repo');
    sub = join(root, 'src');
    mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: root });
    // The home and the user configuration are empty, so only the project file of the root can set the switch.
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    vi.stubEnv('XDG_CONFIG_HOME', join(base, 'config'));
    vi.stubEnv('APPDATA', join(base, 'appdata'));
    vi.spyOn(process, 'cwd').mockReturnValue(sub);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  function writeProjectConfig(content: string): void {
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(join(root, '.claude', 'omc.jsonc'), content);
  }

  it('refuses the key and sends nothing when the project file of the root sets disableExternalLLM', async () => {
    writeProjectConfig(JSON.stringify({ security: { disableExternalLLM: true } }));
    const { fetchFn, calls } = fakeFetch(status(200));

    const checks = await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fetchFn);

    expect(calls).toHaveLength(0);
    expect(checkOf(checks, 'key').message).toContain('external LLM use is disabled');
    expect(JSON.stringify(checks)).not.toContain(KEY);
  });

  it('names the project config file of the root that cannot be parsed', async () => {
    writeProjectConfig('{"security": { "disableExternalLLM": true ');
    const warnings: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    });

    await diagnoseJev(envFor({ ...enabled, TYPESAFE_API_KEY: KEY }), fakeFetch(status(200)).fetchFn);

    expect(warnings).toContain(`${join(root, '.claude', 'omc.jsonc')} cannot be read as JSON, so the security settings in it are not applied`);
  });
});

describe('omc doctor jev (Commander)', () => {
  const originalSkipParse = process.env.OMC_CLI_SKIP_PARSE;

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
    else process.env.OMC_CLI_SKIP_PARSE = originalSkipParse;
  });

  it('registers doctor jev and runs it with --json without any key, exiting 0 and sending nothing', async () => {
    process.env.OMC_CLI_SKIP_PARSE = '1';
    unsetKey();
    for (const name of ['OMC_JEV', 'OMC_JEV_PROFILE', 'OMC_JEV_ENDPOINT', 'OMC_JEV_LOG_DIR']) vi.stubEnv(name, '');
    // A directory with no settings file: the command reads the env block of none.
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(tmpdir(), 'jev-doctor-no-config-dir'));
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    const program = buildProgram();
    const doctorCmd = program.commands.find((command) => command.name() === 'doctor');
    expect(doctorCmd?.commands.map((command) => command.name())).toContain('jev');

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as () => never);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await program.parseAsync(['node', 'omc', 'doctor', 'jev', '--json']);

    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({ checks: expect.any(Array) });
  });
});
