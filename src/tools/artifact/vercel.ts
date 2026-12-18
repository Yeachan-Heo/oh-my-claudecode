/**
 * The Vercel provider: each artifact is one Vercel project, deployed as a Build Output API v3 tree through the REST
 * API with a bearer token. The production domain (<project>.vercel.app) stays the same across updates.
 *
 * Ported in part from opencode packages/plugins/vercel-artifacts/index.ts (MIT): the project per artifact, the
 * Build Output tree, the upload by digest and the poll until the production domain is assigned. Written for OMC.
 */

import { createHash } from 'crypto';
import { z } from 'zod';
import { redactTokens } from '../../notifications/redact.js';
import type { OptInEnv } from '../opt-in-tools.js';
import type {
  ArtifactFile,
  ArtifactProvider,
  ArtifactPublishRequest,
  ArtifactPublishResult,
  ArtifactReceipt,
} from './core.js';

const DEPLOY_DEADLINE_MS = 10 * 60_000;
const POLL_MS = 2000;
const UPLOAD_PARALLEL = 16;

/** Extensions Vercel already serves with the right Content-Type. Other files get their type in the Build Output. */
const KNOWN_TYPES = /\.(html?|css|m?js|json|map|txt|xml|svg|png|jpe?g|gif|webp|avif|ico|woff2?|wasm|pdf|mp4|webm)$/i;

const stateSchema = z.object({ project: z.string(), projectId: z.string() });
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
export function vercelProvider(env: OptInEnv): ArtifactProvider | undefined {
  const token = env.VERCEL_TOKEN?.trim() ?? '';
  if (token === '') return undefined;
  const base = (env.OMC_ARTIFACT_VERCEL_API?.trim() || 'https://api.vercel.com').replace(/\/+$/, '');
  const teamId = env.VERCEL_TEAM_ID?.trim() || undefined;
  const call = vercelClient(token, base, teamId);
  return {
    id: 'vercel',
    name: 'Vercel',
    capabilities: ['static', 'spa'],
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

/** The Build Output API v3 tree: routes and content types in config.json, the files under static/. */
function buildOutput(files: readonly ArtifactFile[], spa: boolean): Record<string, Uint8Array | string> {
  const routes = [{ handle: 'filesystem' }, ...(spa ? [{ src: '/(.*)', dest: '/index.html' }] : [])];
  const overrides = Object.fromEntries(
    files.filter((file) => !KNOWN_TYPES.test(file.path)).map((file) => [file.path, { contentType: file.contentType }]),
  );
  const output: Record<string, Uint8Array | string> = {
    'config.json': JSON.stringify({ version: 3, routes, overrides }),
  };
  for (const file of files) output[`static/${file.path}`] = file.bytes;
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

async function publishVercel(call: Call, request: ArtifactPublishRequest): Promise<ArtifactPublishResult> {
  const previous = stateSchema.safeParse(request.previous?.state);
  const name = projectName(request.id);
  const projectId = previous.success
    ? previous.data.projectId
    : (
        await call<{ id: string }>('POST', '/v11/projects', {
          body: { name, framework: null, ssoProtection: null },
        })
      ).id;

  const files = Object.entries(buildOutput(request.files, request.manifest.spa)).map(([path, content]) => {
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
  const state: VercelState = { project: name, projectId };
  return {
    url: `https://${domain}/${path}`,
    objects: request.files.map((file) => file.path),
    state,
  };
}
