/**
 * `omc models discover [codex] [--json]`: asks the local codex app-server which models it lists and whether the
 * codex account is signed in, then compares the codex model that OMC would use. It sends no model request.
 *
 * Exit code 0 reports every outcome, including a missing CLI or a sign-in gap. Exit code 2 is a usage error.
 */
import type { PluginConfig } from '../../shared/types.js';
export declare const MODELS_USAGE = "Usage: omc models discover [codex] [--json]";
export declare function modelsCommand(args: string[]): Promise<number>;
/**
 * Warnings for `omc config --validate` when OMC_CODEX_DISCOVERY=1: the codex model is missing from the account's list,
 * or no list could be read. Warnings only; the config is not rejected.
 */
export declare function codexDiscoveryWarnings(cfg: PluginConfig): Promise<string[]>;
