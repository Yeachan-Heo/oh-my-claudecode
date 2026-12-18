import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { artifactTools } from '../artifact-tools.js';
import type { ArtifactProviders } from '../artifact/core.js';
import { cloudflareProvider } from '../artifact/cloudflare.js';
import type { OptInEnv } from '../opt-in-tools.js';

interface Seen {
  method: string;
  path: string;
  body: string;
}

const ACCOUNT = '/client/v4/accounts/acct';

let root: string;
let server: Server;
let base: string;
let seen: Seen[];
/** Hashes the fake holds: uploaded once, never requested again. */
let stored: Set<string>;
let denyScripts: boolean;

const send = (
  res: { writeHead: (status: number, headers: Record<string, string>) => void; end: (body: string) => void },
  status: number,
  json: unknown,
) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(json));
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'artifact-cf-'));
  seen = [];
  stored = new Set();
  denyScripts = false;
  // A fake of the Workers API: the subdomain, the assets session and upload, the script upload and delete.
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0] ?? '';
      const method = req.method ?? '';
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method, path, body });
      if (method === 'GET' && path === `${ACCOUNT}/workers/subdomain`) return send(res, 200, { success: true, result: { subdomain: 'acme' } });
      if (method === 'POST' && path === `${ACCOUNT}/workers/scripts/omc-demo/assets-upload-session`) {
        const manifest = (JSON.parse(body) as { manifest: Record<string, { hash: string }> }).manifest;
        const missing = Object.values(manifest)
          .map((item) => item.hash)
          .filter((hash) => !stored.has(hash));
        return send(res, 200, { success: true, result: { jwt: 'session-jwt', buckets: missing.length > 0 ? [missing] : [] } });
      }
      if (method === 'POST' && path === `${ACCOUNT}/workers/assets/upload`) {
        for (const match of body.matchAll(/filename="([0-9a-f]{32})"/g)) stored.add(match[1] ?? '');
        return send(res, 200, { success: true, result: { jwt: 'completion-jwt' } });
      }
      if (method === 'PUT' && path === `${ACCOUNT}/workers/scripts/omc-demo`) {
        if (denyScripts) {
          return send(res, 403, { success: false, errors: [{ code: 10000, message: 'token lacks Workers Scripts edit' }] });
        }
        return send(res, 200, { success: true, result: {} });
      }
      if (method === 'POST' && path === `${ACCOUNT}/workers/scripts/omc-demo/subdomain`) return send(res, 200, { success: true, result: {} });
      if (method === 'DELETE' && path === `${ACCOUNT}/workers/scripts/omc-demo`) return send(res, 200, { success: true, result: {} });
      return send(res, 404, { success: false, errors: [{ code: 10007, message: 'not found' }] });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the fake Cloudflare has no port');
  base = `http://127.0.0.1:${address.port}/client/v4`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

function cfEnv(extra: OptInEnv = {}): OptInEnv {
  return { CLOUDFLARE_ACCOUNT_ID: 'acct', CLOUDFLARE_API_TOKEN: 'cf-token-test', OMC_ARTIFACT_CF_API: base, ...extra };
}

function writeFiles(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [path, content] of Object.entries(files)) writeFileSync(join(dir, path), content);
}

async function run(env: OptInEnv, name: string, args: Record<string, unknown>) {
  const provider = cloudflareProvider(env);
  const providers: ArtifactProviders = provider === undefined ? {} : { cloudflare: provider };
  const tool = artifactTools({ root, providers }).find((item) => item.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const result = await tool.handler(args);
  return { text: result.content[0]?.text ?? '', isError: result.isError === true };
}

const publish = (env: OptInEnv) => run(env, 'artifact_publish', { dir: 'site', provider: 'cloudflare', id: 'demo', confirm_public: true });

const uploads = () => seen.filter((request) => request.path === `${ACCOUNT}/workers/assets/upload`);

describe('Cloudflare provider: static publish', () => {
  it('uploads the assets, deploys the Worker and returns its workers.dev URL', async () => {
    writeFiles(join(root, 'site'), { 'index.html': '<h1>hi</h1>', 'a.css': 'p{}' });
    const result = await publish(cfEnv());
    expect(result.isError).toBe(false);
    expect(result.text).toContain('https://omc-demo.acme.workers.dev/');
    expect(uploads()).toHaveLength(1);
    const script = seen.find((request) => request.method === 'PUT' && request.path === `${ACCOUNT}/workers/scripts/omc-demo`);
    expect(script?.body).toContain('"type":"assets"');
    expect(script?.body).toContain('"jwt":"completion-jwt"');
  });

  it('does not send a file that the session already holds', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok', 'a.css': 'p{}' });
    await publish(cfEnv());
    seen = [];
    const again = await publish(cfEnv());
    expect(again.isError).toBe(false);
    expect(uploads()).toHaveLength(0);
  });

  it('sends only the file that changed', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok', 'a.css': 'p{}' });
    await publish(cfEnv());
    seen = [];
    writeFiles(join(root, 'site'), { 'a.css': 'p{color:red}' });
    const again = await publish(cfEnv());
    expect(again.isError).toBe(false);
    expect(uploads()).toHaveLength(1);
    expect(uploads()[0]?.body.match(/filename="[0-9a-f]{32}"/g)).toHaveLength(1);
  });

  it('enables the subdomain once, on the first publish', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    await publish(cfEnv());
    seen = [];
    await publish(cfEnv());
    expect(seen.some((request) => request.path.endsWith('/subdomain'))).toBe(false);
  });

  it('gives the URL of a file that is not index.html', async () => {
    writeFiles(join(root, 'site'), { 'about.html': 'about' });
    const result = await publish(cfEnv());
    expect(result.text).toContain('https://omc-demo.acme.workers.dev/about.html');
  });

  it('refuses the publish and names the reason when Cloudflare denies the script, without the token', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    denyScripts = true;
    const result = await publish(cfEnv());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('token lacks Workers Scripts edit');
    expect(result.text).not.toContain('cf-token-test');
  });
});

describe('Cloudflare provider: delete and configuration', () => {
  it('deletes the Worker and the receipt', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    await publish(cfEnv());
    seen = [];
    const deleted = await run(cfEnv(), 'artifact_delete', { id: 'demo' });
    expect(deleted.isError).toBe(false);
    expect(seen.map((request) => `${request.method} ${request.path}`)).toEqual([
      `DELETE ${ACCOUNT}/workers/scripts/omc-demo`,
    ]);
    expect(existsSync(join(root, '.omc', 'artifacts', 'demo.json'))).toBe(false);
    expect(readFileSync(join(root, 'site', 'index.html'), 'utf8')).toBe('ok');
  });

  it('is not registered without an account ID or a token', () => {
    expect(cloudflareProvider({ CLOUDFLARE_ACCOUNT_ID: 'acct' })).toBeUndefined();
    expect(cloudflareProvider({ CLOUDFLARE_API_TOKEN: 'cf-token-test' })).toBeUndefined();
  });
});
