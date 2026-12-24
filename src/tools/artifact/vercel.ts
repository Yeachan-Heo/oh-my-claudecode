/**
 * The Vercel provider: each artifact is one Vercel project, deployed as a Build Output API v3 tree through the REST
 * API with a bearer token. The production domain (<project>.vercel.app) stays the same across updates. Server code
 * runs as one Node.js function; each blob binding is a private Blob store connected to the project with OIDC; each
 * cron is a Vercel Cron Job that calls its path, which answers 401 without the project's CRON_SECRET.
 *
 * Ported in part from opencode packages/plugins/vercel-artifacts/index.ts (MIT): the project per artifact, the Build
 * Output tree, the upload by digest, the Blob store connection, the CRON_SECRET, the launcher that guards cron paths,
 * and the poll until the production domain is assigned. Written for OMC.
 */

import { createHash, randomBytes } from 'crypto';
import { z } from 'zod';
import { redactTokens } from '../../notifications/redact.js';
import {
  cronPathname,
  type ArtifactFile,
  type ArtifactProvider,
  type ArtifactPublishRequest,
  type ArtifactPublishResult,
  type ArtifactReceipt,
} from './core.js';

const DEPLOY_DEADLINE_MS = 10 * 60_000;
const POLL_MS = 2000;
const UPLOAD_PARALLEL = 16;

/** Extensions Vercel already serves with the right Content-Type. Other files get their type in the Build Output. */
const KNOWN_TYPES = /\.(html?|css|m?js|json|map|txt|xml|svg|png|jpe?g|gif|webp|avif|ico|woff2?|wasm|pdf|mp4|webm)$/i;

const stateSchema = z.object({
  project: z.string(),
  projectId: z.string(),
  /** Blob store IDs by binding name. */
  stores: z.record(z.string(), z.string()).optional(),
  /** Whether the project holds its CRON_SECRET. */
  cron: z.boolean().optional(),
});
type VercelState = z.infer<typeof stateSchema>;

interface Deployment {
  readonly id: string;
  readonly readyState: string;
  readonly aliasAssigned?: unknown;
  readonly alias?: readonly string[];
  readonly errorMessage?: string;
}

class VercelApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

interface CallOptions {
  readonly body?: unknown;
  readonly raw?: Uint8Array;
  readonly headers?: Record<string, string>;
}

type Call = <T>(method: string, path: string, options?: CallOptions) => Promise<T>;

/** The provider, or undefined when VERCEL_TOKEN is not set. The token is sent only as a bearer header. */
export function vercelProvider(env: NodeJS.ProcessEnv): ArtifactProvider | undefined {
  const token = env.VERCEL_TOKEN?.trim() ?? '';
  if (token === '') return undefined;
  const base = (env.OMC_ARTIFACT_VERCEL_API?.trim() || 'https://api.vercel.com').replace(/\/+$/, '');
  const teamId = env.VERCEL_TEAM_ID?.trim() || undefined;
  const call = vercelClient(token, base, teamId);
  return {
    id: 'vercel',
    name: 'Vercel',
    capabilities: ['static', 'spa', 'server', 'blob', 'cron'],
    target: async () => `vercel:${teamId ?? 'personal'}`,
    publish: (request) => publishVercel(call, request),
    remove: async (receipt: ArtifactReceipt) => {
      const state = stateSchema.safeParse(receipt.state);
      if (!state.success) return;
      // Deleting the project leaves its Blob stores in place, so their data is kept.
      await call('DELETE', `/v9/projects/${state.data.projectId}`).catch((error: unknown) => {
        if (!(error instanceof VercelApiError && error.status === 404)) throw error;
      });
    },
  };
}

function vercelClient(token: string, base: string, teamId: string | undefined): Call {
  return async <T>(method: string, path: string, options: CallOptions = {}): Promise<T> => {
    const url = new URL(path, base);
    if (teamId !== undefined) url.searchParams.set('teamId', teamId);
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, ...options.headers };
    let body: string | Uint8Array | undefined;
    if (options.raw !== undefined) {
      body = new Uint8Array(options.raw);
    } else if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const response = await fetch(url, { method, headers, body });
    const text = await response.text();
    if (!response.ok) {
      const message = errorText(text);
      throw new VercelApiError(
        `Vercel ${method} ${url.pathname} failed with ${response.status}${message ? `: ${message}` : ''}`,
        response.status,
      );
    }
    return (text === '' ? {} : JSON.parse(text)) as T;
  };
}

/** The message Vercel gives for an error, or the start of the body, with credential-shaped tokens masked. */
function errorText(text: string): string {
  let message = text.slice(0, 300);
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === 'string') message = parsed.error.message.slice(0, 300);
  } catch {
    // Not JSON: keep the start of the body.
  }
  return redactTokens(message, { keyShapes: true });
}

const projectName = (artifactId: string): string => `omc-${artifactId}`;

const sha1 = (bytes: Uint8Array): string => createHash('sha1').update(bytes).digest('hex');

/** The launcher of the function. It refuses a cron path without the project's CRON_SECRET, before the server runs. */
function launcher(cronPaths: readonly string[]): string {
  return [
    'import server from "./server.js";',
    '',
    '// Compared as the app\'s router might normalize them, so no spelling of a cron path skips the secret.',
    'const safeDecode = (path) => { try { return decodeURIComponent(path); } catch { return path; } };',
    'const normalize = (path) => safeDecode(path).replace(/\\/+/g, "/").replace(/(.)\\/$/, "$1").toLowerCase();',
    `const crons = new Set(${JSON.stringify(cronPaths)}.map(normalize));`,
    '',
    'export default {',
    '  fetch(request) {',
    '    const routed = new URL(request.url);',
    '    const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");',
    // Built as an absolute URL: a path that starts with `//` would otherwise parse as a host.
    '    const url = new URL((request.headers.get("x-forwarded-proto") ?? "https") + "://" + host + routed.pathname + routed.search);',
    '    let path;',
    '    try {',
    '      path = normalize(url.pathname);',
    '    } catch {',
    '      return new Response("Bad request", { status: 400 });',
    '    }',
    '    const secret = process.env.CRON_SECRET;',
    '    if (crons.has(path) && (!secret || request.headers.get("authorization") !== "Bearer " + secret))',
    '      return new Response("Unauthorized", { status: 401 });',
    '    return server.fetch(new Request(url, request), process.env);',
    '  },',
    '};',
    '',
  ].join('\n');
}

/** The Build Output API v3 tree: routes and content types in config.json, the files under static/, the server function. */
function buildOutput(request: ArtifactPublishRequest): Record<string, Uint8Array | string> {
  const { manifest } = request;
  const hasServer = manifest.server !== undefined;
  const routes = [
    { handle: 'filesystem' },
    ...(hasServer
      ? [{ src: '/(.*)', dest: '/__server' }]
      : manifest.spa
        ? [{ src: '/(.*)', dest: '/index.html' }]
        : []),
  ];
  const overrides = Object.fromEntries(
    request.files
      .filter((file: ArtifactFile) => !KNOWN_TYPES.test(file.path))
      .map((file) => [file.path, { contentType: file.contentType }]),
  );
  const output: Record<string, Uint8Array | string> = {
    'config.json': JSON.stringify({
      version: 3,
      routes,
      overrides,
      crons: manifest.crons.map((cron) => ({ path: cron.path, schedule: cron.schedule })),
    }),
  };
  for (const file of request.files) output[`static/${file.path}`] = file.bytes;
  if (manifest.server !== undefined) {
    const server = request.serverFiles[manifest.server];
    if (server === undefined) throw new Error(`The server file ${manifest.server} is not in the folder.`);
    output['functions/__server.func/.vc-config.json'] = JSON.stringify({
      runtime: 'nodejs22.x',
      handler: 'index.js',
      launcherType: 'Nodejs',
    });
    output['functions/__server.func/package.json'] = JSON.stringify({ type: 'module' });
    output['functions/__server.func/index.js'] = launcher(
      manifest.crons.flatMap((cron) => (cron.path === undefined ? [] : [cronPathname(cron.path)])),
    );
    output['functions/__server.func/server.js'] = server;
  }
  return output;
}

/** Waits until the deployment is ready and has its production domain. A failed deployment is an error. */
async function settle(call: Call, deployment: Deployment, deadline: number): Promise<Deployment> {
  if (deployment.readyState === 'READY' && deployment.aliasAssigned) return deployment;
  if (deployment.readyState === 'ERROR' || deployment.readyState === 'CANCELED') {
    throw new Error(
      `Vercel deployment ${deployment.id} failed: ${redactTokens(deployment.errorMessage ?? deployment.readyState, { keyShapes: true })}`,
    );
  }
  if (Date.now() > deadline) throw new Error(`Vercel deployment ${deployment.id} was not ready after 10 minutes.`);
  await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  return settle(call, await call<Deployment>('GET', `/v13/deployments/${deployment.id}`), deadline);
}

/**
 * Connects a private Blob store for each blob binding that has none. A store that an earlier, failed publish connected
 * is reused: its ID is in the project's <NAME>_STORE_ID variable, read without decrypting any value.
 */
async function blobStores(
  call: Call,
  projectId: string,
  name: string,
  request: ArtifactPublishRequest,
  kept: Readonly<Record<string, string>>,
): Promise<Record<string, string>> {
  const stores: Record<string, string> = { ...kept };
  const missing = request.manifest.bindings.filter((binding) => binding.kind === 'blob' && stores[binding.name] === undefined);
  if (missing.length === 0) return stores;
  const variables = (
    await call<{ envs: { key: string; contentHint?: { storeId?: string } }[] }>('GET', `/v10/projects/${projectId}/env`)
  ).envs;
  for (const binding of missing) {
    const connected = variables.find((item) => item.key === `${binding.name}_STORE_ID`)?.contentHint?.storeId;
    if (connected !== undefined) {
      stores[binding.name] = connected;
      continue;
    }
    const store = (
      await call<{ store: { id: string } }>('POST', '/v1/storage/stores/blob', {
        body: {
          name: `${name}-${binding.name.toLowerCase().replaceAll('_', '-')}`.slice(0, 70),
          access: 'private',
        },
      })
    ).store;
    // OIDC, with no long-lived read-write token, as `vercel storage connect` does by default.
    await call('POST', `/v1/storage/stores/${store.id}/connections`, {
      headers: { 'x-vercel-use-oidc': '1' },
      body: {
        projectId,
        envVarEnvironments: ['production', 'preview'],
        envVarPrefix: binding.name,
        skipReadWriteToken: true,
      },
    });
    stores[binding.name] = store.id;
  }
  return stores;
}

/**
 * Creates the project, or adopts the one an earlier, failed publish created under the same name, so that a retry with the
 * same ID does not fail on a project that is already there.
 */
async function createProject(call: Call, name: string): Promise<string> {
  try {
    return (await call<{ id: string }>('POST', '/v11/projects', { body: { name, framework: null, ssoProtection: null } })).id;
  } catch (error) {
    if (!(error instanceof VercelApiError && error.status === 409)) throw error;
    return (await call<{ id: string }>('GET', `/v9/projects/${name}`)).id;
  }
}

async function publishVercel(call: Call, request: ArtifactPublishRequest): Promise<ArtifactPublishResult> {
  const unrouted = request.manifest.crons.find((cron) => cron.path === undefined);
  if (unrouted !== undefined) {
    throw new Error(`Vercel runs a cron by calling its path: give the "${unrouted.schedule}" cron a path.`);
  }
  const previous = stateSchema.safeParse(request.previous?.state);
  const name = projectName(request.id);
  const projectId = previous.success ? previous.data.projectId : await createProject(call, name);
  const stores = await blobStores(call, projectId, name, request, previous.success ? (previous.data.stores ?? {}) : {});

  const hadCron = previous.success && previous.data.cron === true;
  const cron = hadCron || request.manifest.crons.length > 0;
  if (cron && !hadCron) {
    await call('POST', `/v10/projects/${projectId}/env?upsert=true`, {
      body: { key: 'CRON_SECRET', value: randomBytes(32).toString('hex'), type: 'encrypted', target: ['production'] },
    });
  }

  const files = Object.entries(buildOutput(request)).map(([path, content]) => {
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    return { file: `.vercel/output/${path}`, bytes, sha: sha1(bytes) };
  });
  const unique = [...new Map(files.map((item) => [item.sha, item.bytes] as const)).entries()];
  for (let start = 0; start < unique.length; start += UPLOAD_PARALLEL) {
    await Promise.all(
      unique.slice(start, start + UPLOAD_PARALLEL).map(([sha, bytes]) =>
        call('POST', '/v2/files', { raw: bytes, headers: { 'x-vercel-digest': sha } }),
      ),
    );
  }

  const created = await call<Deployment>('POST', '/v13/deployments?prebuilt=1&skipAutoDetectionConfirmation=1', {
    body: {
      name,
      project: projectId,
      target: 'production',
      files: files.map((item) => ({ file: item.file, sha: item.sha, size: item.bytes.byteLength })),
    },
  });
  const ready = await settle(call, created, Date.now() + DEPLOY_DEADLINE_MS);
  // The production domain moves to each new production deployment, so the URL stays the same across updates.
  const domain = ready.alias?.[0];
  if (domain === undefined) throw new Error(`Vercel deployment ${ready.id} has no production domain.`);
  const path = request.entry === 'index.html' ? '' : request.entry.split('/').map(encodeURIComponent).join('/');
  const state: VercelState = { project: name, projectId, stores, cron };
  return {
    status: 'published',
    url: `https://${domain}/${path}`,
    objects: request.files.map((file) => file.path),
    state,
  };
}
