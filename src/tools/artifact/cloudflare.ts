/**
 * The Cloudflare provider: each artifact is one Worker at <worker>.<subdomain>.workers.dev. Static files go through the
 * Workers assets upload session, which takes only the files the account does not hold yet. Server code is one ES
 * module that the generated entry runs; its bindings are D1 databases ("sqlite"), KV namespaces ("kv") and R2 buckets
 * ("blob"), pinned by name in the receipt. Crons become Cron Triggers, and a cron with a path is a request inside the
 * Worker that only the trigger can make.
 *
 * Ported in part from opencode packages/plugins/cloudflare-artifacts/index.ts (MIT): the assets session and batches,
 * the content hash, the D1 migrations recorded as Wrangler does, the resource adoption after a failed create, the
 * entry module with its cron guard, and the delete of the Worker only. Written for OMC.
 */

import { createHash, randomUUID } from 'crypto';
import { z } from 'zod';
import { redactTokens } from '../../notifications/redact.js';
import {
  cronPathname,
  type ArtifactBinding,
  type ArtifactCron,
  type ArtifactFile,
  type ArtifactProvider,
  type ArtifactPublishRequest,
  type ArtifactPublishResult,
  type ArtifactReceipt,
} from './core.js';

const COMPATIBILITY_DATE = '2026-11-01';
/** Payload per assets upload request, before base64 encoding. */
const BATCH_BYTES = 15 * 1024 * 1024;
/** The name of the generated entry module, which the Worker runs. */
const ENTRY = '__omc_entry.mjs';
/** The name of the app module: the server code, imported by the entry. */
const APP = 'app.mjs';

const bindingStateSchema = z.object({ kind: z.enum(['sqlite', 'kv', 'blob']), id: z.string() });
const stateSchema = z.object({
  script: z.string(),
  bindings: z.record(z.string(), bindingStateSchema).optional(),
});
type CloudflareState = z.infer<typeof stateSchema>;

class CloudflareApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

type Api = <T>(method: string, path: string, body?: unknown) => Promise<T>;

interface Cloudflare {
  readonly accountId: string;
  /** The API base, such as https://api.cloudflare.com/client/v4, without a trailing slash. */
  readonly base: string;
  /** Account-scoped calls: the path starts after /accounts/<account id>. */
  readonly api: Api;
  readonly token: string;
}

/** The provider, or undefined without CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN. */
export function cloudflareProvider(env: NodeJS.ProcessEnv): ArtifactProvider | undefined {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? '';
  const token = env.CLOUDFLARE_API_TOKEN?.trim() ?? '';
  if (accountId === '' || token === '') return undefined;
  const base = (env.OMC_ARTIFACT_CF_API?.trim() || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
  const cloudflare: Cloudflare = { accountId, base, token, api: cloudflareApi(token, `${base}/accounts/${accountId}`) };
  return {
    id: 'cloudflare',
    name: 'Cloudflare',
    capabilities: ['static', 'spa', 'server', 'sqlite', 'kv', 'blob', 'cron'],
    target: async () => `cloudflare:${accountId}`,
    publish: (request) => publishCloudflare(cloudflare, request),
    remove: async (receipt: ArtifactReceipt) => {
      const state = stateSchema.safeParse(receipt.state);
      if (!state.success) return;
      // Only the Worker: its databases, namespaces and buckets hold data the owner may still need.
      await cloudflare.api('DELETE', `/workers/scripts/${state.data.script}`).catch((error: unknown) => {
        if (!(error instanceof CloudflareApiError && error.status === 404)) throw error;
      });
    },
  };
}

/** Calls the account API. Every answer is { success, result, errors }; a failed call names the reasons it gives. */
function cloudflareApi(token: string, accountUrl: string): Api {
  return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    let payload: string | FormData | undefined;
    if (body instanceof FormData) {
      payload = body;
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const response = await fetch(`${accountUrl}${path}`, { method, headers, body: payload });
    const parsed = (await response.json().catch(() => undefined)) as
      | { success?: boolean; result?: T; errors?: { code: number; message: string }[] }
      | undefined;
    if (response.ok && parsed?.success !== false) return parsed?.result as T;
    const reason = parsed?.errors?.map((error) => `${error.code}: ${error.message}`).join('; ') ?? `HTTP ${response.status}`;
    throw new CloudflareApiError(
      `Cloudflare ${method} ${path} failed: ${redactTokens(reason, { keyShapes: true })}`,
      response.status,
    );
  };
}

/** The 32-character hash that Cloudflare uses to name a file in an assets session: SHA-256 of its base64 and extension. */
function contentHash(path: string, bytes: Uint8Array): string {
  const extension = /\.([^./]+)$/.exec(path)?.[1] ?? '';
  return createHash('sha256')
    .update(Buffer.from(Buffer.from(bytes).toString('base64') + extension))
    .digest('hex')
    .slice(0, 32);
}

/** The files Cloudflare asked for, grouped so that each upload request stays under BATCH_BYTES. */
function batchesOf(missing: readonly string[], byHash: ReadonlyMap<string, ArtifactFile>): Array<[string, ArtifactFile][]> {
  const batches: Array<[string, ArtifactFile][]> = [];
  let current: [string, ArtifactFile][] = [];
  let size = 0;
  for (const hash of missing) {
    const file = byHash.get(hash);
    if (file === undefined) throw new Error(`Cloudflare asked for a file that was not published: ${hash}.`);
    if (current.length > 0 && size + file.bytes.length > BATCH_BYTES) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push([hash, file]);
    size += file.bytes.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Uploads the files that the session lacks and returns the token the script upload redeems. Files the session already
 * holds are not sent again. When nothing is missing, the session's own token is the one to redeem.
 */
async function uploadAssets(cloudflare: Cloudflare, script: string, files: readonly ArtifactFile[]): Promise<string> {
  const hashed = files.map((file) => ({ file, path: `/${file.path}`, hash: contentHash(file.path, file.bytes) }));
  const byHash = new Map(hashed.map((item) => [item.hash, item.file] as const));
  const session = await cloudflare.api<{ jwt: string; buckets?: string[][] }>(
    'POST',
    `/workers/scripts/${script}/assets-upload-session`,
    {
      manifest: Object.fromEntries(hashed.map((item) => [item.path, { hash: item.hash, size: item.file.bytes.length }])),
    },
  );
  let jwt = session.jwt;
  for (const batch of batchesOf((session.buckets ?? []).flat(), byHash)) {
    const form = new FormData();
    for (const [hash, file] of batch) {
      form.set(hash, new File([Buffer.from(file.bytes).toString('base64')], hash, { type: file.contentType }));
    }
    const response = await fetch(`${cloudflare.base}/accounts/${cloudflare.accountId}/workers/assets/upload?base64=true`, {
      method: 'POST',
      headers: { authorization: `Bearer ${session.jwt}` },
      body: form,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new CloudflareApiError(
        `Cloudflare asset upload failed: HTTP ${response.status} ${redactTokens(text.slice(0, 300), { keyShapes: true })}`,
        response.status,
      );
    }
    jwt = (JSON.parse(text) as { result?: { jwt?: string } }).result?.jwt ?? jwt;
  }
  return jwt;
}

/** The provider's own resource for a binding, derived from the script and the binding name, so it never changes. */
const resourceName = (script: string, binding: string): string =>
  `${script}-${binding.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`.slice(0, 63).replace(/-+$/, '');

/** Every item of a list endpoint: Cloudflare answers one page at a time, so pages are read until one comes back empty. */
async function listAll<T>(cloudflare: Cloudflare, path: string): Promise<T[]> {
  const items: T[] = [];
  const separator = path.includes('?') ? '&' : '?';
  for (let page = 1; ; page++) {
    const batch = await cloudflare.api<T[]>('GET', `${path}${separator}page=${page}&per_page=100`);
    if (batch.length === 0) return items;
    items.push(...batch);
  }
}

/** Creates the resource, or adopts the one an earlier, failed publish left under the same name. */
async function provision(cloudflare: Cloudflare, kind: ArtifactBinding['kind'], name: string): Promise<string> {
  try {
    if (kind === 'sqlite') return (await cloudflare.api<{ uuid: string }>('POST', '/d1/database', { name })).uuid;
    if (kind === 'kv') return (await cloudflare.api<{ id: string }>('POST', '/storage/kv/namespaces', { title: name })).id;
    await cloudflare.api('POST', '/r2/buckets', { name });
    return name;
  } catch (error) {
    const found = await find(cloudflare, kind, name);
    if (found === undefined) throw error;
    return found;
  }
}

async function find(cloudflare: Cloudflare, kind: ArtifactBinding['kind'], name: string): Promise<string | undefined> {
  if (kind === 'sqlite') {
    const databases = await listAll<{ uuid: string; name: string }>(cloudflare, `/d1/database?name=${encodeURIComponent(name)}`);
    return databases.find((database) => database.name === name)?.uuid;
  }
  if (kind === 'kv') {
    const namespaces = await listAll<{ id: string; title: string }>(cloudflare, '/storage/kv/namespaces');
    return namespaces.find((namespace) => namespace.title === name)?.id;
  }
  try {
    await cloudflare.api('GET', `/r2/buckets/${name}`);
    return name;
  } catch {
    return undefined;
  }
}

/**
 * Applies the SQL migrations of one D1 database in name order, each file with its record in d1_migrations, as Wrangler
 * does, so that `wrangler d1 migrations apply` sees the same files as applied. A failed file stops the publish, which
 * leaves the old Worker serving.
 */
async function migrate(cloudflare: Cloudflare, database: string, files: readonly { name: string; sql: string }[]): Promise<void> {
  const query = async (sql: string) =>
    cloudflare.api<{ results: Record<string, unknown>[] }[]>('POST', `/d1/database/${database}/query`, { sql });
  await query(
    'CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);',
  );
  const applied = new Set((await query('SELECT name FROM d1_migrations'))[0]?.results.map((row) => String(row.name)));
  for (const file of files) {
    if (applied.has(file.name)) continue;
    // A file that already ends with ';' is sent as before; only a file without a terminator (or ending in a comment) gets one.
    const terminated = file.sql.trimEnd().endsWith(';') ? file.sql : `${file.sql}\n;`;
    await query(`${terminated}\nINSERT INTO d1_migrations (name) VALUES ('${file.name.replaceAll("'", "''")}');`).catch(
      (error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Migration ${file.name} failed, so the new server was not deployed: ${reason}`);
      },
    );
  }
}

/** The module the Worker runs when the artifact has no server code: every request goes to the assets. */
const STATIC_ENTRY = 'export default { fetch: (request, env) => env.ASSETS.fetch(request) };\n';

/**
 * The Worker's main module, for an artifact with server code. It runs the app's fetch() and scheduled() as the runtime
 * would. A cron with a path becomes a request to that path inside the Worker, carrying a secret made for this upload;
 * the guard strips that header from every outside request, and a cron path answers 404 to outside requests.
 */
function entryModule(server: boolean, origin: string, crons: readonly ArtifactCron[]): string {
  if (!server) return STATIC_ENTRY;
  const targets: Record<string, Array<string | null>> = {};
  for (const cron of crons) {
    const paths = targets[cron.schedule] ?? [];
    paths.push(cron.path ?? null);
    targets[cron.schedule] = paths;
  }
  // The guard compares pathnames, as a request carries them. The scheduled call keeps the query.
  const guarded = crons.flatMap((cron) => (cron.path === undefined ? [] : [cronPathname(cron.path)]));
  return [
    `import user from "./${APP}";`,
    `const origin = ${JSON.stringify(origin)};`,
    `const crons = ${JSON.stringify(targets)};`,
    `const secret = ${JSON.stringify(randomUUID())};`,
    'const header = "x-omc-cron";',
    'const safeDecode = (path) => { try { return decodeURIComponent(path); } catch { return path; } };',
    'const normalize = (path) => safeDecode(path).replace(/\\/+/g, "/").replace(/(.)\\/$/, "$1").toLowerCase();',
    `const paths = new Set(${JSON.stringify(guarded)}.map(normalize));`,
    'const invoke = (method, input, env, ctx) =>',
    '  typeof user === "function" ? new user(ctx, env)[method](input) : user[method](input, env, ctx);',
    'const worker = {',
    '  fetch(request, env, ctx) {',
    '    const trusted = request.headers.get(header) === secret;',
    '    if (request.headers.has(header)) {',
    '      request = new Request(request);',
    '      request.headers.delete(header);',
    '    }',
    '    let path;',
    '    try {',
    '      path = normalize(new URL(request.url).pathname);',
    '    } catch {',
    '      return new Response("Bad request", { status: 400 });',
    '    }',
    '    if (!trusted && paths.has(path)) return new Response("Not found", { status: 404 });',
    '    return invoke("fetch", request, env, ctx);',
    '  },',
    '  async scheduled(controller, env, ctx) {',
    '    for (const path of crons[controller.cron] ?? [null]) {',
    '      if (path === null) {',
    '        await invoke("scheduled", controller, env, ctx);',
    '        continue;',
    '      }',
    '      const response = await worker.fetch(new Request(new URL(origin + path), { headers: { [header]: secret } }), env, ctx);',
    '      if (!response.ok) throw new Error(path + " answered " + response.status);',
    '    }',
    '  },',
    '};',
    'export default worker;',
    '',
  ].join('\n');
}

/** The migration files of one binding folder, in name order, each named by its path under the folder. */
function migrationFiles(request: ArtifactPublishRequest, folders: readonly string[]): { name: string; sql: string }[] {
  return folders
    .flatMap((folder) =>
      Object.entries(request.serverFiles)
        .filter(([path]) => path.startsWith(`${folder}/`) && path.endsWith('.sql'))
        .map(([path, bytes]) => ({ name: path.slice(folder.length + 1), sql: Buffer.from(bytes).toString('utf8') })),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function publishCloudflare(cloudflare: Cloudflare, request: ArtifactPublishRequest): Promise<ArtifactPublishResult> {
  const previous = stateSchema.safeParse(request.previous?.state);
  const script = previous.success ? previous.data.script : `omc-${request.id}`;
  const pinned: Readonly<Record<string, { kind: ArtifactBinding['kind']; id: string }>> = previous.success
    ? (previous.data.bindings ?? {})
    : {};
  const subdomain = (await cloudflare.api<{ subdomain: string }>('GET', '/workers/subdomain')).subdomain;
  const origin = `https://${script}.${subdomain}.workers.dev`;

  const resources = new Map<string, string>();
  for (const binding of request.manifest.bindings) {
    const resource = resourceName(script, binding.name);
    const existing = resources.get(resource);
    if (existing !== undefined) throw new Error(`Bindings ${existing} and ${binding.name} map to the same resource name.`);
    resources.set(resource, binding.name);
  }
  // Pinned by binding name, so reordering or adding bindings never points one at another's data.
  const bindings: Record<string, { kind: ArtifactBinding['kind']; id: string }> = {};
  for (const binding of request.manifest.bindings) {
    const kept = pinned[binding.name];
    bindings[binding.name] =
      kept?.kind === binding.kind
        ? { kind: kept.kind, id: kept.id }
        : { kind: binding.kind, id: await provision(cloudflare, binding.kind, resourceName(script, binding.name)) };
  }
  for (const binding of request.manifest.bindings) {
    if (binding.kind !== 'sqlite') continue;
    const current = bindings[binding.name];
    if (current === undefined) continue;
    await migrate(cloudflare, current.id, migrationFiles(request, binding.migrations ?? []));
  }

  const jwt = request.files.length > 0 ? await uploadAssets(cloudflare, script, request.files) : undefined;
  const server = request.manifest.server === undefined ? undefined : request.serverFiles[request.manifest.server];
  const metadata = {
    main_module: ENTRY,
    compatibility_date: COMPATIBILITY_DATE,
    compatibility_flags: ['nodejs_compat'],
    bindings: [
      ...(jwt !== undefined ? [{ type: 'assets', name: 'ASSETS' }] : []),
      ...request.manifest.bindings.map((binding) => {
        const id = bindings[binding.name]?.id ?? '';
        if (binding.kind === 'sqlite') return { type: 'd1', name: binding.name, id };
        if (binding.kind === 'kv') return { type: 'kv_namespace', name: binding.name, namespace_id: id };
        return { type: 'r2_bucket', name: binding.name, bucket_name: id };
      }),
    ],
    // Secrets are set out of band with "wrangler secret put", so every upload keeps them.
    keep_bindings: ['secret_text', 'secret_key'],
    ...(jwt !== undefined
      ? { assets: { jwt, config: { not_found_handling: request.manifest.spa ? 'single-page-application' : 'none' } } }
      : {}),
    observability: { enabled: true },
  };
  const form = new FormData();
  form.set('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.set(ENTRY, new File([entryModule(server !== undefined, origin, request.manifest.crons)], ENTRY, { type: 'application/javascript+module' }));
  if (server !== undefined) form.set(APP, new File([new Uint8Array(server)], APP, { type: 'application/javascript+module' }));
  await cloudflare.api('PUT', `/workers/scripts/${script}`, form);
  if (!previous.success) {
    await cloudflare.api('POST', `/workers/scripts/${script}/subdomain`, { enabled: true, previews_enabled: false });
  }
  const schedules = [...new Set(request.manifest.crons.map((cron) => cron.schedule))].map((cron) => ({ cron }));
  await cloudflare.api('PUT', `/workers/scripts/${script}/schedules`, schedules);

  const path = request.entry === 'index.html' || jwt === undefined ? '' : request.entry.split('/').map(encodeURIComponent).join('/');
  const state: CloudflareState = { script, bindings };
  return {
    status: 'published',
    url: `${origin}/${path}`,
    objects: request.files.map((file) => file.path),
    state,
  };
}
