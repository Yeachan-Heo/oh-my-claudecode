/**
 * Agent card fetch and authenticated requests to a remote A2A agent.
 *
 * A 401 or 403 is retried up to two times, with the credential resolved again
 * each time (a `!command` runs again). The card is first fetched without
 * credentials, so a publicly readable card needs no secret.
 */
import type { A2aAgentEntry } from './registry.js';
/** A request that was refused before it left, with the reason code the caller reports. */
export declare class A2aRefusal extends Error {
    readonly code: 'cross_origin_redirect' | 'a2a_url_not_https';
    constructor(code: 'cross_origin_redirect' | 'a2a_url_not_https', message: string);
}
/** HTTPS, or plain HTTP only on the loopback interface. */
export declare function isAllowedEndpoint(url: URL): boolean;
/**
 * Send `init` to `url` with the agent's credential. Retries 401 and 403 with a
 * freshly resolved credential, at most MAX_AUTH_RETRIES times. Without an auth
 * block there is nothing to re-resolve, so the first 401/403 is final.
 * Throws when the final response is still 401 or 403; other statuses are
 * returned for the caller to check.
 */
export declare function fetchWithAuthRetry(agent: A2aAgentEntry, url: string, init: RequestInit, env?: NodeJS.ProcessEnv, followRedirects?: boolean): Promise<Response>;
/**
 * The agent card: the inline `agent_card_json` when given, otherwise the card at
 * `agent_card_url`. The URL is fetched without credentials first; only a 401 or
 * 403 on that fetch leads to a retry with the configured auth. A redirect is not
 * followed: the card is read from the URL in the entry, and a 3xx is an error.
 */
export declare function fetchAgentCard(agent: A2aAgentEntry, env?: NodeJS.ProcessEnv, options?: {
    withCredentials?: boolean;
}): Promise<unknown>;
