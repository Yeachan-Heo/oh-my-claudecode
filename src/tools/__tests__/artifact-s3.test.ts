import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { artifactTools } from '../artifact-tools.js';
import type { ArtifactProviders, ArtifactReceipt } from '../artifact/core.js';
import { s3Provider } from '../artifact/s3.js';
import type { OptInEnv } from '../opt-in-tools.js';

interface Seen {
  method: string;
  path: string;
  authorization: string;
  contentType: string;
  bytes: number;
}

let root: string;
let server: Server;
let base: string;
let seen: Seen[];
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'artifact-s3-'));
  // Receipts resolve through the canonical state root; a non-git root falls back to home.
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  seen = [];
  // A fake S3: it records each request and answers 200, 204, or 403 for a key that contains "fail".
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = req.url ?? '';
      seen.push({
        method: req.method ?? '',
        path,
        authorization: String(req.headers.authorization ?? ''),
        contentType: String(req.headers['content-type'] ?? ''),
        bytes: Buffer.concat(chunks).length,
      });
      if (path.includes('fail')) {
        res.writeHead(403, { 'content-type': 'application/xml' });
        res.end('<Error><Code>AccessDenied</Code></Error>');
        return;
      }
      res.writeHead(req.method === 'DELETE' ? 204 : 200);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the fake S3 has no port');
  base = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  rmSync(root, { recursive: true, force: true });
});

function s3Env(extra: OptInEnv = {}): OptInEnv {
  return {
    OMC_ARTIFACT_S3_BUCKET: 'bucket',
    OMC_ARTIFACT_S3_PUBLIC_BASE_URL: 'https://cdn.test/base/',
    OMC_ARTIFACT_S3_ENDPOINT: base,
    OMC_ARTIFACT_S3_PREFIX: 'pages',
    AWS_ACCESS_KEY_ID: 'AKIDTEST',
    AWS_SECRET_ACCESS_KEY: 'secret-test',
    AWS_REGION: 'us-east-1',
    ...extra,
  };
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

async function run(env: OptInEnv, name: string, args: Record<string, unknown>) {
  const provider = s3Provider(env);
  const providers: ArtifactProviders = provider === undefined ? {} : { s3: provider };
  const tool = artifactTools({ root, providers }).find((item) => item.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const result = await tool.handler(args);
  return { text: result.content[0]?.text ?? '', isError: result.isError === true };
}

const publish = (env: OptInEnv, id = 'demo') =>
  run(env, 'artifact_publish', { dir: 'site', provider: 's3', id, confirm_public: true });

describe('S3 provider: publish', () => {
  it('writes each file with one signed PUT and returns the URL of index.html', async () => {
    writeFiles(join(root, 'site'), { 'index.html': '<h1>hi</h1>', 'a.css': 'p{}', 'b.js': 'x()' });
    const result = await publish(s3Env());
    expect(result.isError).toBe(false);
    const puts = seen.filter((request) => request.method === 'PUT');
    expect(puts.map((request) => request.path).sort()).toEqual([
      '/bucket/pages/demo/a.css',
      '/bucket/pages/demo/b.js',
      '/bucket/pages/demo/index.html',
    ]);
    expect(puts.every((request) => request.authorization.startsWith('AWS4-HMAC-SHA256 Credential=AKIDTEST/'))).toBe(true);
    expect(puts.every((request) => request.authorization.includes('/us-east-1/s3/aws4_request'))).toBe(true);
    expect(puts.find((request) => request.path.endsWith('index.html'))?.contentType).toBe('text/html; charset=utf-8');
    expect(result.text).toContain('https://cdn.test/base/pages/demo/index.html');
  });

  it('writes the receipt with the pinned target and the objects', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    await publish(s3Env());
    const receipt = JSON.parse(readFileSync(join(root, '.omc', 'artifacts', 'demo.json'), 'utf8')) as ArtifactReceipt;
    expect(receipt.target).toBe(`s3:${new URL(base).host}/bucket/pages`);
    expect(receipt.objects).toEqual(['index.html']);
    expect(receipt.url).toBe('https://cdn.test/base/pages/demo/index.html');
  });

  it('on update writes every file again and deletes the one the artifact no longer has', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok', 'a.css': 'p{}', 'b.js': 'x()' });
    await publish(s3Env());
    rmSync(join(root, 'site', 'b.js'));
    seen = [];
    const result = await publish(s3Env());
    expect(result.isError).toBe(false);
    expect(seen.filter((request) => request.method === 'PUT')).toHaveLength(2);
    expect(seen.filter((request) => request.method === 'DELETE').map((request) => request.path)).toEqual([
      '/bucket/pages/demo/b.js',
    ]);
  });

  it('refuses a bucket change before any request', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    await publish(s3Env());
    seen = [];
    const moved = await publish(s3Env({ OMC_ARTIFACT_S3_BUCKET: 'other' }));
    expect(moved.isError).toBe(true);
    expect(moved.text).toContain('pinned');
    expect(seen).toEqual([]);
  });

  it('refuses server code before any request', async () => {
    writeFiles(join(root, 'site'), {
      'index.html': 'ok',
      'artifact.json': JSON.stringify({ server: 'server.js' }),
      'server.js': 'export default {}',
    });
    const result = await publish(s3Env());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('cannot host server');
    expect(seen).toEqual([]);
  });

  it('names the status of a refused PUT and never prints the secret key', async () => {
    writeFiles(join(root, 'site'), { 'fail.html': 'no', 'index.html': 'ok' });
    const result = await publish(s3Env());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('403');
    expect(result.text).not.toContain('secret-test');
  });
});

describe('S3 provider: delete', () => {
  it('deletes only the objects in the receipt, then the receipt', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok', 'a.css': 'p{}' });
    await publish(s3Env());
    seen = [];
    const deleted = await run(s3Env(), 'artifact_delete', { id: 'demo' });
    expect(deleted.isError).toBe(false);
    expect(seen.map((request) => request.method)).toEqual(['DELETE', 'DELETE']);
    expect(seen.map((request) => request.path).sort()).toEqual(['/bucket/pages/demo/a.css', '/bucket/pages/demo/index.html']);
    expect(existsSync(join(root, '.omc', 'artifacts', 'demo.json'))).toBe(false);
  });
});

describe('S3 provider: configuration and credentials', () => {
  it('is not registered without a bucket and a public base URL', () => {
    expect(s3Provider({})).toBeUndefined();
    expect(s3Provider({ OMC_ARTIFACT_S3_BUCKET: 'bucket' })).toBeUndefined();
  });

  it('reports an invalid public base URL through the tool result, without any request', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    const result = await publish(s3Env({ OMC_ARTIFACT_S3_PUBLIC_BASE_URL: 'cdn.test' }));
    expect(result.isError).toBe(true);
    expect(result.text).toContain('OMC_ARTIFACT_S3_PUBLIC_BASE_URL must be an http or https URL');
    expect(seen).toEqual([]);
  });

  it('signs with the static keys of the profile when the environment has none', async () => {
    const credentials = join(root, 'credentials');
    writeFileSync(credentials, '[default]\naws_access_key_id = AKIDFILE\naws_secret_access_key = filesecret\n');
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    const result = await publish(
      s3Env({ AWS_ACCESS_KEY_ID: undefined, AWS_SECRET_ACCESS_KEY: undefined, AWS_SHARED_CREDENTIALS_FILE: credentials }),
    );
    expect(result.isError).toBe(false);
    expect(seen[0]?.authorization.startsWith('AWS4-HMAC-SHA256 Credential=AKIDFILE/')).toBe(true);
  });

  it('refuses before any request when no keys are found', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    const result = await publish(
      s3Env({
        AWS_ACCESS_KEY_ID: undefined,
        AWS_SECRET_ACCESS_KEY: undefined,
        AWS_SHARED_CREDENTIALS_FILE: join(root, 'missing'),
      }),
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain('S3 credentials not found');
    expect(seen).toEqual([]);
  });
});
