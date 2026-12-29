/**
 * The gh environment of a github_view read under the configured identity, and the key that names its view in the view
 * cache. Without a profile the reads keep the caller's login. An app-installation profile mints its token only when the
 * view is fetched, so a stored view costs no token.
 */
import { type ViewCredential } from '../lib/github-view-auth.js';
export interface ReadIdentity {
    /** Whose credentials fetch the view (the cache key and the bound gh credential); undefined turns the view cache off. */
    auth: () => Promise<{
        key: string;
        credential?: ViewCredential;
    } | undefined>;
    /** The environment for a gh fetch. An app profile mints its installation token here, once per fetch. */
    env: () => Promise<NodeJS.ProcessEnv>;
}
/**
 * The read identity for `repo`. Throws when a configured profile is invalid, its token is not set, or `repo` names a host
 * other than the profile's: the profile's token is never sent to another host.
 */
export declare function readIdentity(repo: string, cwd?: string): ReadIdentity;
