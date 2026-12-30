import type { WatchEmit } from './git.js';
/** Polling interval of the deploy-drift observer. */
export declare const DEPLOY_DRIFT_POLL_MS: number;
/**
 * drift: the registered plugin and the checkout differ. in-sync: same version and
 * commit. unknown: the registry or the checkout does not say enough; nothing is reported for it.
 */
export type DriftState = 'in-sync' | 'drift' | 'unknown';
interface VersionInfo {
    version: string | null;
    commit: string | null;
}
export interface DriftReport {
    state: DriftState;
    /** Identity of this pair of versions and commits; the event id is derived from it. */
    pair: string;
    /** The plugin as the installed-plugins registry records it. */
    registered: VersionInfo;
    checkout: VersionInfo;
}
/** The installed-plugins registry the plugin manager keeps; it names the version and git commit of each plugin. */
export declare function installedPluginsFile(): string;
/** Compares the registered plugin with a checkout. Reads only; never changes either. */
export declare function checkDeployDrift(checkout: string, registry?: string): Promise<DriftReport>;
/** One check: a drift is reported once per pair of versions and commits. */
export declare function observeDeployDrift(checkout: string, emit: WatchEmit, registry?: string): Promise<void>;
export {};
