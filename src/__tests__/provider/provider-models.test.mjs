/* global process, URL */
// Model discovery (provider-models.cjs): `discover` lists the model ids a profile's base URL serves, `detect` finds local engines
// on their default addresses. The provider is a fake OpenAI-compatible server on 127.0.0.1; nothing leaves the machine.
import { describe, expect, it, beforeAll, afterAll, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, fakeProvider, writeProfile, PLACEHOLDER_KEY } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const SCRIPT = fileURLToPath(new URL('../../../scripts/provider/provider-models.cjs', import.meta.url));

const LIST = (ids) => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: ids.map((id) => ({ id })) }) });

// Async run of the command: the fake server lives in this process, so a blocking spawn would starve it.
function run(args, env) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => done({ code, out, err }));
  });
}

// A loopback port with nothing listening on it.
function closedPort() {
  return new Promise((done) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

describe.skipIf(process.platform === 'win32')('provider models: discover and detect', () => {
  let tmp;
  const servers = [];
  beforeAll(() => {
    tmp = makeTmp('provider-models-');
  });
  afterEach(async () => {
    while (servers.length) await servers.pop().close();
  });
  afterAll(() => {
    tmp.cleanup();
  });

  async function serve(scenario) {
    const fake = await fakeProvider(scenario);
    servers.push(fake);
    return fake;
  }

  it('discover prints the model ids of the profile base URL and sends the key', async () => {
    const fake = await serve([LIST(['m1', 'm2'])]);
    const { env } = writeProfile(join(tmp.dir, 'keyed'), { baseUrl: `${fake.url}/v1` });
    const result = await run(['discover', '--profile', 'acme'], env);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toBe('m1\nm2\n');
    expect(fake.requests[0].url).toBe('/v1/models');
    expect(fake.requests[0].headers.authorization).toBe(`Bearer ${PLACEHOLDER_KEY}`);
  });

  it('discover --json prints the ids as a JSON array; a keyless profile (apiKey none) sends no credential', async () => {
    const fake = await serve([LIST(['m1', 'm2'])]);
    const { env } = writeProfile(join(tmp.dir, 'keyless'), { baseUrl: `${fake.url}/v1`, apiKey: { none: true } });
    const result = await run(['discover', '--profile', 'acme', '--json'], env);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toEqual(['m1', 'm2']);
    expect(fake.requests[0].headers.authorization).toBeUndefined();
  });

  it('discover with no answer exits 1 and names the address without the key', async () => {
    const port = await closedPort();
    const { env } = writeProfile(join(tmp.dir, 'down'), { baseUrl: `http://127.0.0.1:${port}/v1` });
    const result = await run(['discover', '--profile', 'acme'], env);
    expect(result.code).toBe(1);
    expect(result.out).toBe('');
    expect(result.err).toContain('cannot reach');
    expect(result.err).not.toContain(PLACEHOLDER_KEY);
  });

  it('discover with a bad profile exits 2; an unknown argument exits 2', async () => {
    const { env } = writeProfile(join(tmp.dir, 'bad'));
    expect((await run(['discover', '--profile', 'nobody'], env)).code).toBe(2);
    expect((await run(['discover', '--profile', 'acme', '--surprise'], env)).code).toBe(2);
  });

  it('detect finds an engine on the injected port and leaves out a port with nothing listening', async () => {
    const fake = await serve([LIST(['m1', 'm2'])]);
    const port = await closedPort();
    const { detect, defaultEngines } = require('../../../scripts/provider/provider-models.cjs');
    const found = await detect([
      { engine: 'fake', host: '127.0.0.1', port: fake.port },
      { engine: 'closed', host: '127.0.0.1', port },
    ]);
    expect(found).toEqual([{ engine: 'fake', baseUrl: `http://127.0.0.1:${fake.port}/v1`, models: ['m1', 'm2'] }]);
    expect(fake.requests[0].url).toBe('/v1/models');
    expect(defaultEngines({}).map((e) => e.port)).toEqual([11434, 8080, 9931, 1234]);
    expect(defaultEngines({ OLLAMA_HOST: '0.0.0.0:12000' })[0]).toEqual({ engine: 'ollama', host: '127.0.0.1', port: 12000 });
  });

  it('detect honours a scheme in OLLAMA_HOST: the host, port and scheme named there are probed, not the word http', async () => {
    const fake = await serve([LIST(['m1'])]);
    const { detect, defaultEngines } = require('../../../scripts/provider/provider-models.cjs');
    const first = (host) => defaultEngines({ OLLAMA_HOST: host })[0];
    expect(first('http://127.0.0.1:11434')).toEqual({ engine: 'ollama', host: '127.0.0.1', port: 11434 });
    expect(first('http://192.168.1.10:9999')).toEqual({ engine: 'ollama', host: '192.168.1.10', port: 9999 });
    expect(first('https://10.1.2.3:11434')).toEqual({ engine: 'ollama', host: '10.1.2.3', port: 11434, scheme: 'https' });
    expect(first('https://10.1.2.3')).toEqual({ engine: 'ollama', host: '10.1.2.3', port: 443, scheme: 'https' });
    expect(first('http://10.1.2.3')).toEqual({ engine: 'ollama', host: '10.1.2.3', port: 80 });
    expect(first('tcp://10.0.0.5')).toEqual({ engine: 'ollama', host: '10.0.0.5', port: 11434 });
    // An https entry is probed over https: the plain-http fake neither answers nor records a request.
    expect(await detect([{ engine: 'ollama', host: '127.0.0.1', port: fake.port, scheme: 'https' }])).toEqual([]);
    expect(fake.requests).toHaveLength(0);
    const found = await detect([first(`http://127.0.0.1:${fake.port}`)]);
    expect(found).toEqual([{ engine: 'ollama', baseUrl: `http://127.0.0.1:${fake.port}/v1`, models: ['m1'] }]);
  });
});
