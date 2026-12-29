/**
 * Provider credentials of the ACP adapters. The key variable of a provider comes from the secrets store (the store of the
 * secrets group, OMC_ENABLE_TOOLS=secrets) under a name equal to the variable. It is added to the environment of that
 * provider's built-in adapter only, and only for an `env` entry: a protected secret goes through the egress proxy and never
 * becomes an environment variable. An adapter whose command comes from the project's config gets no key, and no key is added
 * while a login file of the provider is present.
 *
 * loginReport lists the login files of the adapters for `omc acp doctor`.
 */
import type { AcpAgentSpec } from './config.js';
/** The variables of each provider's key, by agent alias. The container variants are not used by host adapters. */
export declare const PROVIDER_CREDENTIAL_VARS: Readonly<Record<string, readonly string[]>>;
/** The login file of each provider, relative to the home directory. */
export declare const PROVIDER_LOGIN_FILES: Readonly<Record<string, string>>;
export interface StoreEntry {
    name: string;
    kind: string;
    /** Absent for a 1Password item: the store keeps only its reference. */
    value?: string;
}
/** The store's `env` values that name this provider's key variables. A protected entry is never returned. */
export declare function providerCredentialEnv(alias: string, entries: readonly StoreEntry[]): Record<string, string>;
/** Whether the login file of this provider exists under home. An alias with no login file has none. */
export declare function hasLogin(alias: string, home: string): boolean;
/**
 * This provider's key from the store, for a built-in adapter only. Nothing when the spec is not the built-in one (a project entry),
 * the secrets group is off, a login of this provider is present, or the store cannot be read. The home is the adapter's own HOME.
 */
export declare function storedProviderCredentials(alias: string, spec: AcpAgentSpec, env?: NodeJS.ProcessEnv): Record<string, string>;
/** The doctor lines for the login of one provider: nothing when no login file exists. */
export declare function loginReport(options: {
    alias: string;
    home?: string;
}): string[];
