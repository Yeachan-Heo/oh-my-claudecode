import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { artifactTools } from '../artifact-tools.js';
import type { ArtifactProviders } from '../artifact/core.js';
import { cloudflareProvider } from '../artifact/cloudflare.js';
import type { OptInEnv } from '../opt-in-tools.js';

const serverManifest = {
  server: 'server.js',
  bindings: [
    { name: 'DB', kind: 'sqlite', migrations: ['migrations'] },
    { name: 'CACHE', kind: 'kv' },
    { name: 'FILES', kind: 'blob' },
  ],
};

const serverSite = (): Record<string, string> => ({
  'index.html': 'ok',
  'artifact.json': JSON.stringify(serverManifest),
  'server.js': 'export default { fetch: () => new Response("hi") };',
  'migrations/001_init.sql': 'CREATE TABLE notes (id INTEGER);',
});

interface Seen {
  method: string;
  path: string;
  body: string;
}

/** The Worker that the generated entry module exports: its fetch() and scheduled(). */
interface EntryWorker {
  fetch(request: Request): Promise<Response> | Response;
  scheduled(controller: { cron: string }): Promise<void>;
}

const ACCOUNT = '/client/v4/accounts/acct';

let root: string;
let server: Server;
let base: string;
let seen: Seen[];
/** Hashes the fake holds: uploaded once, never requested again. */
let stored: Set<string>;
let denyScripts: boolean;
/** Migration names the fake D1 database has recorded in d1_migrations. */
let applied: Set<string>;
/** Resources the fake account holds, by name: D1 databases and KV namespaces with their IDs, and R2 buckets. */
let databases: Map<string, string>;
let namespaces: Map<string, string>;
let buckets: Set<string>;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

const send = (res: ServerResponse, status: number, json: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(json));
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'artifact-cf-'));
  // Receipts resolve through the canonical state root; a non-git root falls back to home.
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  seen = [];
  stored = new Set();
  applied = new Set();
  databases = new Map();
  namespaces = new Map();
  buckets = new Set();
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
      const query = new URL(req.url ?? '/', 'http://fake').searchParams;
      // The fake answers two items a page, so a list longer than that is read page by page.
      const pageOf = <T,>(items: T[]): T[] => {
        const start = (Number(query.get('page') ?? '1') - 1) * 2;
        return items.slice(start, start + 2);
      };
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
      if (method === 'GET' && path === `${ACCOUNT}/d1/database`) {
        const filter = query.get('name') ?? '';
        const found = [...databases].filter(([name]) => name.includes(filter)).map(([name, uuid]) => ({ uuid, name }));
        return send(res, 200, { success: true, result: pageOf(found) });
      }
      if (method === 'POST' && path === `${ACCOUNT}/d1/database`) {
        const { name } = JSON.parse(body) as { name: string };
        if (databases.has(name)) {
          return send(res, 400, { success: false, errors: [{ code: 7502, message: 'a database with that name already exists' }] });
        }
        const uuid = `db-${databases.size + 1}`;
        databases.set(name, uuid);
        return send(res, 200, { success: true, result: { uuid } });
      }
      if (method === 'POST' && path === `${ACCOUNT}/d1/database/db-1/query`) {
        const sql = (JSON.parse(body) as { sql: string }).sql;
        if (sql.includes('BROKEN')) return send(res, 400, { success: false, errors: [{ code: 7500, message: 'syntax error' }] });
        const record = /INSERT INTO d1_migrations \(name\) VALUES \('([^']+)'\)/.exec(sql);
        if (record?.[1] !== undefined) applied.add(record[1]);
        const rows = sql.startsWith('SELECT name FROM d1_migrations') ? [...applied].map((name) => ({ name })) : [];
        return send(res, 200, { success: true, result: [{ results: rows }] });
      }
      if (method === 'GET' && path === `${ACCOUNT}/storage/kv/namespaces`) {
        return send(res, 200, { success: true, result: pageOf([...namespaces].map(([title, id]) => ({ id, title }))) });
      }
      if (method === 'POST' && path === `${ACCOUNT}/storage/kv/namespaces`) {
        const { title } = JSON.parse(body) as { title: string };
        if (namespaces.has(title)) {
          return send(res, 400, { success: false, errors: [{ code: 10014, message: 'a namespace with this title already exists' }] });
        }
        const id = `kv-${namespaces.size + 1}`;
        namespaces.set(title, id);
        return send(res, 200, { success: true, result: { id } });
      }
      if (method === 'POST' && path === `${ACCOUNT}/r2/buckets`) {
        const { name } = JSON.parse(body) as { name: string };
        if (buckets.has(name)) return send(res, 409, { success: false, errors: [{ code: 10004, message: 'bucket already exists' }] });
        buckets.add(name);
        return send(res, 200, { success: true, result: {} });
      }
      if (method === 'GET' && path.startsWith(`${ACCOUNT}/r2/buckets/`)) {
        const name = path.slice(`${ACCOUNT}/r2/buckets/`.length);
        if (!buckets.has(name)) return send(res, 404, { success: false, errors: [{ code: 10006, message: 'bucket not found' }] });
        return send(res, 200, { success: true, result: { name } });
      }
      if (method === 'PUT' && path === `${ACCOUNT}/workers/scripts/omc-demo/schedules`) return send(res, 200, { success: true, result: [] });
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
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  rmSync(root, { recursive: true, force: true });
});

function cfEnv(extra: OptInEnv = {}): OptInEnv {
  return { CLOUDFLARE_ACCOUNT_ID: 'acct', CLOUDFLARE_API_TOKEN: 'cf-token-test', OMC_ARTIFACT_CF_API: base, ...extra };
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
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
    const enables = seen.filter((request) => request.method === 'POST' && request.path === `${ACCOUNT}/workers/scripts/omc-demo/subdomain`);
    expect(enables.map((request) => request.body)).toEqual(['{"enabled":true,"previews_enabled":false}']);
    seen = [];
    await publish(cfEnv());
    expect(seen.some((request) => request.method === 'POST' && request.path.endsWith('/subdomain'))).toBe(false);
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

describe('Cloudflare provider: server code, bindings, migrations and crons', () => {
  const scriptPut = () => seen.find((request) => request.method === 'PUT' && request.path === `${ACCOUNT}/workers/scripts/omc-demo`);

  it('binds D1, KV and R2 and ships the server as the app module', async () => {
    writeFiles(join(root, 'site'), serverSite());
    const result = await publish(cfEnv());
    expect(result.isError).toBe(false);
    expect(scriptPut()?.body).toContain('"type":"d1"');
    expect(scriptPut()?.body).toContain('"type":"kv_namespace"');
    expect(scriptPut()?.body).toContain('"type":"r2_bucket"');
    expect(scriptPut()?.body).toContain('name="app.mjs"');
    expect(scriptPut()?.body).toContain('export default worker');
    const receipt = JSON.parse(readFileSync(join(root, '.omc', 'artifacts', 'demo.json'), 'utf8')) as {
      state: { bindings: Record<string, { kind: string }> };
    };
    expect(receipt.state.bindings.DB?.kind).toBe('sqlite');
    expect(receipt.state.bindings.CACHE?.kind).toBe('kv');
    expect(receipt.state.bindings.FILES?.kind).toBe('blob');
  });

  it('applies the migrations before the Worker uploads, each once', async () => {
    writeFiles(join(root, 'site'), serverSite());
    await publish(cfEnv());
    const migrated = seen.findIndex((request) => request.body.includes('CREATE TABLE notes'));
    const uploaded = seen.findIndex((request) => request.method === 'PUT' && request.path === `${ACCOUNT}/workers/scripts/omc-demo`);
    expect(migrated).toBeGreaterThanOrEqual(0);
    expect(migrated).toBeLessThan(uploaded);
    expect(seen.some((request) => request.body.includes("INSERT INTO d1_migrations (name) VALUES ('001_init.sql')"))).toBe(true);
    seen = [];
    await publish(cfEnv());
    expect(seen.some((request) => request.body.includes('CREATE TABLE notes'))).toBe(false);
  });

  it('ends a migration without a trailing semicolon, or with a trailing comment, before its record insert', async () => {
    writeFiles(join(root, 'site'), {
      ...serverSite(),
      'migrations/001_init.sql': 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)',
      'migrations/002_idx.sql': 'CREATE INDEX idx_notes ON notes(id)\n-- add index',
    });
    const result = await publish(cfEnv());
    expect(result.isError).toBe(false);
    const batches = seen
      .filter((request) => request.body.includes('INSERT INTO d1_migrations'))
      .map((request) => (JSON.parse(request.body) as { sql: string }).sql);
    expect(batches).toHaveLength(2);
    for (const sql of batches) {
      const lines = sql.split('\n');
      const insertAt = lines.findIndex((line) => line.startsWith('INSERT INTO d1_migrations'));
      expect(lines[insertAt - 1]).toBe(';');
    }
  });

  it('sends a migration that already ends with a semicolon without an empty statement before its record insert', async () => {
    writeFiles(join(root, 'site'), {
      ...serverSite(),
      'migrations/001_init.sql': 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);',
    });
    const result = await publish(cfEnv());
    expect(result.isError).toBe(false);
    const batches = seen
      .filter((request) => request.body.includes('INSERT INTO d1_migrations'))
      .map((request) => (JSON.parse(request.body) as { sql: string }).sql);
    expect(batches).toEqual([
      "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);\nINSERT INTO d1_migrations (name) VALUES ('001_init.sql');",
    ]);
  });

  it.each(['./migrations', 'migrations/'])(
    'applies the migrations in %s and keeps them out of the public files',
    async (folder) => {
      writeFiles(join(root, 'site'), {
        'index.html': 'ok',
        'artifact.json': JSON.stringify({ server: 'server.js', bindings: [{ name: 'DB', kind: 'sqlite', migrations: [folder] }] }),
        'server.js': 'export default { fetch: () => new Response("hi") };',
        'migrations/001_init.sql': 'CREATE TABLE notes (id INTEGER);',
      });
      const result = await publish(cfEnv());
      expect(result.isError).toBe(false);
      expect(seen.some((request) => request.body.includes("INSERT INTO d1_migrations (name) VALUES ('001_init.sql')"))).toBe(true);
      const session = seen.find((request) => request.path.endsWith('/assets-upload-session'));
      expect(Object.keys((JSON.parse(session?.body ?? '{}') as { manifest: object }).manifest)).toEqual(['/index.html']);
    },
  );

  it('accepts a server file written as ./server.js', async () => {
    writeFiles(join(root, 'site'), {
      'index.html': 'ok',
      'artifact.json': JSON.stringify({ server: './server.js' }),
      'server.js': 'export default { fetch: () => new Response("hi") };',
    });
    const result = await publish(cfEnv());
    expect(result.isError).toBe(false);
    expect(scriptPut()?.body).toContain('export default worker');
  });

  it('stops before the upload when a migration fails', async () => {
    writeFiles(join(root, 'site'), { ...serverSite(), 'migrations/002_bad.sql': 'BROKEN SQL;' });
    const result = await publish(cfEnv());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Migration 002_bad.sql failed');
    expect(scriptPut()).toBeUndefined();
  });

  it('keeps the previous Worker and receipt when the upload fails', async () => {
    writeFiles(join(root, 'site'), serverSite());
    await publish(cfEnv());
    const before = readFileSync(join(root, '.omc', 'artifacts', 'demo.json'), 'utf8');
    denyScripts = true;
    writeFiles(join(root, 'site'), { 'server.js': 'export default { fetch: () => new Response("v2") };' });
    const result = await publish(cfEnv());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('token lacks Workers Scripts edit');
    expect(readFileSync(join(root, '.omc', 'artifacts', 'demo.json'), 'utf8')).toBe(before);
  });

  it('turns each cron into a schedule and keeps its path inside the Worker', async () => {
    writeFiles(join(root, 'site'), {
      ...serverSite(),
      'artifact.json': JSON.stringify({ ...serverManifest, crons: [{ schedule: '0 * * * *', path: '/tasks' }] }),
    });
    const result = await publish(cfEnv());
    expect(result.isError).toBe(false);
    expect(seen.find((request) => request.path.endsWith('/schedules'))?.body).toBe('[{"cron":"0 * * * *"}]');
    expect(scriptPut()?.body).toContain('"/tasks"');
  });

  it('adopts the D1, KV and R2 resources that a failed publish left under the same names', async () => {
    // Two other namespaces come first, so the one to adopt sits on the second page of the list.
    namespaces.set('other-a', 'kv-a');
    namespaces.set('other-b', 'kv-b');
    writeFiles(join(root, 'site'), { ...serverSite(), 'migrations/002_bad.sql': 'BROKEN SQL;' });
    const failed = await publish(cfEnv());
    expect(failed.isError).toBe(true);
    expect(existsSync(join(root, '.omc', 'artifacts', 'demo.json'))).toBe(false);
    writeFiles(join(root, 'site'), { 'migrations/002_bad.sql': 'CREATE TABLE tags (id INTEGER);' });
    seen = [];
    const retried = await publish(cfEnv());
    expect(retried.isError).toBe(false);
    expect(scriptPut()?.body).toContain('"id":"db-1"');
    expect(scriptPut()?.body).toContain('"namespace_id":"kv-3"');
    expect(scriptPut()?.body).toContain('"bucket_name":"omc-demo-files"');
    expect(seen.some((request) => request.path === `${ACCOUNT}/d1/database/db-1/query` && request.body.includes('CREATE TABLE tags'))).toBe(true);
    expect([databases.size, namespaces.size, buckets.size]).toEqual([1, 3, 1]);
  });

  /** The Worker the generated entry builds from the last script upload, with `app` as its app module. */
  const loadEntry = (app: object): EntryWorker => {
    const body = scriptPut()?.body ?? '';
    const entry = /name="__omc_entry\.mjs"[^\r\n]*\r\n[^\r\n]*\r\n\r\n([\s\S]*?)\r\n--/.exec(body)?.[1];
    if (entry === undefined) throw new Error('the script upload has no entry module');
    const source = entry.replace('import user from "./app.mjs";', '').replace('export default worker;', 'return worker;');
    return new Function('user', source)(app) as EntryWorker;
  };

  /** An app module that records the requests it gets. */
  const fakeApp = (status = 200) => {
    const calls: Array<{ path: string; search: string; cron: string | null }> = [];
    let scheduled = 0;
    const app = {
      fetch: async (request: Request) => {
        const url = new URL(request.url);
        calls.push({ path: url.pathname, search: url.search, cron: request.headers.get('x-omc-cron') });
        return new Response('app', { status });
      },
      scheduled: async () => {
        scheduled += 1;
      },
    };
    return { app, calls, scheduled: () => scheduled };
  };

  /** Publishes a server-only artifact with the given crons. */
  const cronSite = async (crons: Array<{ schedule: string; path?: string }>) => {
    writeFiles(join(root, 'site'), {
      'artifact.json': JSON.stringify({ server: 'server.js', crons }),
      'server.js': 'export default { fetch: () => new Response("api") };',
    });
    const result = await publish(cfEnv());
    expect(result.isError).toBe(false);
  };

  const origin = 'https://omc-demo.acme.workers.dev';

  it('answers 404 to an outside request on a cron path, whatever its spelling, and serves other paths', async () => {
    await cronSite([{ schedule: '0 * * * *', path: '/tasks' }]);
    const { app, calls } = fakeApp();
    const worker = loadEntry(app);
    for (const path of ['/tasks', '/Tasks/', '//tasks', '/%74asks']) {
      expect((await worker.fetch(new Request(`${origin}${path}`))).status, path).toBe(404);
    }
    expect(calls).toEqual([]);
    expect((await worker.fetch(new Request(`${origin}/tasks-list`))).status).toBe(200);
    expect(calls).toEqual([{ path: '/tasks-list', search: '', cron: null }]);
  });

  it('strips a forged cron header from an outside request before the app sees it', async () => {
    await cronSite([{ schedule: '0 * * * *', path: '/tasks' }]);
    const { app, calls } = fakeApp();
    const worker = loadEntry(app);
    expect((await worker.fetch(new Request(`${origin}/tasks`, { headers: { 'x-omc-cron': 'forged' } }))).status).toBe(404);
    expect((await worker.fetch(new Request(`${origin}/open`, { headers: { 'x-omc-cron': 'forged' } }))).status).toBe(200);
    expect(calls).toEqual([{ path: '/open', search: '', cron: null }]);
  });

  it('runs a cron path inside the Worker and fails the run when that path does not answer ok', async () => {
    await cronSite([{ schedule: '0 * * * *', path: '/tasks' }]);
    const { app, calls } = fakeApp(500);
    const worker = loadEntry(app);
    await expect(worker.scheduled({ cron: '0 * * * *' })).rejects.toThrow('/tasks answered 500');
    expect(calls).toEqual([{ path: '/tasks', search: '', cron: null }]);
  });

  it('guards a cron path by its pathname and keeps the query on the scheduled call', async () => {
    await cronSite([{ schedule: '0 * * * *', path: '/api/cron?job=daily' }]);
    const { app, calls } = fakeApp();
    const worker = loadEntry(app);
    expect((await worker.fetch(new Request(`${origin}/api/cron`))).status).toBe(404);
    expect((await worker.fetch(new Request(`${origin}/api/cron?job=daily`))).status).toBe(404);
    expect(calls).toEqual([]);
    await worker.scheduled({ cron: '0 * * * *' });
    expect(calls).toEqual([{ path: '/api/cron', search: '?job=daily', cron: null }]);
  });

  it('keeps an undecodable cron path from breaking the Worker, and guards it', async () => {
    await cronSite([{ schedule: '0 * * * *', path: '/a%zz' }]);
    const { app, calls } = fakeApp();
    const worker = loadEntry(app);
    expect((await worker.fetch(new Request(`${origin}/a%zz`))).status).toBe(404);
    expect(calls).toEqual([]);
  });

  it('runs a cron path that starts with two slashes at that path', async () => {
    await cronSite([{ schedule: '0 * * * *', path: '//tasks' }]);
    const { app, calls } = fakeApp();
    await loadEntry(app).scheduled({ cron: '0 * * * *' });
    expect(calls).toEqual([{ path: '//tasks', search: '', cron: null }]);
  });

  it('calls the app scheduled() for a cron without a path', async () => {
    await cronSite([{ schedule: '0 0 * * *' }]);
    const { app, scheduled } = fakeApp();
    await loadEntry(app).scheduled({ cron: '0 0 * * *' });
    expect(scheduled()).toBe(1);
  });

  it('refuses crons without server code before any request', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok', 'artifact.json': JSON.stringify({ crons: [{ schedule: '* * * * *' }] }) });
    const result = await publish(cfEnv());
    expect(result.isError).toBe(true);
    expect(result.text).toContain('crons run in the server code');
    expect(seen).toEqual([]);
  });
});

describe('Cloudflare provider: server-only artifact', () => {
  it('publishes an API with no static files and returns the Worker URL', async () => {
    writeFiles(join(root, 'site'), {
      'artifact.json': JSON.stringify({ server: 'server.js' }),
      'server.js': 'export default { fetch: () => new Response("api") };',
    });
    const result = await publish(cfEnv());
    expect(result.isError).toBe(false);
    expect(result.text).toContain('https://omc-demo.acme.workers.dev/');
    expect(seen.some((request) => request.path === `${ACCOUNT}/workers/assets/upload`)).toBe(false);
  });
});
