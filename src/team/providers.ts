/**
 * CLI providers of the team runtime: the built-in list and the names of the
 * user-defined providers registered from `team.customProviders`.
 *
 * The config validator, the role router, the autopilot validator, the scaling
 * gate, the team CLI parser, the doctor probe and the autopilot execution
 * adapter all read provider names through this module.
 */

export const BUILTIN_AGENT_TYPES = [
  'claude',
  'codex',
  'gemini',
  'grok',
  'cursor',
  'antigravity',
  'opencode',
  'blackbox',
  'openhands',
] as const;

export type BuiltinAgentType = typeof BUILTIN_AGENT_TYPES[number];

declare const customProviderNameBrand: unique symbol;

/** Name of a registered user-defined provider. Only `isCustomProviderName` narrows a string to it. */
export type CustomProviderName = string & { readonly [customProviderNameBrand]: true };

const customProviderNames = new Set<string>();

/** Replace the set of registered custom provider names. Called with the validated `team.customProviders` keys. */
export function setCustomProviderNames(names: readonly string[]): void {
  customProviderNames.clear();
  for (const name of names) customProviderNames.add(name);
}

/** Shape of a custom provider name. The validator of `team.customProviders` and the persisted-state checks share it. */
export const CUSTOM_PROVIDER_NAME_PATTERN = /^[a-z][a-z0-9-]{0,30}$/;

export function isBuiltinAgentType(name: unknown): name is BuiltinAgentType {
  return typeof name === 'string' && (BUILTIN_AGENT_TYPES as readonly string[]).includes(name);
}

/**
 * True when `name` has the shape of a provider name: a built-in or a well-formed custom name.
 * Needs no registry, so a process that never loaded the config (bootstrap, or a read of state
 * written earlier) still accepts a custom provider. It does not narrow to CustomProviderName.
 */
export function isProviderName(name: unknown): boolean {
  return isBuiltinAgentType(name)
    || (typeof name === 'string' && CUSTOM_PROVIDER_NAME_PATTERN.test(name));
}

export function isCustomProviderName(name: unknown): name is CustomProviderName {
  return typeof name === 'string' && customProviderNames.has(name);
}

/** True when `name` names a provider the team runtime can launch: built-in or registered custom. */
export function isKnownProvider(name: unknown): name is BuiltinAgentType | CustomProviderName {
  return isBuiltinAgentType(name) || isCustomProviderName(name);
}

/** Every launchable provider name, built-in first, for error messages. */
export function listKnownProviders(): string[] {
  return [...BUILTIN_AGENT_TYPES, ...customProviderNames];
}
