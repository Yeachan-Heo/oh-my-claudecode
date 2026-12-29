export type LocalStatus = 'pending' | 'in_progress' | 'completed' | 'abandoned';
/** The Azure DevOps state of each local status that is sent to the service. abandoned tasks are not sent. */
export type StateMap = Record<'pending' | 'in_progress' | 'completed', string>;
export interface AdoConnection {
    /** The base URL without a trailing slash: https://dev.azure.com/<org>, or the URL of an on-premises server. */
    baseUrl: string;
    pat: string;
    stateMap: StateMap;
    /** Syncs between two reconciliation scans (ado.reconcile_interval in the token file; default 10). */
    reconcileInterval: number;
}
export type Resolved<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    reason: string;
};
export declare const DEFAULT_STATE_MAP: StateMap;
export declare const DEFAULT_RECONCILE_INTERVAL = 10;
/** The path of the token file: ~/.omc/ado.json under the home directory the environment names (HOME), else the user's home. */
export declare function adoConfigPath(env: NodeJS.ProcessEnv): string;
/**
 * The base URL: AZURE_DEVOPS_URL, else the cloud address of AZURE_DEVOPS_ORG. Plain http is allowed for loopback addresses only. An address
 * with a login or a password is refused, and the refusal does not repeat it: status prints the URL, and the credential would reach the output.
 */
export declare function resolveBaseUrl(env: NodeJS.ProcessEnv): Resolved<string>;
/** The token: AZURE_DEVOPS_PAT, else the `pat` key of the token file. */
export declare function resolveToken(env: NodeJS.ProcessEnv): Resolved<string>;
/** The connection the commands use: the URL, the token, the state map and the reconciliation interval. */
export declare function resolveConnection(env: NodeJS.ProcessEnv): Resolved<AdoConnection>;
/**
 * The projects of the sync, the first one primary: AZURE_DEVOPS_PROJECTS (comma separated) wins over AZURE_DEVOPS_PROJECT.
 */
export declare function resolveProjects(env: NodeJS.ProcessEnv): Resolved<string[]>;
