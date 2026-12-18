/* global URL */
// Egress proxy for protected secrets (OMC_ENABLE_TOOLS=secrets). `omc secret proxy -- <command>` starts it on 127.0.0.1 for the
// lifetime of one command and gives the command the variables NAME=__omc_secret_NAME__ and the proxy and CA settings. The proxy
// ends TLS with a leaf certificate from a local CA (openssl, ~/.omc/secrets/ca), replaces the placeholder with the real value in
// headers and body only for a host in that secret's allowedHosts, and answers 403 for any other host. The value never reaches the
// command's process. Each refusal and each substitution is one row in egress.jsonl: names, hosts and decisions, never a value.

import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket } from 'node:tls';
import { SecretError, loadEntries, secretsDir } from './secret-store.mjs';

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const SYSTEM_BUNDLES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/cert.pem',
  '/usr/local/etc/openssl/cert.pem',
  '/opt/homebrew/etc/openssl@3/cert.pem',
];
const HOP_BY_HOP = ['connection', 'proxy-connection', 'keep-alive', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'transfer-encoding'];
const EC_KEY = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];

/** The placeholder a command sees in place of the value of NAME. */
export function placeholderOf(name) {
  return `__omc_secret_${name}__`;
}

/** Where the local CA lives. */
export function caDirOf(dir = secretsDir()) {
  return join(dir, 'ca');
}

function caPaths(dir) {
  const ca = caDirOf(dir);
  return { ca, key: join(ca, 'ca.key'), pem: join(ca, 'ca.pem'), bundle: join(ca, 'bundle.pem') };
}

function systemBundle() {
  return SYSTEM_BUNDLES.find((file) => existsSync(file)) ?? null;
}

function runOpenssl(args) {
  try {
    return execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  } catch (error) {
    if (error?.code === 'ENOENT') throw new SecretError('openssl is needed for protected secrets: install it, then run omc secret proxy doctor');
    throw new SecretError(`openssl failed: ${String(error?.stderr ?? error?.message ?? error).split('\n')[0]}`);
  }
}

/** Diagnostics for `omc secret proxy doctor`: openssl, the CA and the system bundle, with what is missing. */
export function diagnoseProxy(dir = secretsDir()) {
  const paths = caPaths(dir);
  let opensslVersion = null;
  try {
    opensslVersion = execFileSync('openssl', ['version'], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).trim();
  } catch {
    opensslVersion = null;
  }
  const bundle = systemBundle();
  return {
    openssl: opensslVersion ?? 'missing: install openssl',
    caCertificate: existsSync(paths.pem) && existsSync(paths.key) ? paths.pem : 'missing: run omc secret proxy once to create it',
    systemBundle: bundle ?? 'missing: no system CA bundle found in the usual places',
  };
}

/**
 * Makes the local CA (once) and the bundle that adds it to the system roots. The CA key is mode 0600. Throws a SecretError
 * that names the missing tool when openssl or the system bundle is absent.
 */
export function ensureCa(dir = secretsDir()) {
  const paths = caPaths(dir);
  mkdirSync(paths.ca, { recursive: true, mode: 0o700 });
  if (!existsSync(paths.pem) || !existsSync(paths.key)) {
    runOpenssl(['req', '-x509', ...EC_KEY, '-keyout', paths.key, '-out', paths.pem, '-days', '3650',
      '-subj', '/CN=OMC secret egress CA', '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
    chmodSync(paths.key, 0o600);
  }
  const roots = systemBundle();
  if (!roots) throw new SecretError('no system CA bundle found: protected secrets need one (omc secret proxy doctor)');
  writeFileSync(paths.bundle, `${readFileSync(roots, 'utf8')}\n${readFileSync(paths.pem, 'utf8')}`, { mode: 0o600 });
  return paths;
}

// A leaf certificate for one host, signed by the local CA. Made with openssl in a private temporary directory.
function makeLeaf(paths, host) {
  const work = mkdtempSync(join(tmpdir(), 'omc-leaf-'));
  try {
    const key = join(work, 'leaf.key');
    const csr = join(work, 'leaf.csr');
    const crt = join(work, 'leaf.crt');
    const ext = join(work, 'leaf.ext');
    writeFileSync(ext, `subjectAltName=DNS:${host}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
    runOpenssl(['req', ...EC_KEY, '-keyout', key, '-out', csr, '-subj', `/CN=${host}`]);
    const serial = `0x${Buffer.from(String(Date.now()) + host).toString('hex').slice(0, 30)}`;
    runOpenssl(['x509', '-req', '-in', csr, '-CA', paths.pem, '-CAkey', paths.key, '-set_serial', serial,
      '-days', '2', '-extfile', ext, '-out', crt]);
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(crt, 'utf8') };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const isHopByHop = (name) => HOP_BY_HOP.includes(name);

function replaceBytes(buffer, from, to) {
  const needle = Buffer.from(from);
  const replacement = Buffer.from(to);
  let index = buffer.indexOf(needle);
  if (index === -1) return buffer;
  const parts = [];
  let start = 0;
  while (index !== -1) {
    parts.push(buffer.subarray(start, index), replacement);
    start = index + needle.length;
    index = buffer.indexOf(needle, start);
  }
  parts.push(buffer.subarray(start));
  return Buffer.concat(parts);
}

/**
 * Starts the egress proxy for the named protected secrets. Returns { port, env, close, rows }: `env` is what the command runs
 * with. Tests pass `resolve` (host name -> { host, port }, where the upstream really is) and `upstreamCa` (the CA that signs
 * the upstream of a test server); the command line passes neither.
 */
export async function startEgressProxy({ dir = secretsDir(), names, resolve = {}, upstreamCa } = {}) {
  const selected = new Map();
  const entries = new Map(loadEntries(dir).map((entry) => [entry.name, entry]));
  for (const name of names) {
    const entry = entries.get(name);
    if (!entry) throw new SecretError(`no secret named ${name}`);
    if (entry.kind !== 'protected') throw new SecretError(`${name} is not a protected secret`);
    selected.set(name, entry);
  }
  const paths = ensureCa(dir);
  const leaves = new Map();
  const leafFor = (host) => {
    if (!leaves.has(host)) leaves.set(host, makeLeaf(paths, host));
    return leaves.get(host);
  };
  const logRow = (row) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, 'egress.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`, { mode: 0o600 });
  };

  // Substitutes the placeholders of the selected names. A name whose placeholder is in the request for a host outside its
  // allowedHosts refuses the whole request.
  const substitute = (host, headers, body) => {
    const used = [];
    let nextBody = body;
    const headerEntries = Object.entries(headers);
    for (const [name, entry] of selected) {
      const marker = placeholderOf(name);
      const inHeaders = headerEntries.some(([, value]) => String(value).includes(marker));
      if (!inHeaders && nextBody.indexOf(Buffer.from(marker)) === -1) continue;
      if (!entry.allowedHosts.includes(host)) return { deny: name };
      used.push(name);
    }
    for (const name of used) {
      const marker = placeholderOf(name);
      const value = selected.get(name).value;
      for (const [key, raw] of headerEntries) {
        if (String(raw).includes(marker)) headers[key] = String(raw).split(marker).join(value);
      }
      nextBody = replaceBytes(nextBody, marker, value);
    }
    return { used, body: nextBody };
  };

  const forward = (req, res, { scheme, host, port, path }) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) tooLarge = true;
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        res.writeHead(413, { 'content-type': 'text/plain' });
        res.end('omc secret: the request body is larger than 16 MiB\n');
        return;
      }
      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (!isHopByHop(key)) headers[key] = value;
      }
      const body = Buffer.concat(chunks);
      const verdict = substitute(host, headers, body);
      if (verdict.deny) {
        logRow({ host, secret: verdict.deny, decision: 'deny', status: 403 });
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end(`omc secret: ${verdict.deny} may not be sent to ${host}\n`);
        return;
      }
      if (verdict.used.length > 0) logRow({ host, secrets: verdict.used, decision: 'allow' });
      const target = resolve[host] ?? { host, port };
      const options = {
        host: target.host,
        port: target.port,
        method: req.method,
        path,
        headers: { ...headers, 'content-length': String(verdict.body.length) },
      };
      let upstream;
      if (scheme === 'https') {
        upstream = httpsRequest({ ...options, servername: host, ca: upstreamCa }, (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        });
      } else {
        upstream = httpRequest(options, (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        });
      }
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('omc secret: the upstream did not answer\n');
      });
      upstream.end(verdict.body);
    });
  };

  // One HTTP handler serves both the decrypted CONNECT tunnels (the socket carries the host) and the plain absolute-URI requests.
  const handler = (req, res) => {
    const tunnelHost = req.socket.omcHost;
    if (tunnelHost) {
      forward(req, res, { scheme: 'https', host: tunnelHost, port: 443, path: req.url });
      return;
    }
    let url;
    try {
      url = new URL(req.url);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('omc secret: send the absolute URL of the request\n');
      return;
    }
    forward(req, res, { scheme: 'http', host: url.hostname.toLowerCase(), port: Number(url.port) || 80, path: `${url.pathname}${url.search}` });
  };

  const tunnels = createHttpServer(handler);
  const proxy = createHttpServer(handler);
  proxy.on('connect', (req, client, head) => {
    client.on('error', () => {});
    const name = req.url.split(':')[0].toLowerCase();
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length > 0) client.unshift(head);
    const leaf = leafFor(name);
    const secure = new TLSSocket(client, { isServer: true, key: leaf.key, cert: leaf.cert });
    secure.omcHost = name;
    secure.on('error', () => {});
    tunnels.emit('connection', secure);
  });

  await new Promise((resolveListen) => proxy.listen(0, '127.0.0.1', resolveListen));
  const { port } = proxy.address();
  const proxyUrl = `http://127.0.0.1:${port}`;
  const bundle = paths.bundle;
  const env = {
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    http_proxy: proxyUrl,
    NO_PROXY: '',
    no_proxy: '',
    SSL_CERT_FILE: bundle,
    CURL_CA_BUNDLE: bundle,
    REQUESTS_CA_BUNDLE: bundle,
    NODE_EXTRA_CA_CERTS: paths.pem,
  };
  for (const name of selected.keys()) env[name] = placeholderOf(name);
  return {
    port,
    env,
    close: () => new Promise((resolveClose) => {
      tunnels.close();
      proxy.close(() => resolveClose());
      proxy.closeAllConnections?.();
    }),
  };
}
