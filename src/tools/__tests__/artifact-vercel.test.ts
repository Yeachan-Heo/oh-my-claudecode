import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { artifactTools } from '../artifact-tools.js';
import type { ArtifactProviders } from '../artifact/core.js';
import { vercelProvider } from '../artifact/vercel.js';
import type { OptInEnv } from '../opt-in-tools.js';

interface Seen {
  method: string;
  url: string;
  body: string;
}

const READY = { id: 'dpl_1', readyState: 'READY', aliasAssigned: true, alias: ['omc-demo.vercel.app'] };
const FAILED = { id: 'dpl_2', readyState: 'ERROR', errorMessage: 'build failed' };

let root: string;
let server: Server;
let base: string;
let seen: Seen[];
let deployment: 'ready' | 'failed';
let denyProjects: boolean;
let projectsCreated: number;
let storeCount: number;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'artifact-vercel-'));
  // Receipts resolve through the canonical state root; a non-git root falls back to home.
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  seen = [];
  deployment = 'ready';
  denyProjects = false;
  projectsCreated = 0;
  storeCount = 0;
  // A fake Vercel REST API: projects, file upload by digest, deployments and their status.
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = req.url ?? '';
      const path = url.split('?')[0] ?? '';
      const method = req.method ?? '';
      seen.push({ method, url, body: Buffer.concat(chunks).toString('utf8') });
      const send = (status: number, json?: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(json === undefined ? '' : JSON.stringify(json));
      };
      if (denyProjects && path === '/v11/projects') return send(403, { error: { message: 'forbidden for this token' } });
      if (method === 'POST' && path === '/v11/projects') {
        if (projectsCreated > 0) return send(409, { error: { message: 'a project with this name already exists' } });
        projectsCreated++;
        return send(200, { id: 'prj_1' });
      }
      if (method === 'GET' && path === '/v9/projects/omc-demo') return send(200, { id: 'prj_1', name: 'omc-demo' });
      if (method === 'POST' && path === '/v2/files') return send(200, {});
      if (method === 'POST' && path === '/v13/deployments') return send(200, deployment === 'ready' ? READY : FAILED);
      if (method === 'GET' && path.startsWith('/v13/deployments/')) return send(200, READY);
      if (method === 'DELETE' && path === '/v9/projects/prj_1') return send(200, {});
      if (method === 'POST' && path === '/v10/projects/prj_1/env') return send(200, {});
      if (method === 'GET' && path === '/v10/projects/prj_1/env') return send(200, { envs: [] });
      if (method === 'POST' && path === '/v1/storage/stores/blob') return send(200, { store: { id: `store_${++storeCount}` } });
      if (method === 'POST' && path.endsWith('/connections')) return send(200, {});
      return send(404, { error: { message: 'not found' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the fake Vercel has no port');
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

function vercelEnv(extra: OptInEnv = {}): OptInEnv {
  return { VERCEL_TOKEN: 'vercel-token-test', OMC_ARTIFACT_VERCEL_API: base, ...extra };
}

function writeFiles(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [path, content] of Object.entries(files)) writeFileSync(join(dir, path), content);
}

async function run(env: OptInEnv, name: string, args: Record<string, unknown>) {
  const provider = vercelProvider(env);
  const providers: ArtifactProviders = provider === undefined ? {} : { vercel: provider };
  const tool = artifactTools({ root, providers }).find((item) => item.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const result = await tool.handler(args);
  return { text: result.content[0]?.text ?? '', isError: result.isError === true };
}

const publish = (env: OptInEnv, dir = 'site') =>
  run(env, 'artifact_publish', { dir, provider: 'vercel', id: 'demo', confirm_public: true });

describe('Vercel provider: static publish', () => {
  it('creates a project, uploads the Build Output tree and returns the production domain', async () => {
    writeFiles(join(root, 'site'), { 'index.html': '<h1>hi</h1>' });
    const result = await publish(vercelEnv());
    expect(result.isError).toBe(false);
    expect(result.text).toContain('https://omc-demo.vercel.app/');
    const created = seen.find((request) => request.url === '/v11/projects');
    expect(JSON.parse(created?.body ?? '{}')).toMatchObject({ name: 'omc-demo' });
    const deploy = seen.find((request) => request.url.startsWith('/v13/deployments?'));
    expect(deploy?.body).toContain('.vercel/output/static/index.html');
    expect(deploy?.body).toContain('"target":"production"');
    const receipt = JSON.parse(readReceipt()) as { state: unknown; target: string };
    expect(receipt.state).toMatchObject({ project: 'omc-demo', projectId: 'prj_1' });
    expect(receipt.target).toBe('vercel:personal');
  });

  it('writes the spa route into config.json when the manifest sets spa', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok', 'artifact.json': JSON.stringify({ spa: true }) });
    const result = await publish(vercelEnv());
    expect(result.isError).toBe(false);
    expect(seen.some((request) => request.url === '/v2/files' && request.body.includes('"dest":"/index.html"'))).toBe(true);
  });

  it('reuses the project on update', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    await publish(vercelEnv());
    seen = [];
    const updated = await publish(vercelEnv());
    expect(updated.isError).toBe(false);
    expect(seen.some((request) => request.url === '/v11/projects')).toBe(false);
    expect(seen.some((request) => request.url.startsWith('/v13/deployments?'))).toBe(true);
  });

  it('sends the team as a query parameter and pins the team as the target', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    await publish(vercelEnv({ VERCEL_TEAM_ID: 'team_x' }));
    expect(seen.every((request) => request.url.includes('teamId=team_x'))).toBe(true);
    expect((JSON.parse(readReceipt()) as { target: string }).target).toBe('vercel:team_x');
  });

  it('adopts the project an earlier failed publish left, so a retry with the same ID succeeds', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    deployment = 'failed';
    expect((await publish(vercelEnv())).isError).toBe(true);
    deployment = 'ready';
    const retried = await publish(vercelEnv());
    expect(retried.isError).toBe(false);
    expect(projectsCreated).toBe(1);
    expect((JSON.parse(readReceipt()) as { state: { projectId: string } }).state.projectId).toBe('prj_1');
  });

  it('reports a failed deployment with the Vercel message and writes no receipt', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    deployment = 'failed';
    const result = await publish(vercelEnv());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('build failed');
    expect(existsSync(join(root, '.omc', 'artifacts', 'demo.json'))).toBe(false);
  });

  it('never prints the token when Vercel refuses a request', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    denyProjects = true;
    const result = await publish(vercelEnv());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('forbidden for this token');
    expect(result.text).not.toContain('vercel-token-test');
  });
});

describe('Vercel provider: delete and configuration', () => {
  it('deletes the project and the receipt', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    await publish(vercelEnv());
    seen = [];
    const deleted = await run(vercelEnv(), 'artifact_delete', { id: 'demo' });
    expect(deleted.isError).toBe(false);
    expect(seen.map((request) => `${request.method} ${request.url}`)).toEqual(['DELETE /v9/projects/prj_1']);
    expect(existsSync(join(root, '.omc', 'artifacts', 'demo.json'))).toBe(false);
  });

  it('is not registered without a token', () => {
    expect(vercelProvider({})).toBeUndefined();
  });
});

function readReceipt(): string {
  return readFileSync(join(root, '.omc', 'artifacts', 'demo.json'), 'utf8');
}

describe('Vercel provider: server function, Blob stores and crons', () => {
  const serverSite = (extra: Record<string, unknown> = {}) =>
    writeFiles(join(root, 'site'), {
      'index.html': 'ok',
      'server.js': 'export default { fetch: () => new Response("hi") };',
      'artifact.json': JSON.stringify({ server: 'server.js', ...extra }),
    });
  const outputBodies = () => seen.filter((request) => request.url === '/v2/files').map((request) => request.body);

  it('ships the server as a Node.js function and routes every path to it', async () => {
    serverSite();
    const result = await publish(vercelEnv());
    expect(result.isError).toBe(false);
    expect(outputBodies().some((body) => body.includes('"dest":"/__server"'))).toBe(true);
    const deploy = seen.find((request) => request.url.startsWith('/v13/deployments?'));
    expect(deploy?.body).toContain('.vercel/output/functions/__server.func/server.js');
    expect(deploy?.body).toContain('.vercel/output/functions/__server.func/index.js');
  });

  it('connects a private Blob store with OIDC for each blob binding', async () => {
    serverSite({ bindings: [{ name: 'FILES', kind: 'blob' }] });
    const result = await publish(vercelEnv());
    expect(result.isError).toBe(false);
    const created = seen.find((request) => request.url === '/v1/storage/stores/blob');
    expect(JSON.parse(created?.body ?? '{}')).toMatchObject({ name: 'omc-demo-files', access: 'private' });
    const connected = seen.find((request) => request.url === '/v1/storage/stores/store_1/connections');
    expect(JSON.parse(connected?.body ?? '{}')).toMatchObject({ envVarPrefix: 'FILES', skipReadWriteToken: true });
    expect((JSON.parse(readReceipt()) as { state: unknown }).state).toMatchObject({ stores: { FILES: 'store_1' } });
  });

  it('reuses the Blob store on update', async () => {
    serverSite({ bindings: [{ name: 'FILES', kind: 'blob' }] });
    await publish(vercelEnv());
    seen = [];
    await publish(vercelEnv());
    expect(seen.some((request) => request.url === '/v1/storage/stores/blob')).toBe(false);
  });

  it('sets CRON_SECRET once and keeps the cron path in the launcher', async () => {
    serverSite({ crons: [{ schedule: '0 0 * * *', path: '/tasks' }] });
    const result = await publish(vercelEnv());
    expect(result.isError).toBe(false);
    const secret = seen.find((request) => request.url === '/v10/projects/prj_1/env?upsert=true');
    expect(JSON.parse(secret?.body ?? '{}')).toMatchObject({ key: 'CRON_SECRET', type: 'encrypted' });
    expect(seen.find((request) => request.url.startsWith('/v13/deployments?'))?.body).toContain('.vercel/output/functions/__server.func/index.js');
    expect(outputBodies().some((body) => body.includes('"/tasks"'))).toBe(true);
    seen = [];
    await publish(vercelEnv());
    expect(seen.some((request) => request.url.includes('upsert=true'))).toBe(false);
  });

  it('refuses a cron without a path before any request', async () => {
    serverSite({ crons: [{ schedule: '0 0 * * *' }] });
    const result = await publish(vercelEnv());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('give the "0 0 * * *" cron a path');
    expect(seen).toEqual([]);
  });

  /** Publishes the server with one cron on `path`, and returns the CRON_SECRET the project was given. */
  const cronSite = async (path: string): Promise<string> => {
    serverSite({ crons: [{ schedule: '0 0 * * *', path }] });
    expect((await publish(vercelEnv())).isError).toBe(false);
    const upsert = seen.find((request) => request.url === '/v10/projects/prj_1/env?upsert=true');
    return (JSON.parse(upsert?.body ?? '{}') as { value: string }).value;
  };

  /** The launcher of the last deployment, with its server module replaced by `server`. */
  const loadLauncher = (server: object): { fetch(request: Request): Response | Promise<Response> } => {
    const launchers = outputBodies().filter((body) => body.includes('import server from "./server.js";'));
    const source = launchers[launchers.length - 1];
    if (source === undefined) throw new Error('the deployment has no launcher');
    const body = source.replace('import server from "./server.js";', '').replace('export default {', 'return {');
    return new Function('server', body)(server);
  };

  /** A request to the production domain, as the launcher receives it. */
  const request = (path: string, headers: Record<string, string> = {}) =>
    new Request(`https://omc-demo.vercel.app${path}`, { headers: { 'x-forwarded-host': 'omc-demo.vercel.app', ...headers } });

  it('answers 401 to an outside request on a cron path, whatever its spelling, and runs the cron with the secret', async () => {
    const secret = await cronSite('/tasks');
    const calls: string[] = [];
    const launcher = loadLauncher({
      fetch: (req: Request) => {
        const url = new URL(req.url);
        calls.push(url.pathname + url.search);
        return new Response('ok');
      },
    });
    process.env.CRON_SECRET = secret;
    try {
      for (const path of ['/tasks', '/TASKS/', '//tasks', '/%74asks', '/tasks?x=1']) {
        expect((await launcher.fetch(request(path))).status, path).toBe(401);
      }
      expect(calls).toEqual([]);
      expect((await launcher.fetch(request('/tasks', { authorization: `Bearer ${secret}` }))).status).toBe(200);
      expect(calls).toEqual(['/tasks']);
    } finally {
      delete process.env.CRON_SECRET;
    }
  });

  it('guards a cron path with a query by its pathname, and passes the query on with the secret', async () => {
    const secret = await cronSite('/api/purge?full=1');
    const calls: string[] = [];
    const launcher = loadLauncher({
      fetch: (req: Request) => {
        const url = new URL(req.url);
        calls.push(url.pathname + url.search);
        return new Response('ok');
      },
    });
    process.env.CRON_SECRET = secret;
    try {
      expect((await launcher.fetch(request('/api/purge'))).status).toBe(401);
      expect((await launcher.fetch(request('/api/purge?full=1'))).status).toBe(401);
      expect(calls).toEqual([]);
      expect((await launcher.fetch(request('/api/purge?full=1', { authorization: `Bearer ${secret}` }))).status).toBe(200);
      expect(calls).toEqual(['/api/purge?full=1']);
    } finally {
      delete process.env.CRON_SECRET;
    }
  });

  it('keeps an undecodable cron path from breaking the launcher, and guards it', async () => {
    const secret = await cronSite('/a%zz');
    const launcher = loadLauncher({ fetch: () => new Response('ok') });
    process.env.CRON_SECRET = secret;
    try {
      expect((await launcher.fetch(request('/a%zz'))).status).toBe(401);
    } finally {
      delete process.env.CRON_SECRET;
    }
  });

  it('refuses key-value and SQLite bindings before any request', async () => {
    serverSite({ bindings: [{ name: 'CACHE', kind: 'kv' }] });
    const result = await publish(vercelEnv());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('cannot host kv');
    expect(seen).toEqual([]);
  });
});
