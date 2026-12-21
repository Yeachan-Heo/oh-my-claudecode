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
import type { ArtifactProvider } from './core.js';
/** The provider, or undefined when VERCEL_TOKEN is not set. The token is sent only as a bearer header. */
export declare function vercelProvider(env: NodeJS.ProcessEnv): ArtifactProvider | undefined;
