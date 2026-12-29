/**
 * `omc doctor providers`: one health table for the providers OMC can drive: the /team CLI providers,
 * the profiles of providers.jsonc, the copilot CLI when OMC_COPILOT_CLI=1 and Jev when it is enabled.
 *
 * Only an explicit call runs it. It reads files, runs each provider CLI with `--version`, and runs
 * `claude auth status` (3 s limit, its output is not printed). With OMC_CODEX_DISCOVERY=1 it asks the codex
 * app-server for its model list and account state (3 s limit; no model call; see codex-model-discovery).
 * It sends no model request.
 * It never reads a key value: a profile shows only which key source it names. The table exits 0
 * whatever it finds; a config that cannot be loaded exits 1, as `omc doctor team-routing` does.
 */
export type ProviderStatus = 'ok' | 'missing' | 'below_floor' | 'blocked';
export interface ProviderRow {
    provider: string;
    kind: 'cli' | 'profile' | 'copilot' | 'jev';
    status: ProviderStatus;
    auth: string;
    model: string;
    cost: 'included' | 'paid' | 'unknown';
    version: string;
    gateway?: 'running' | 'stopped';
    /**
     * codex only, set when OMC_CODEX_DISCOVERY=1: whether the row's model is in the account's list. Null when no list
     * was obtained; absent when codex was not asked.
     */
    modelListed?: boolean | null;
}
/** A repair line. Lower rank is shown first: login, then version floor, then a missing optional CLI. */
export interface Fix {
    rank: number;
    text: string;
}
/** True when `version` (any text holding x.y[.z]) is below `floor` (x.y.z). Unreadable text is never below. */
export declare function versionBelow(version: string, floor: string): boolean;
/** Repair lines in rank order, at most MAX_FIXES. */
export declare function rankFixes(fixes: Fix[]): string[];
export declare function doctorProvidersCommand(options: {
    json?: boolean;
}): Promise<number>;
