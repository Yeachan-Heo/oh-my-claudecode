/* global URL */
// Egress proxy for protected secrets (OMC_ENABLE_TOOLS=secrets). `omc secret proxy -- <command>` starts it on 127.0.0.1 for the
// lifetime of one command and gives the command the variables NAME=__omc_secret_NAME__ and the proxy settings (HTTP(S)_PROXY with the
// run's own credential, which the proxy requires: 407 without it) and CA settings. The proxy
// ends TLS with a leaf certificate from a local CA (openssl, ~/.omc/secrets/ca), replaces the placeholder with the real value in
// headers and body only for a host in that secret's allowedHosts (any port of it), over https or plain http to a loopback host,
// and answers 403 for a placeholder sent anywhere else. The value never reaches the command's process. Each refusal, error and
// substitution is one row in egress.jsonl: names, hosts and decisions, never a value.

import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream';
import { TLSSocket } from 'node:tls';
import { SecretError, loadEntries, secretsDir, withLock } from './secret-store.mjs';

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const SYSTEM_BUNDLES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/cert.pem',
  '/usr/local/etc/openssl/cert.pem',
  '/opt/homebrew/etc/openssl@3/cert.pem',
];
const AUTH_CHALLENGE = 'Basic realm="omc"';
const HOP_BY_HOP = ['connection', 'proxy-connection', 'keep-alive', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'transfer-encoding'];
const EC_KEY = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
// Variables that name a parent proxy. The egress proxy connects to the upstream itself, so a set one is a refusal.
const PARENT_PROXY_VARS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
// A host name as the proxy checks, certifies and connects it: lowercase, without the one dot a fully qualified name may end with.
const canonicalHost = (name) => name.toLowerCase().replace(/\.$/, '');
// The characters a certificate's DNS name may carry: letters, digits, `_`, `.` and `-`, up to 253. Anything else (a comma, a dollar
// sign, a space, a line break) would change the extension file that openssl reads, so such a name gets no certificate.
const LEAF_NAME = /^[a-z0-9_.-]{1,253}$/;
// The bundle a command gets is named by the SHA-256 of its text; a run records the bundle it uses in a reference file of its own.
const BUNDLE_FILE = /^bundle-[0-9a-f]{64}\.pem$/;
const RUN_REF = /^run-(\d+)-[0-9a-f]+\.ref$/;

function parentProxiesSet(env = process.env) {
  return PARENT_PROXY_VARS.filter((name) => env[name]?.trim());
}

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
  return { ca, key: join(ca, 'ca.key'), pem: join(ca, 'ca.pem') };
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
  const parents = parentProxiesSet();
  return {
    openssl: opensslVersion ?? 'missing: install openssl',
    caCertificate: existsSync(paths.pem) && existsSync(paths.key) ? paths.pem : 'missing: run omc secret proxy once to create it',
    systemBundle: bundle ?? 'missing: no system CA bundle found in the usual places',
    parentProxy: parents.length > 0
      ? `set: ${parents.join(', ')}: run Claude Code without these variables, or store the secret with --kind env`
      : 'none',
  };
}

// The CA key and certificate are made under private names and renamed into place, the key first. Callers hold the CA lock.
function createCa(paths) {
  const work = mkdtempSync(join(paths.ca, '.new-'));
  try {
    const key = join(work, 'ca.key');
    const pem = join(work, 'ca.pem');
    runOpenssl(['req', '-x509', ...EC_KEY, '-keyout', key, '-out', pem, '-days', '3650',
      '-subj', '/CN=OMC secret egress CA', '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
    chmodSync(key, 0o600);
    renameSync(key, paths.key);
    renameSync(pem, paths.pem);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Makes the local CA (once) and the bundle the command gets: the system roots, the local CA and the NODE_EXTRA_CA_CERTS roots. The CA key is
 * mode 0600. The bundle is named by the SHA-256 of its text, so a run with other roots writes another file and never changes the file of a
 * running command. The run's reference file names its bundle until close(); the sweep here removes the bundles no live run names. Work is
 * under the CA lock, so two proxies that start together on a first use share one CA. Throws a SecretError that names the missing tool when
 * openssl or the system bundle is absent.
 */
export function ensureCa(dir = secretsDir()) {
  const paths = caPaths(dir);
  mkdirSync(paths.ca, { recursive: true, mode: 0o700 });
  return withLock(join(paths.ca, 'ca.lock'), () => {
    if (!existsSync(paths.pem) || !existsSync(paths.key)) createCa(paths);
    const roots = systemBundle();
    if (!roots) throw new SecretError('no system CA bundle found: protected secrets need one (omc secret proxy doctor)');
    const extra = extraCaOf();
    const text = `${pemEnd(readFileSync(roots, 'utf8'))}${pemEnd(readFileSync(paths.pem, 'utf8'))}${extra}`;
    const bundle = join(paths.ca, `bundle-${createHash('sha256').update(text).digest('hex')}.pem`);
    const tmp = `${bundle}.${process.pid}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, bundle);
    const ref = join(paths.ca, `run-${process.pid}-${randomBytes(8).toString('hex')}.ref`);
    writeFileSync(ref, `${basename(bundle)}\n`, { mode: 0o600 });
    pruneBundles(paths.ca);
    return { ...paths, bundle, system: roots, extra, ref };
  });
}

// Whether a process runs. EPERM means it runs as another user, which still counts.
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

// Removes the bundles that no live run names, the reference files of runs whose process is gone, and the temporary files of writes
// that died. The legacy bundle.pem of earlier versions is not named by any run and is left alone: a command of an earlier version may
// still read it. Callers hold the CA lock.
function pruneBundles(ca) {
  const names = readdirSync(ca);
  const inUse = new Set();
  for (const name of names) {
    const run = RUN_REF.exec(name);
    if (!run) continue;
    if (!processAlive(Number(run[1]))) {
      rmSync(join(ca, name), { force: true });
      continue;
    }
    try {
      inUse.add(readFileSync(join(ca, name), 'utf8').trim());
    } catch {
      // The run closed after the listing: its bundle is no longer needed.
    }
  }
  for (const name of names) {
    if ((BUNDLE_FILE.test(name) && !inUse.has(name)) || name.endsWith('.tmp')) rmSync(join(ca, name), { force: true });
  }
}

// A leaf certificate for one host, signed by the local CA. Made with openssl in a private temporary directory.
function makeLeaf(paths, host) {
  const work = mkdtempSync(join(tmpdir(), 'omc-leaf-'));
  try {
    const key = join(work, 'leaf.key');
    const csr = join(work, 'leaf.csr');
    const crt = join(work, 'leaf.crt');
    const ext = join(work, 'leaf.ext');
    // The name goes in subjectAltName, as an address for an IP literal. The common name is fixed: openssl refuses one over 64
    // characters, which a long host name can be. The name is checked first, because it goes into the extension file.
    const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    if (!isIP(bare) && !LEAF_NAME.test(bare)) throw new SecretError(`invalid host name for a certificate: ${bare}`);
    const san = isIP(bare) ? `IP:${bare}` : `DNS:${bare}`;
    writeFileSync(ext, `subjectAltName=${san}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
    runOpenssl(['req', ...EC_KEY, '-keyout', key, '-out', csr, '-subj', '/CN=OMC secret egress leaf']);
    const serial = `0x${Buffer.from(String(Date.now()) + host).toString('hex').slice(0, 30)}`;
    runOpenssl(['x509', '-req', '-in', csr, '-CA', paths.pem, '-CAkey', paths.key, '-set_serial', serial,
      '-days', '2', '-extfile', ext, '-out', crt]);
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(crt, 'utf8') };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const isHopByHop = (name) => HOP_BY_HOP.includes(name);

// The host and port of a CONNECT line (`host:port`); the port defaults to 443.
function connectTargetOf(authority) {
  const index = authority.lastIndexOf(':');
  if (index === -1) return { host: canonicalHost(authority), port: 443 };
  return { host: canonicalHost(authority.slice(0, index)), port: Number(authority.slice(index + 1)) || 443 };
}

// A header value that Node would refuse, or that a header cannot carry: a line break or a character above U+00FF.
const badHeaderValue = (value) => /[\r\n]|[^\u0000-\u00ff]/.test(String(value));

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

// A PEM text ended by a line break: a file without one would run its last certificate into the next text joined after it.
const pemEnd = (text) => (text.endsWith('\n') ? text : `${text}\n`);

// The roots that NODE_EXTRA_CA_CERTS names, as PEM text ('' when unset). Passing `ca` to an upstream turns off Node's own roots and
// that variable, so the roots are read here. An unreadable file is reported and skipped.
function extraCaOf() {
  const extra = process.env.NODE_EXTRA_CA_CERTS;
  if (!extra) return '';
  try {
    return pemEnd(readFileSync(extra, 'utf8'));
  } catch (error) {
    process.stderr.write(`omc secret: cannot read NODE_EXTRA_CA_CERTS (${extra}): ${error?.code ?? 'error'}; the command trusts the system bundle and the local CA, the upstreams the system bundle only\n`);
    return '';
  }
}

/**
 * Starts the egress proxy for the named protected secrets. Returns { port, env, close }: `env` is what the command runs with.
 * Tests pass `resolve` (host and port -> where the upstream really is) and `upstreamCa` (the CA that signs the upstream of a
 * test server); the command line passes neither, and the upstream is the host and port the command named.
 */
export async function startEgressProxy({ dir = secretsDir(), names, resolve = (host, port) => ({ host, port }), upstreamCa } = {}) {
  // The upstream is reached directly: a parent proxy from the environment would be bypassed or would fail the request. Refuse.
  const parents = parentProxiesSet();
  if (parents.length > 0) {
    throw new SecretError(`${parents.join(', ')} is set: the egress proxy connects to the upstream itself and cannot pass through a parent proxy. Run Claude Code without these variables, or store the secret with --kind env`);
  }
  const selected = new Map();
  const entries = new Map(loadEntries(dir).map((entry) => [entry.name, entry]));
  for (const name of names) {
    const entry = entries.get(name);
    if (!entry) throw new SecretError(`no secret named ${name}`);
    if (entry.kind !== 'protected') throw new SecretError(`${name} is not a protected secret`);
    selected.set(name, entry);
  }
  const paths = ensureCa(dir);
  // A test passes the CA of its server; otherwise the upstream is verified against the system bundle and the NODE_EXTRA_CA_CERTS roots.
  const upstreamTrust = upstreamCa ?? `${pemEnd(readFileSync(paths.system, 'utf8'))}${paths.extra}`;
  // One credential per run, carried in HTTP(S)_PROXY: another local process that reaches the port cannot use the secrets.
  const token = randomBytes(24).toString('hex');
  const expectedAuth = `Basic ${Buffer.from(`omc:${token}`).toString('base64')}`;
  const leaves = new Map();
  const leafFor = (host) => {
    if (!leaves.has(host)) leaves.set(host, makeLeaf(paths, host));
    return leaves.get(host);
  };
  // The log is best effort: a full disk must not stop the command, and the signal goes to the terminal instead.
  const logRow = (row) => {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      appendFileSync(join(dir, 'egress.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`, { mode: 0o600 });
    } catch (error) {
      process.stderr.write(`omc secret: cannot write egress.jsonl (${error?.code ?? 'error'})\n`);
    }
  };

  // Substitutes the placeholders of the selected names. A name whose placeholder is in the request for a host outside its
  // allowedHosts, or over plain http to a host that is not loopback, refuses the whole request.
  const substitute = (host, scheme, headers, body) => {
    const used = [];
    let nextBody = body;
    const headerEntries = Object.entries(headers);
    for (const [name, entry] of selected) {
      const marker = placeholderOf(name);
      const inHeaders = headerEntries.some(([, value]) => String(value).includes(marker));
      if (!inHeaders && nextBody.indexOf(Buffer.from(marker)) === -1) continue;
      if (!entry.allowedHosts.includes(host)) return { name, deny: `${name} may not be sent to ${host}` };
      if (scheme === 'http' && !LOOPBACK_HOSTS.has(host)) return { name, deny: `${name} may not be sent over plain http to ${host}: use https` };
      used.push(name);
    }
    for (const name of used) {
      const marker = placeholderOf(name);
      const value = selected.get(name).value;
      // The current value of each header: a header with two placeholders gets both, one after the other.
      for (const key of Object.keys(headers)) {
        const current = String(headers[key]);
        if (current.includes(marker)) headers[key] = current.split(marker).join(value);
      }
      nextBody = replaceBytes(nextBody, marker, value);
    }
    return { used, body: nextBody };
  };

  const answer = (res, status, text) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    res.writeHead(status, { 'content-type': 'text/plain' });
    res.end(text);
  };

  const answerUnauthorized = (res) => {
    res.writeHead(407, { 'content-type': 'text/plain', 'proxy-authenticate': AUTH_CHALLENGE });
    res.end('omc secret: the proxy needs its credential: the command gets it from HTTP_PROXY and HTTPS_PROXY\n');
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
      try {
        if (tooLarge) {
          answer(res, 413, 'omc secret: the request body is larger than 16 MiB\n');
          return;
        }
        const headers = {};
        for (const [key, value] of Object.entries(req.headers)) {
          if (!isHopByHop(key)) headers[key] = value;
        }
        const body = Buffer.concat(chunks);
        const verdict = substitute(host, scheme, headers, body);
        if (verdict.deny) {
          logRow({ host, secret: verdict.name, decision: 'deny', status: 403 });
          answer(res, 403, `omc secret: ${verdict.deny}\n`);
          return;
        }
        if (verdict.used.length > 0 && Object.values(headers).some(badHeaderValue)) {
          logRow({ host, secrets: verdict.used, decision: 'error', status: 502 });
          answer(res, 502, 'omc secret: the secret cannot be sent in a header: its value has a line break or a character outside Latin-1\n');
          return;
        }
        if (verdict.used.length > 0) logRow({ host, secrets: verdict.used, decision: 'allow' });
        const target = resolve(host, port);
        const defaultPort = scheme === 'https' ? 443 : 80;
        const options = {
          host: target.host,
          port: target.port,
          method: req.method,
          path,
          headers: { ...headers, host: port === defaultPort ? host : `${host}:${port}`, 'content-length': String(verdict.body.length) },
        };
        const onResponse = (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          // A cut upstream ends the response to the client too: a plain pipe would leave the client waiting for the rest.
          pipeline(up, res, () => {});
        };
        const upstream = scheme === 'https'
          ? httpsRequest({ ...options, servername: host, ca: upstreamTrust }, onResponse)
          : httpRequest(options, onResponse);
        upstream.on('error', () => answer(res, 502, 'omc secret: the upstream did not answer\n'));
        upstream.end(verdict.body);
      } catch {
        logRow({ host, decision: 'error', status: 502 });
        answer(res, 502, 'omc secret: the request could not be sent\n');
      }
    });
  };

  // One HTTP handler serves both the decrypted CONNECT tunnels (the socket carries the host and port) and the plain
  // absolute-URI requests.
  const handler = (req, res) => {
    const tunnelHost = req.socket.omcHost;
    if (tunnelHost) {
      forward(req, res, { scheme: 'https', host: tunnelHost, port: req.socket.omcPort, path: req.url });
      return;
    }
    if (req.headers['proxy-authorization'] !== expectedAuth) {
      logRow({ decision: 'deny', status: 407 });
      answerUnauthorized(res);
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
    // An absolute https URL goes over TLS, verified as a CONNECT tunnel is; an http URL goes out as http; any other scheme is refused.
    const scheme = url.protocol === 'https:' ? 'https' : url.protocol === 'http:' ? 'http' : null;
    if (!scheme) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('omc secret: send the absolute http or https URL of the request\n');
      return;
    }
    forward(req, res, { scheme, host: canonicalHost(url.hostname), port: Number(url.port) || (scheme === 'https' ? 443 : 80), path: `${url.pathname}${url.search}` });
  };

  const tunnels = createHttpServer(handler);
  const proxy = createHttpServer(handler);
  proxy.on('connect', (req, client, head) => {
    client.on('error', () => {});
    if (req.headers['proxy-authorization'] !== expectedAuth) {
      logRow({ decision: 'deny', status: 407 });
      client.end(`HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: ${AUTH_CHALLENGE}\r\n\r\n`);
      return;
    }
    const { host: name, port } = connectTargetOf(req.url);
    let leaf;
    try {
      leaf = leafFor(name);
    } catch (error) {
      logRow({ host: name, decision: 'error', status: 502 });
      process.stderr.write(`omc secret: no certificate for ${name}: ${error instanceof Error ? error.message : String(error)}\n`);
      client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      return;
    }
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length > 0) client.unshift(head);
    const secure = new TLSSocket(client, { isServer: true, key: leaf.key, cert: leaf.cert });
    secure.omcHost = name;
    secure.omcPort = port;
    secure.on('error', () => {});
    tunnels.emit('connection', secure);
  });

  await new Promise((resolveListen) => proxy.listen(0, '127.0.0.1', resolveListen));
  const { port } = proxy.address();
  const proxyUrl = `http://omc:${token}@127.0.0.1:${port}`;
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
    NODE_EXTRA_CA_CERTS: bundle,
    GIT_SSL_CAINFO: bundle,
  };
  for (const name of selected.keys()) env[name] = placeholderOf(name);
  return {
    port,
    env,
    close: () => new Promise((resolveClose) => {
      rmSync(paths.ref, { force: true });
      tunnels.close();
      proxy.close(() => resolveClose());
      proxy.closeAllConnections?.();
    }),
  };
}
