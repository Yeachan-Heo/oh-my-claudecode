/**
 * Lists the models that the local `codex app-server` advertises, and whether the codex account is signed in.
 *
 * Protocol: stdio, one JSON object per line. Requests carry an `id`; the answer repeats it. The client sends
 * `initialize`, then the `initialized` notification, then `account/read` and `model/list` (paged by `nextCursor`).
 * Protocol shape ported from openclaw (MIT): extensions/codex/src/app-server/models.ts and
 * docs/plugins/codex-harness-reference/model-discovery.md.
 *
 * A list shows the models the runtime advertises, not the models this account may use, so every result carries
 * `entitlement: 'unverified'`. The process is always stopped before the result is returned.
 */
import type { ExternalModelsDefaults } from '../shared/types.js';
export type CodexDiscoveryReason = 'not_installed' | 'unauthorized' | 'timeout' | 'error';
export interface CodexModelEntry {
    /** The model slug that `model/list` reports (`model`, or `id` when `model` is empty). */
    id: string;
    /** Set only on the offline default, when codex could not be asked. It is not a model codex reported. */
    hint?: true;
}
export interface CodexModelDiscovery {
    models: CodexModelEntry[];
    /** A list does not prove that the account may use a model. Always `unverified`. */
    entitlement: 'unverified';
    /** Why no list was obtained. Absent when `models` comes from the app-server. */
    reason?: CodexDiscoveryReason;
    message?: string;
}
export interface CodexDiscoveryOptions {
    /** Program started with the `app-server` argument. Default: `codex` from PATH. */
    binary?: string;
    /** Overrides OMC_CODEX_DISCOVERY_TIMEOUT_MS. */
    timeoutMs?: number;
}
/** The time limit for one discovery, from OMC_CODEX_DISCOVERY_TIMEOUT_MS (milliseconds, positive integer). */
export declare function codexDiscoveryTimeoutMs(): number;
/** Asks the codex app-server for its models and the account state. Resolves on every outcome; never rejects. */
export declare function discoverCodexModels(options?: CodexDiscoveryOptions): Promise<CodexModelDiscovery>;
/** The codex model used when no role names one: the configured or environment default, else the built-in default. */
export declare function codexDefaultModel(defaults?: ExternalModelsDefaults): string;
/** True when the list names `model`. Null when no list was obtained (the result has a reason). */
export declare function codexModelListed(discovery: CodexModelDiscovery, model: string): boolean | null;
