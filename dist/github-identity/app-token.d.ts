/**
 * The installation token of a GitHub App, for the reads of an app-installation profile. The app signs a short JWT with its
 * private key (RS256, node:crypto), asks the API for a token that names one repository and the configured permissions,
 * and checks the reply before the token is used. Nothing stores the token: each fetch mints a new one.
 */
export interface MintOptions {
    appId: number;
    installationId: number;
    /** owner/name. The token names only this repository. */
    repo: string;
    permissions: Record<string, 'read' | 'write'>;
    privateKeyPem: string;
    apiBaseUrl?: string;
    /** The clock in seconds; the current time by default. */
    nowSec?: number;
    /** The fetch of the reply; the global fetch by default. */
    fetchImpl?: typeof fetch;
}
/** A JWT that identifies the app, valid for ten minutes at most, signed with RS256. */
export declare function createAppJwt(appId: number, privateKeyPem: string, nowSec: number): string;
/** Mints an installation token for one repository. A refused request reports its status, never the reply body. */
export declare function mintInstallationToken(options: MintOptions): Promise<string>;
