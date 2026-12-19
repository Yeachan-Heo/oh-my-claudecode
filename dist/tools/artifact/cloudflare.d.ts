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
import type { ArtifactProvider } from './core.js';
/** The provider, or undefined without CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN. */
export declare function cloudflareProvider(env: NodeJS.ProcessEnv): ArtifactProvider | undefined;
