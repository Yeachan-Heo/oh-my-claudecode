/**
 * Cloudflare Pages as an artifact provider: Direct Upload through the REST API. The deployment request carries a
 * manifest of asset IDs (first 32 hex characters of BLAKE3(base64(bytes) + extension), per the Create a Pages
 * deployment reference). The assets are uploaded first through the upload-token calls that wrangler uses
 * (cloudflare/workers-sdk, packages/wrangler/src/pages/upload.ts, MIT/Apache-2.0). The publish flow follows
 * claude-code-router packages/electron/bundled-plugins/claude-design/index.cjs (MIT); the code is written for OMC.
 *
 * Without credentials nothing is sent: the publish returns a `local` status and the receipt records that.
 */

import { posix } from 'path';
import type { ArtifactFile, ArtifactProvider, ArtifactPublishRequest, ArtifactPublishResult, ArtifactReceipt } from './core.js';
import { blake3Hex } from './blake3.js';

const API_BASE = 'https://api.cloudflare.com/client/v4';
const PROJECT_NAME = /^[a-z0-9][a-z0-9-]*$/;
/** Upload batches: at most this many assets and this many bytes (base64 included) per request. */
const BATCH_FILES = 100;
const BATCH_BYTES = 50 * 1024 * 1024;
/** A request that does not answer in time fails instead of hanging the publish; uploads get longer. */
const REQUEST_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
/** The IDs of deployments: letters, digits and hyphens. Any other ID from a receipt is never sent to the API. */
const DEPLOYMENT_ID = /^[A-Za-z0-9-]+$/;
/** The page a removal leaves on the branch: empty, with no content of the session. */
const PLACEHOLDER_PAGE = '<!doctype html>\n<meta charset="utf-8">\n<title></title>\n';
const PLACEHOLDER_FILES: readonly ArtifactFile[] = [{ path: 'index.html', bytes: Buffer.from(PLACEHOLDER_PAGE), contentType: 'text/html' }];

export interface CloudflarePagesSettings {
  readonly accountId?: string;
  readonly apiToken?: string;
  readonly projectName?: string;
  readonly branch: string;
  /** OMC_PUBLISH_CREATE_PROJECT=1 lets a publish create a project that does not exist yet. */
  readonly createProject: boolean;
}

/** Whether `omc publish` is on: OMC_PUBLISH is exactly 1. */
export function publishSwitchOn(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_PUBLISH === '1';
}

export function cloudflarePagesSettings(env: NodeJS.ProcessEnv): CloudflarePagesSettings {
  return {
    accountId: env.CLOUDFLARE_ACCOUNT_ID || env.CF_ACCOUNT_ID || undefined,
    apiToken: env.CLOUDFLARE_API_TOKEN || env.CF_API_TOKEN || undefined,
    projectName: env.CLOUDFLARE_PAGES_PROJECT_NAME || undefined,
    branch: env.CLOUDFLARE_PAGES_BRANCH || 'main',
    createProject: env.OMC_PUBLISH_CREATE_PROJECT === '1',
  };
}

/** The asset ID of one file: BLAKE3 over its base64 text and its extension, first 32 hex characters. */
export function cloudflarePagesAssetId(file: Pick<ArtifactFile, 'path' | 'bytes'>): string {
  const extension = posix.extname(file.path).slice(1);
  return blake3Hex(Buffer.from(`${file.bytes.toString('base64')}${extension}`)).slice(0, 32);
}

class CloudflareApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Payload = Record<string, unknown>;
interface Credentials {
  readonly accountId: string;
  readonly apiToken: string;
}
interface ProjectRef extends Credentials {
  readonly name: string;
}

/** One API call. Errors name the status and Cloudflare's messages; the token never appears in them. */
async function call(
  fetchFn: typeof fetch,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  bearer: string,
  body?: string | FormData,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Payload> {
  const headers: Record<string, string> = { accept: 'application/json', Authorization: `Bearer ${bearer}` };
  if (typeof body === 'string') headers['content-type'] = 'application/json';
  const response = await fetchFn(`${API_BASE}${path}`, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  let payload: Payload = {};
  try {
    payload = JSON.parse(text || '{}') as Payload;
  } catch {
    payload = {};
  }
  if (!response.ok || payload.success === false) {
    const errors = Array.isArray(payload.errors)
      ? payload.errors.flatMap((item: unknown) => {
          const message = item && typeof item === 'object' ? (item as Payload).message : undefined;
          return typeof message === 'string' ? [message] : [];
        })
      : [];
    const detail = errors.length > 0 ? errors.join('; ') : response.statusText || 'request failed';
    throw new CloudflareApiError(response.status, `Cloudflare API ${method} ${path} returned ${response.status}: ${detail}`);
  }
  return payload;
}

function resultOf(payload: Payload): Payload {
  return payload.result && typeof payload.result === 'object' ? (payload.result as Payload) : {};
}

/** A deployment a receipt names, with the branch it was published on. */
interface DeploymentRef {
  readonly id: string;
  readonly branch: string;
}

/** The deployment of a receipt. A malformed ID or branch throws before any request is sent. */
function deploymentRefOf(id: unknown, branch: unknown): DeploymentRef {
  if (typeof id !== 'string' || !DEPLOYMENT_ID.test(id) || typeof branch !== 'string' || branch === '') {
    throw new Error('The receipt holds a deployment that is not valid; nothing was sent.');
  }
  return { id, branch };
}

/** The `retired` list of a receipt: deployments that an earlier publish or removal could not delete. */
function retiredOf(value: unknown): DeploymentRef[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('The receipt holds a retired list that is not a list; nothing was sent.');
  return value.map((item: unknown) => {
    const entry = (item ?? {}) as { id?: unknown; branch?: unknown };
    return deploymentRefOf(entry.id, entry.branch);
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Cloudflare refuses a delete with a client error: the newest deployment of a branch is one. Network errors, server errors
 * and 401, 403, 404, 408 and 429 are not refusals. 404 never reaches this check, because deleteDeployment counts it as deleted.
 * 408 is a request timeout: the delete may not have reached Cloudflare, so it is not taken as a refusal.
 */
function isRefusal(error: unknown): boolean {
  return error instanceof CloudflareApiError && error.status >= 400 && error.status < 500 && ![401, 403, 404, 408, 429].includes(error.status);
}

/** Deletes one deployment, with its branch alias forced. A deployment that is already gone counts as deleted. */
async function deleteDeployment(fetchFn: typeof fetch, c: Credentials, name: string, id: string): Promise<void> {
  if (!DEPLOYMENT_ID.test(id)) throw new Error('The receipt holds a deployment ID that is not valid; nothing was sent.');
  try {
    // force: Cloudflare refuses a non-production deployment that has an active alias unless it is forced. The id is the
    // one a receipt names, so only the page of one session is removed.
    await call(
      fetchFn,
      'DELETE',
      `/accounts/${encodeURIComponent(c.accountId)}/pages/projects/${encodeURIComponent(name)}/deployments/${encodeURIComponent(id)}?force=true`,
      c.apiToken,
    );
  } catch (error) {
    if (error instanceof CloudflareApiError && error.status === 404) return;
    throw error;
  }
}

/** Files grouped into upload requests that stay under the batch limits. */
function batches(files: readonly ArtifactFile[]): ArtifactFile[][] {
  const out: ArtifactFile[][] = [];
  let current: ArtifactFile[] = [];
  let bytes = 0;
  for (const file of files) {
    const size = (file.bytes.length * 4) / 3 + 64;
    if (current.length > 0 && (current.length >= BATCH_FILES || bytes + size > BATCH_BYTES)) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(file);
    bytes += size;
  }
  if (current.length > 0) out.push(current);
  return out;
}

export function createCloudflarePagesProvider(options: { env: NodeJS.ProcessEnv; fetchFn: typeof fetch }): ArtifactProvider {
  const settings = cloudflarePagesSettings(options.env);
  const fetchFn = options.fetchFn;

  /** The credentials of a configured publish. Throws when they are missing. */
  const credentials = (): Credentials => {
    if (settings.accountId === undefined || settings.apiToken === undefined) {
      throw new Error('Cloudflare Pages credentials are not set.');
    }
    // A token with a space or a control character cannot be a header value. The message never shows the token.
    if (/[\s\p{Cc}]/u.test(settings.apiToken)) {
      throw new Error('CLOUDFLARE_API_TOKEN contains a space, a line break or a control character; the token was not sent.');
    }
    return { accountId: settings.accountId, apiToken: settings.apiToken };
  };

  /** The project a publish targets. Its name is checked before any request. */
  const project = (): ProjectRef => {
    if (settings.projectName === undefined || !PROJECT_NAME.test(settings.projectName)) {
      throw new Error('CLOUDFLARE_PAGES_PROJECT_NAME must be set to lowercase letters, digits and hyphens.');
    }
    return { ...credentials(), name: settings.projectName };
  };

  const projectPath = (p: ProjectRef): string =>
    `/accounts/${encodeURIComponent(p.accountId)}/pages/projects/${encodeURIComponent(p.name)}`;

  /** Reads the project; creates it only when OMC_PUBLISH_CREATE_PROJECT=1 and it is missing (404). */
  async function ensureProject(p: ProjectRef): Promise<void> {
    try {
      await call(fetchFn, 'GET', projectPath(p), p.apiToken);
      return;
    } catch (error) {
      if (!(error instanceof CloudflareApiError) || error.status !== 404) throw error;
    }
    if (!settings.createProject) {
      throw new Error(`Cloudflare Pages project ${p.name} does not exist; set OMC_PUBLISH_CREATE_PROJECT=1 to create it.`);
    }
    await call(
      fetchFn,
      'POST',
      `/accounts/${encodeURIComponent(p.accountId)}/pages/projects`,
      p.apiToken,
      JSON.stringify({ name: p.name, production_branch: settings.branch }),
    );
  }

  /** Uploads the assets the account does not have yet, then marks every hash as present. */
  async function uploadAssets(p: ProjectRef, files: readonly ArtifactFile[], keys: ReadonlyMap<ArtifactFile, string>): Promise<void> {
    const tokenPayload = await call(fetchFn, 'GET', `${projectPath(p)}/upload-token`, p.apiToken);
    const jwt = resultOf(tokenPayload).jwt;
    if (typeof jwt !== 'string') throw new Error('Cloudflare Pages returned no upload token.');
    const hashes = files.map((file) => keys.get(file) ?? '');
    const check = await call(fetchFn, 'POST', '/pages/assets/check-missing', jwt, JSON.stringify({ hashes }));
    const missing = new Set(Array.isArray(check.result) ? check.result.map(String) : hashes);
    for (const batch of batches(files.filter((file) => missing.has(keys.get(file) ?? '')))) {
      const payload = batch.map((file) => ({
        key: keys.get(file),
        value: file.bytes.toString('base64'),
        metadata: { contentType: file.contentType },
        base64: true,
      }));
      await call(fetchFn, 'POST', '/pages/assets/upload', jwt, JSON.stringify(payload), UPLOAD_TIMEOUT_MS);
    }
    await call(fetchFn, 'POST', '/pages/assets/upsert-hashes', jwt, JSON.stringify({ hashes }));
  }

  /** Creates one deployment on `branch`: uploads the assets the account lacks, then sends the manifest. */
  async function deploy(p: ProjectRef, branch: string, files: readonly ArtifactFile[]): Promise<{ url: string; id: string }> {
    // `_headers` is not an asset: Pages reads it from its own form field, so it stays out of the upload and the manifest.
    const headers = files.find((file) => file.path === '_headers');
    const assets = files.filter((file) => file !== headers);
    const keys = new Map(assets.map((file) => [file, cloudflarePagesAssetId(file)] as const));
    await uploadAssets(p, assets, keys);
    const form = new FormData();
    const manifest = Object.fromEntries(assets.map((file) => [`/${file.path}`, keys.get(file) ?? ''] as const));
    form.set('manifest', JSON.stringify(manifest));
    if (headers !== undefined) form.set('_headers', new Blob([headers.bytes], { type: 'text/plain' }), '_headers');
    form.set('branch', branch);
    form.set('commit_dirty', 'false');
    const deployment = resultOf(await call(fetchFn, 'POST', `${projectPath(p)}/deployments`, p.apiToken, form));
    const url = deployment.url;
    const id = deployment.id;
    if (typeof url !== 'string' || typeof id !== 'string') {
      throw new Error('Cloudflare Pages returned no deployment URL or ID.');
    }
    return { url, id };
  }

  return {
    id: 'cloudflare-pages',
    name: 'Cloudflare Pages',
    capabilities: ['static'],
    async target() {
      if (settings.accountId === undefined || settings.apiToken === undefined) return 'cloudflare-pages:local';
      const p = project();
      return `cloudflare-pages:${p.accountId}/${p.name}`;
    },
    async publish(request: ArtifactPublishRequest): Promise<ArtifactPublishResult> {
      if (settings.accountId === undefined || settings.apiToken === undefined) {
        return { status: 'local', url: '', objects: [], state: {} };
      }
      const p = project();
      // The receipt of an earlier publish of this project names its deployment and branch. A malformed one stops the publish
      // before any request is sent.
      const previous = (request.previous?.state ?? {}) as Record<string, unknown>;
      const superseded: DeploymentRef[] = [];
      if (previous.project === p.name) {
        superseded.push(deploymentRefOf(previous.deploymentId, previous.branch), ...retiredOf(previous.retired));
      }
      await ensureProject(p);
      const deployment = await deploy(p, settings.branch, request.files);
      const objects = request.files.map((file) => file.path);
      // A new publish replaces the page of the session. The new deployment is recorded before any earlier one is deleted, so
      // a publish that stops in between still names every deployment that may be public.
      const state = { project: p.name, branch: settings.branch, deploymentId: deployment.id };
      request.record?.({ status: 'published', url: deployment.url, objects, state: { ...state, retired: superseded } });
      // A deployment that Cloudflare refuses to delete stays in the state, and the next publish or delete tries it again.
      const left: DeploymentRef[] = [];
      for (const entry of superseded) {
        try {
          await deleteDeployment(fetchFn, p, p.name, entry.id);
        } catch {
          left.push(entry);
        }
      }
      return {
        status: 'published',
        url: deployment.url,
        objects,
        state: { ...state, retired: left },
        leftPublic: left.map((entry) => entry.id),
      };
    },
    async remove(receipt: ArtifactReceipt): Promise<void> {
      const state = (receipt.state ?? {}) as { project?: unknown; branch?: unknown; deploymentId?: unknown; retired?: unknown };
      if (typeof state.project !== 'string' || typeof state.branch !== 'string' || typeof state.deploymentId !== 'string') {
        throw new Error(`The receipt of ${receipt.id} does not name a Cloudflare Pages deployment.`);
      }
      const p = project();
      if (state.project !== p.name) {
        throw new Error(`The receipt of ${receipt.id} names project ${state.project}, not CLOUDFLARE_PAGES_PROJECT_NAME; nothing was sent.`);
      }
      const entries = [deploymentRefOf(state.deploymentId, state.branch), ...retiredOf(state.retired)];
      const removed: string[] = [];
      const kept: DeploymentRef[] = [];
      const refused: DeploymentRef[] = [];
      const errors = new Set<string>();
      // Every deployment of the receipt is tried first. Only a refusal leads to a placeholder: Cloudflare refuses the newest
      // deployment of a branch, and the placeholder makes another one the newest. A network error or a permission error keeps
      // the page as it is.
      for (const entry of entries) {
        try {
          await deleteDeployment(fetchFn, p, p.name, entry.id);
          removed.push(entry.id);
        } catch (error) {
          if (isRefusal(error)) refused.push(entry);
          else {
            kept.push(entry);
            errors.add(messageOf(error));
          }
        }
      }
      // The placeholder goes to the branch of each refused deployment, once per branch; then only the refused ones are deleted again.
      const placeheld = new Set<string>();
      for (const entry of refused) {
        try {
          if (!placeheld.has(entry.branch)) {
            await deploy(p, entry.branch, PLACEHOLDER_FILES);
            placeheld.add(entry.branch);
          }
          await deleteDeployment(fetchFn, p, p.name, entry.id);
          removed.push(entry.id);
        } catch (error) {
          kept.push(entry);
          errors.add(messageOf(error));
        }
      }
      if (kept.length > 0) {
        throw new Error(
          `Removed ${removed.length} of ${entries.length} deployment(s) of ${receipt.id}: ${removed.join(', ') || 'none'}. ` +
            `Still public: ${kept.map((entry) => entry.id).join(', ')} (${[...errors].join('; ')}). ` +
            (placeheld.size > 0 ? 'A branch where Cloudflare refused a delete serves an empty placeholder page. ' : '') +
            'The receipt is kept, so the delete can be retried.',
        );
      }
    },
  };
}
