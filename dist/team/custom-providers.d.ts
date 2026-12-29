/**
 * User-defined CLI providers from `team.customProviders`.
 *
 * An entry names a CLI binary and how to launch it. The team runtime treats it
 * like a built-in provider: the same launch, probe and routing paths apply.
 */
import type { TeamCustomProviderConfig } from '../shared/types.js';
import type { CliAgentContract } from './model-contract.js';
/**
 * Replace the registry with validated entries. Each entry becomes a contract
 * that `getContract` resolves and that the provider names in routing accept.
 */
export declare function installCustomProviders(entries: Record<string, TeamCustomProviderConfig>): void;
/** Contract of a registered custom provider, or undefined for any other name. */
export declare function getCustomProviderContract(name: string): CliAgentContract | undefined;
/** sha256 of the registered entry of a custom provider, or undefined for any other name. */
export declare function customProviderFingerprint(name: string): string | undefined;
/** True when the registered custom provider names its effort flag, so it takes a reasoning effort. */
export declare function customProviderAcceptsEffort(name: string): boolean;
/**
 * Register the `team.customProviders` section of a loaded config. Behind the
 * switch `OMC_TEAM_CUSTOM_PROVIDERS=1` (default off): without it the section is
 * ignored, not validated, and one warning says so.
 */
export declare function registerCustomProviders(raw: unknown, env?: NodeJS.ProcessEnv): void;
/**
 * Validate the raw `team.customProviders` section. Throws a descriptive error
 * naming the offending provider and field. Returns an empty registry when the
 * section is absent.
 */
export declare function validateCustomProviders(raw: unknown): Record<string, TeamCustomProviderConfig>;
