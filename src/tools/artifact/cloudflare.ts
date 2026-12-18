/**
 * The Cloudflare provider: each artifact is one Worker at <worker>.<subdomain>.workers.dev, deployed with static
 * assets. Only the files that Cloudflare does not hold yet are sent, in batches, through the Workers assets upload
 * session, and the Worker script then refers to them by a token.
 *
 * Ported in part from opencode packages/plugins/cloudflare-artifacts/index.ts (MIT): the assets session and the
 * batches, the content hash, the script upload and the delete of the Worker only. Written for OMC.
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

const COMPATIBILITY_DATE = '2026-11-01';
/** Payload per assets upload request, before base64 encoding. */
const BATCH_BYTES = 15 * 1024 * 1024;
/** The name of the generated entry module, which the Worker runs. */
const ENTRY = '__omc_entry.mjs';

const stateSchema = z.object({ script: z.string() });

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
export function cloudflareProvider(env: OptInEnv): ArtifactProvider | undefined {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? '';
  const token = env.CLOUDFLARE_API_TOKEN?.trim() ?? '';
  if (accountId === '' || token === '') return undefined;
  const base = (env.OMC_ARTIFACT_CF_API?.trim() || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
  const cloudflare: Cloudflare = { accountId, base, token, api: cloudflareApi(token, `${base}/accounts/${accountId}`) };
  return {
    id: 'cloudflare',
    name: 'Cloudflare',
    capabilities: ['static', 'spa'],
    target: async () => `cloudflare:${accountId}`,
    publish: (request) => publishCloudflare(cloudflare, request),
    remove: async (receipt: ArtifactReceipt) => {
      const state = stateSchema.safeParse(receipt.state);
      if (!state.success) return;
      // Only the Worker: the account keeps the rest of what the artifact used.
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

/** The module the Worker runs when the artifact is static: every request goes to the assets. */
const STATIC_ENTRY = 'export default { fetch: (request, env) => env.ASSETS.fetch(request) };\n';

async function publishCloudflare(cloudflare: Cloudflare, request: ArtifactPublishRequest): Promise<ArtifactPublishResult> {
  const previous = stateSchema.safeParse(request.previous?.state);
  const script = previous.success ? previous.data.script : `omc-${request.id}`;
  const subdomain = (await cloudflare.api<{ subdomain: string }>('GET', '/workers/subdomain')).subdomain;
  const origin = `https://${script}.${subdomain}.workers.dev`;
  const jwt = await uploadAssets(cloudflare, script, request.files);
  const metadata = {
    main_module: ENTRY,
    compatibility_date: COMPATIBILITY_DATE,
    compatibility_flags: ['nodejs_compat'],
    bindings: [{ type: 'assets', name: 'ASSETS' }],
    // Secrets are set out of band with "wrangler secret put", so every upload keeps them.
    keep_bindings: ['secret_text', 'secret_key'],
    assets: { jwt, config: { not_found_handling: request.manifest.spa ? 'single-page-application' : 'none' } },
    observability: { enabled: true },
  };
  const form = new FormData();
  form.set('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.set(ENTRY, new File([STATIC_ENTRY], ENTRY, { type: 'application/javascript+module' }));
  await cloudflare.api('PUT', `/workers/scripts/${script}`, form);
  if (!previous.success) {
    await cloudflare.api('POST', `/workers/scripts/${script}/subdomain`, { enabled: true, previews_enabled: false });
  }
  const path = request.entry === 'index.html' ? '' : request.entry.split('/').map(encodeURIComponent).join('/');
  return {
    url: `${origin}/${path}`,
    objects: request.files.map((file) => file.path),
    state: { script },
  };
}
