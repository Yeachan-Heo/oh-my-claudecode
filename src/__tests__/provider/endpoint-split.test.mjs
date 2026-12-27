/* global process, URL, fetch */
// Worker endpoint split: worker.baseUrl of the profile, the worker role of resolveEndpoint, the worker gateway
// (state directory proxy-worker, provider-proxy --role worker) and the MiniMax and Synthetic presets.
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { fakeClaude, fakeProvider, makeTmp, stubProxyProcess, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const state = require('../../../scripts/provider/lib/proxy-state.cjs');
const profileLib = require('../../../scripts/provider/lib/profile.cjs');
const PROXY = fileURLToPath(new URL('../../../scripts/provider/provider-proxy.mjs', import.meta.url));
const TASK = fileURLToPath(new URL('../../../scripts/provider/provider-task.cjs', import.meta.url));
const EXAMPLES = fileURLToPath(new URL('../../../examples/provider/', import.meta.url));
const WORKER_URL = 'https://b.example/anthropic';

function writeState(dir, { pid, port }) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'proxy.pid'), `${pid}\n`);
  writeFileSync(join(dir, 'proxy.port'), `${port}\n`);
  writeFileSync(join(dir, 'proxy.target'), 'https://llm.acme.example/anthropic\n');
}

// A fake claude that records argv and the value of ANTHROPIC_AUTH_TOKEN (fakeClaude records the variable names only).
function tokenClaude(dir) {
  const file = join(dir, 'fake-claude-token');
  const body = [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    'const home = process.env.HOME;',
    'fs.writeFileSync(home + "/fake.argv", JSON.stringify(process.argv.slice(2)));',
    'fs.writeFileSync(home + "/fake.token", process.env.ANTHROPIC_AUTH_TOKEN ?? "");',
    'process.exit(0);',
    '',
  ].join('\n');
  writeFileSync(file, body, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

function loadWith(dir, overrides = {}) {
  const { env } = writeProfile(dir, overrides);
  const { profile } = profileLib.loadProfile(env);
  return { env, profile };
}

describe.skipIf(process.platform === 'win32')('worker endpoint split', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('endpoint-split-');
  });
  afterAll(() => {
    tmp.cleanup();
  });

  it('worker.baseUrl defaults to null and accepts an https URL or a loopback http URL', () => {
    expect(loadWith(join(tmp.dir, 'default')).profile.worker.baseUrl).toBeNull();
    expect(loadWith(join(tmp.dir, 'https'), { worker: { baseUrl: WORKER_URL } }).profile.worker.baseUrl).toBe(WORKER_URL);
    expect(loadWith(join(tmp.dir, 'loop'), { worker: { baseUrl: 'http://127.0.0.1:9/anthropic' } }).profile.worker.baseUrl).toBe('http://127.0.0.1:9/anthropic');
  });

  it('worker.baseUrl over http to a remote host is a profile error (exit 2) that names the field', () => {
    const { env } = writeProfile(join(tmp.dir, 'remote'), { worker: { baseUrl: 'http://example.com' } });
    let caught = null;
    try {
      profileLib.loadProfile(env);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(profileLib.ProfileError);
    expect(caught.exit).toBe(2);
    expect(caught.message).toContain('profiles.acme.worker.baseUrl');
  });

  it('the interactive role takes the loopback address of a live interactive gateway; the worker role takes worker.baseUrl when no worker gateway runs', async () => {
    const dir = join(tmp.dir, 'direct');
    const { env, profile } = loadWith(dir, { worker: { baseUrl: WORKER_URL } });
    const stub = stubProxyProcess(join(tmp.dir, 'stub-direct'));
    try {
      writeState(state.proxyDir(profile, env), { pid: stub.pid, port: 41030 });
      expect(state.resolveEndpoint(profile, env)).toEqual({ baseUrl: 'http://127.0.0.1:41030', viaProxy: true, clientToken: state.PROXY_PLACEHOLDER_TOKEN });
      expect(state.resolveEndpoint(profile, env, 'worker')).toEqual({ baseUrl: WORKER_URL, viaProxy: false, clientToken: null });
    } finally {
      await stub.stop();
    }
  });

  it('the worker role takes the loopback address and client token of a live worker gateway; the interactive role never sees it', async () => {
    const dir = join(tmp.dir, 'worker-live');
    const { env, profile } = loadWith(dir, { worker: { baseUrl: WORKER_URL } });
    expect(state.proxyDir(profile, env)).toBe(join(dir, 'state', 'proxy'));
    expect(state.proxyDir(profile, env, 'worker')).toBe(join(dir, 'state', 'proxy-worker'));
    const stub = stubProxyProcess(join(tmp.dir, 'stub-worker-live'));
    try {
      const workerDir = state.proxyDir(profile, env, 'worker');
      writeState(workerDir, { pid: stub.pid, port: 41031 });
      writeFileSync(join(workerDir, 'client-token'), 'wtok-0123456789\n');
      expect(state.resolveEndpoint(profile, env, 'worker')).toEqual({ baseUrl: 'http://127.0.0.1:41031', viaProxy: true, clientToken: 'wtok-0123456789' });
      expect(state.resolveEndpoint(profile, env)).toEqual({ baseUrl: profile.baseUrl, viaProxy: false, clientToken: null });
    } finally {
      await stub.stop();
    }
  });

  it('the test pair wins over every gateway and over worker.baseUrl, for both roles', async () => {
    const dir = join(tmp.dir, 'pair');
    const { env, profile } = loadWith(dir, { worker: { baseUrl: WORKER_URL } });
    const pairEnv = { ...env, OMC_PROVIDER_BASE_URL: 'http://127.0.0.1:41999', OMC_PROVIDER_API_KEY_FILE: join(dir, 'pair-key') };
    const stub = stubProxyProcess(join(tmp.dir, 'stub-pair'));
    try {
      writeState(state.proxyDir(profile, env, 'worker'), { pid: stub.pid, port: 41032 });
      const expected = { baseUrl: 'http://127.0.0.1:41999', viaProxy: false, clientToken: null };
      expect(state.resolveEndpoint(profile, pairEnv)).toEqual(expected);
      expect(state.resolveEndpoint(profile, pairEnv, 'worker')).toEqual(expected);
    } finally {
      await stub.stop();
    }
  });

  it('without worker.baseUrl both roles give the same endpoint, and a worker gateway is not used', async () => {
    const dir = join(tmp.dir, 'same');
    const { env, profile } = loadWith(dir);
    expect(profile.worker.baseUrl).toBeNull();
    expect(state.resolveEndpoint(profile, env, 'worker')).toEqual(state.resolveEndpoint(profile, env));
    const stub = stubProxyProcess(join(tmp.dir, 'stub-same'));
    try {
      writeState(state.proxyDir(profile, env, 'worker'), { pid: stub.pid, port: 41033 });
      expect(state.resolveEndpoint(profile, env, 'worker')).toEqual({ baseUrl: profile.baseUrl, viaProxy: false, clientToken: null });
      writeState(state.proxyDir(profile, env), { pid: stub.pid, port: 41034 });
      expect(state.resolveEndpoint(profile, env, 'worker')).toEqual(state.resolveEndpoint(profile, env));
      expect(state.resolveEndpoint(profile, env, 'worker')).toEqual({ baseUrl: 'http://127.0.0.1:41034', viaProxy: true, clientToken: state.PROXY_PLACEHOLDER_TOKEN });
    } finally {
      await stub.stop();
    }
  });

  it('start with --role worker needs worker.baseUrl: exit 2 with the field named, and no state directory is created', () => {
    const dir = join(tmp.dir, 'no-worker-url');
    const { env } = writeProfile(dir);
    const run = spawnSync(process.execPath, [PROXY, 'start', '--profile', 'acme', '--role', 'worker'], { encoding: 'utf8', env });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('worker.baseUrl');
    expect(existsSync(join(dir, 'state', 'proxy-worker'))).toBe(false);
  });

  it('an unknown --role is a usage error (exit 2)', () => {
    const { env } = writeProfile(join(tmp.dir, 'bad-role'));
    const run = spawnSync(process.execPath, [PROXY, 'status', '--profile', 'acme', '--role', 'reviewer'], { encoding: 'utf8', env });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('--role');
  });

  it('status with --role worker reads the worker gateway state directory, and the default status reads the interactive one', async () => {
    const dir = join(tmp.dir, 'status-worker');
    const { env, profile } = loadWith(dir, { worker: { baseUrl: WORKER_URL } });
    const stub = stubProxyProcess(join(tmp.dir, 'stub-status-worker'));
    try {
      writeState(state.proxyDir(profile, env, 'worker'), { pid: stub.pid, port: 41035 });
      const worker = spawnSync(process.execPath, [PROXY, 'status', '--json', '--profile', 'acme', '--role', 'worker'], { encoding: 'utf8', env });
      expect(worker.status).toBe(0);
      expect(JSON.parse(worker.stdout)).toMatchObject({ running: true, pid: stub.pid, port: 41035 });
      const interactive = spawnSync(process.execPath, [PROXY, 'status', '--json', '--profile', 'acme'], { encoding: 'utf8', env });
      expect(interactive.status).toBe(1);
      expect(JSON.parse(interactive.stdout)).toMatchObject({ running: false, pid: null });
    } finally {
      await stub.stop();
    }
  });

  it.each([
    ['minimax', 'https://api.minimax.io/anthropic', 'MiniMax-M3'],
    ['synthetic', 'https://api.synthetic.new/anthropic', 'hf:MiniMaxAI/MiniMax-M3'],
  ])('the %s preset loads without a warning, with its base URL and model and no worker address', (name, baseUrl, model) => {
    const warnings = [];
    const loaded = profileLib.loadProfile({ OMC_PROVIDER_PROFILES_FILE: join(EXAMPLES, `${name}.providers.jsonc`) }, { onWarning: (text) => warnings.push(text) });
    expect(warnings).toEqual([]);
    expect(loaded.profile.baseUrl).toBe(baseUrl);
    expect(loaded.profile.models.opus.id).toBe(model);
    expect(loaded.profile.models.sonnet.id).toBe(model);
    expect(loaded.profile.worker.baseUrl).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('worker gateway and the doctor smoke test use the worker endpoint', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('endpoint-split-gw-');
  });
  afterAll(() => {
    tmp.cleanup();
  });

  it('start --role worker runs a gateway of its own (state directory, own port, worker.baseUrl as upstream); stop --role worker leaves the interactive gateway running', async () => {
    const dir = join(tmp.dir, 'gateways');
    const upstream = await fakeProvider([{ status: 200, body: '{"ok":true}' }]);
    const { env, profile } = loadWith(dir, { worker: { baseUrl: upstream.url } });
    const cli = (args) => spawnSync(process.execPath, [PROXY, ...args, '--profile', 'acme'], { encoding: 'utf8', env, timeout: 60000 });
    try {
      const started = cli(['start', '--role', 'worker']);
      expect(started.status, started.stderr).toBe(0);
      const workerDir = state.proxyDir(profile, env, 'worker');
      const workerPort = Number(readFileSync(join(workerDir, 'proxy.port'), 'utf8'));
      const token = readFileSync(join(workerDir, 'client-token'), 'utf8').trim();
      const interactiveDir = state.proxyDir(profile, env);
      expect(existsSync(join(interactiveDir, 'proxy.port')), 'the worker start did not start the interactive gateway').toBe(false);

      const call = await fetch(`http://127.0.0.1:${workerPort}/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'acme-small[1m]', max_tokens: 1, messages: [] }),
      });
      expect(call.status).toBe(200);
      expect(upstream.requests, 'the worker gateway forwards to worker.baseUrl').toHaveLength(1);

      const interactive = cli(['start']);
      expect(interactive.status, interactive.stderr).toBe(0);
      const interactivePort = Number(readFileSync(join(interactiveDir, 'proxy.port'), 'utf8'));
      expect(interactivePort, 'the two gateways have two ports').not.toBe(workerPort);

      expect(cli(['stop', '--role', 'worker']).status).toBe(0);
      expect(JSON.parse(cli(['status', '--json', '--role', 'worker']).stdout)).toMatchObject({ running: false });
      expect(JSON.parse(cli(['status', '--json']).stdout), 'the interactive gateway is still running').toMatchObject({ running: true, port: interactivePort });
    } finally {
      cli(['stop', '--role', 'worker']);
      cli(['stop']);
      await upstream.close();
    }
  });

  it('provider-task doctor with a live worker gateway: the settings point at its loopback port, the child gets its client token, and no key is written', async () => {
    const dir = join(tmp.dir, 'doctor-live');
    const { env, profile } = loadWith(dir, { worker: { baseUrl: WORKER_URL } });
    const key = readFileSync(join(dir, 'fake.key'), 'utf8').trim();
    mkdirSync(join(dir, 'home'), { recursive: true });
    mkdirSync(join(tmp.dir, 'doctor-live-bin'), { recursive: true });
    const claude = tokenClaude(join(tmp.dir, 'doctor-live-bin'));
    const stub = stubProxyProcess(join(tmp.dir, 'stub-doctor-live'));
    try {
      const workerDir = state.proxyDir(profile, env, 'worker');
      writeState(workerDir, { pid: stub.pid, port: 41036 });
      writeFileSync(join(workerDir, 'client-token'), 'wtok-doctor-0123\n');
      spawnSync(process.execPath, [TASK, 'doctor'], { encoding: 'utf8', env: { ...env, OMC_PROVIDER_CLAUDE_BIN: claude }, timeout: 120000 });
      const argv = JSON.parse(readFileSync(join(dir, 'home', 'fake.argv'), 'utf8'));
      const settingsText = readFileSync(argv[argv.indexOf('--settings') + 1], 'utf8');
      const settings = JSON.parse(settingsText);
      expect(settings.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:41036');
      expect(settings.env.OMC_ALLOW_LOOPBACK_PROXY_PORT, 'the loopback port is allowed by the guard').toBe('41036');
      expect(settingsText, 'the provider key is not written to the settings').not.toContain(key);
      expect(readFileSync(join(dir, 'home', 'fake.token'), 'utf8'), 'the child gets the gateway client token, not the key').toBe('wtok-doctor-0123');
    } finally {
      await stub.stop();
    }
  });

  it('provider-task doctor writes the worker settings with worker.baseUrl (the endpoint the workers use), not profile.baseUrl', () => {
    const dir = join(tmp.dir, 'doctor');
    const { env } = loadWith(dir, { worker: { baseUrl: WORKER_URL } });
    mkdirSync(join(dir, 'home'), { recursive: true });
    mkdirSync(join(tmp.dir, 'doctor-bin'), { recursive: true });
    const claude = fakeClaude(join(tmp.dir, 'doctor-bin'));
    spawnSync(process.execPath, [TASK, 'doctor'], { encoding: 'utf8', env: { ...env, OMC_PROVIDER_CLAUDE_BIN: claude }, timeout: 120000 });
    const argv = JSON.parse(readFileSync(join(dir, 'home', 'fake.argv'), 'utf8'));
    const settingsFile = argv[argv.indexOf('--settings') + 1];
    expect(JSON.parse(readFileSync(settingsFile, 'utf8')).env.ANTHROPIC_BASE_URL).toBe(WORKER_URL);
  });
});
