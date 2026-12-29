/**
 * CLI providers of the team runtime: the built-in list and the names of the
 * user-defined providers registered from `team.customProviders`.
 *
 * The config validator, the role router, the autopilot validator, the scaling
 * gate, the team CLI parser, the doctor probe and the autopilot execution
 * adapter all read provider names through this module.
 */
export declare const BUILTIN_AGENT_TYPES: readonly ["claude", "codex", "gemini", "grok", "cursor", "antigravity", "opencode", "blackbox", "openhands"];
export type BuiltinAgentType = typeof BUILTIN_AGENT_TYPES[number];
declare const customProviderNameBrand: unique symbol;
/** Name of a registered user-defined provider. Only `isCustomProviderName` narrows a string to it. */
export type CustomProviderName = string & {
    readonly [customProviderNameBrand]: true;
};
/** Replace the set of registered custom provider names. Called with the validated `team.customProviders` keys. */
export declare function setCustomProviderNames(names: readonly string[]): void;
/** Shape of a custom provider name. The validator of `team.customProviders` and the persisted-state checks share it. */
export declare const CUSTOM_PROVIDER_NAME_PATTERN: RegExp;
export declare function isBuiltinAgentType(name: unknown): name is BuiltinAgentType;
/**
 * True when `name` has the shape of a provider name: a built-in or a well-formed custom name.
 * Needs no registry, so a process that never loaded the config (bootstrap, or a read of state
 * written earlier) still accepts a custom provider. It does not narrow to CustomProviderName.
 */
export declare function isProviderName(name: unknown): boolean;
export declare function isCustomProviderName(name: unknown): name is CustomProviderName;
/** True when `name` names a provider the team runtime can launch: built-in or registered custom. */
export declare function isKnownProvider(name: unknown): name is BuiltinAgentType | CustomProviderName;
/** Every launchable provider name, built-in first, for error messages. */
export declare function listKnownProviders(): string[];
export {};
