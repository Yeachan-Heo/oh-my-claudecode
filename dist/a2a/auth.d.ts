/**
 * Request credentials for a remote A2A agent. Secret values are resolved on
 * every call, so a `!command` or a gcloud token is fresh for each attempt.
 * A credential goes only to https or to loopback, and never into a header
 * value that contains a line break or NUL.
 */
import { type A2aAgentEntry } from './registry.js';
/**
 * Hosts that google-credentials may send an access token to. Any other host is refused before gcloud runs. *.run.app is not
 * on the list: Cloud Run is multi-tenant, so any account can register a host there and receive the user's token.
 */
export declare function isGoogleOwnedHost(hostname: string): boolean;
/**
 * Headers that authenticate one request to `url`. Returns an empty object when
 * the entry has no `auth` block. Throws (without a network request) when the
 * credential cannot be used for this URL.
 */
export declare function buildAuthHeaders(agent: A2aAgentEntry, url: string, env?: NodeJS.ProcessEnv, options?: {
    forceRefresh?: boolean;
}): Promise<Record<string, string>>;
