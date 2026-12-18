/**
 * Built-in CLI providers of the team runtime. This list is the single source
 * that the config validator, the role router, the autopilot validator, the
 * scaling gate, the team CLI parser and the doctor probe read.
 */
export const BUILTIN_AGENT_TYPES = [
  'claude',
  'codex',
  'gemini',
  'grok',
  'cursor',
  'antigravity',
] as const;

export type BuiltinAgentType = typeof BUILTIN_AGENT_TYPES[number];

export function isBuiltinAgentType(name: unknown): name is BuiltinAgentType {
  return typeof name === 'string' && (BUILTIN_AGENT_TYPES as readonly string[]).includes(name);
}

/** True when `name` names a provider the team runtime can launch. */
export function isKnownProvider(name: unknown): name is BuiltinAgentType {
  return isBuiltinAgentType(name);
}
