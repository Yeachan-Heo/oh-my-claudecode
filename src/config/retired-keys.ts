/**
 * Retired settings: each one changes nothing, so the config loader, the CLI and scripts/session-start.mjs name it
 * together with its replacement and with what that replacement does not do.
 *
 * One table. scripts/session-start.mjs imports retiredKeyNotice from dist/config/retired-keys.js.
 * Only the raw user and project config files and the environment are checked, never defaults.
 * An entry is listed only when nothing reads it; a setting that still works does not belong here.
 */

export interface RetiredKey {
  /** Dotted config paths (`routing.defaultTier`) or environment variables (`OMC_ROUTING_DEFAULT_TIER`). */
  readonly names: readonly string[];
  /** Which set values count. Absent: any non-empty value counts. Gets the raw value: a JSON value in a file, a string in the environment. */
  readonly when?: (value: unknown) => boolean;
  /** What to use instead. */
  readonly replacement: string;
  /** What the replacement does not do. A plugin-only replacement says so here. */
  readonly notReplaced: string;
}

export interface RetiredKeySources {
  readonly user?: unknown;
  readonly project?: unknown;
  readonly env: Readonly<Record<string, string | undefined>>;
}

// A switch counts as on only when it is true (a JSON boolean or the string "true", as the loader reads the variable).
// Every other set value is named.
const notTrue = (value: unknown): boolean => value !== true && value !== "true";

export const RETIRED_KEYS: readonly RetiredKey[] = [
  {
    names: [
      "startupCodebaseMap.enabled",
      "startupCodebaseMap.maxFiles",
      "startupCodebaseMap.maxDepth",
      "startupCodebaseMap.skipSymlinks",
    ],
    replacement: "OMC_WORKSPACE_TREE=1 or OMC_REPO_MAP_START=1",
    notReplaced: "It has no maxFiles, maxDepth or package.json data. Only the plugin applies these switches; standalone installs do not.",
  },
  {
    names: ["routing.enabled", "OMC_ROUTING_ENABLED"],
    replacement: "agents.<name>.model for one agent (plugin only, and not while routing.forceInherit is on)",
    notReplaced:
      "No single switch turns routing off: routing.enabled is not read. routing.forceInherit does not give agents the session model in the plugin: the hook sets no model, refuses some Agent calls that pass a model parameter, and Claude Code then uses each agent's own model field. The hook reads it from OMC_ROUTING_FORCE_INHERIT or .omc-config.json, not omc.jsonc. omc serve and ACP agents do use the session model.",
  },
  {
    names: [
      "routing.defaultTier",
      "routing.escalationEnabled",
      "routing.maxEscalations",
      "routing.agentOverrides",
      "routing.escalationKeywords",
      "routing.simplificationKeywords",
      "OMC_ROUTING_DEFAULT_TIER",
      "OMC_ESCALATION_ENABLED",
    ],
    replacement: "agents.<name>.model",
    notReplaced: "No keywords raise or lower the tier. Only the plugin applies agents.<name>.model; standalone installs do not.",
  },
  {
    names: [
      "delegationRouting.defaultProvider",
      "delegationRouting.enabled",
      "delegationRouting.roles",
      "OMC_DELEGATION_ROUTING_ENABLED",
      "OMC_DELEGATION_ROUTING_DEFAULT_PROVIDER",
    ],
    replacement: "/team with team.roleRouting for Codex or Gemini CLI workers, and agents.<name>.model for a route to Claude",
    notReplaced:
      "Ordinary Agent calls are not routed; Codex and Gemini routes already fell back to Claude Task. Only the plugin applies agents.<name>.model.",
  },
  {
    names: ["externalModels.rolePreferences", "externalModels.taskPreferences"],
    replacement: "team.roleRouting",
    notReplaced: "It works only in /team and picks by role, not by task type.",
  },
  {
    names: ["features.parallelExecution", "OMC_PARALLEL_EXECUTION"],
    when: notTrue,
    replacement: "permissions.maxBackgroundTasks",
    notReplaced: "It does not limit parallel agents in the foreground. Only the plugin applies it; standalone installs do not.",
  },
];

function valueAt(source: unknown, path: string): unknown {
  let current = source;
  for (const part of path.split(".")) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function isSet(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

function nameInUse(name: string, entry: RetiredKey, sources: RetiredKeySources): boolean {
  const counts = (value: unknown) => isSet(value) && (entry.when === undefined || entry.when(value));
  if (name.includes(".")) {
    return [sources.user, sources.project].some((file) => counts(valueAt(file, name)));
  }
  return counts(sources.env[name]);
}

/**
 * One line naming each retired setting that is set, with its replacement, or null when none is set.
 * A name set in both files and in the environment is listed once. Values are never printed.
 */
export function retiredKeyNotice(sources: RetiredKeySources): string | null {
  const parts: string[] = [];
  for (const entry of RETIRED_KEYS) {
    const names = entry.names.filter((name) => nameInUse(name, entry, sources));
    if (names.length > 0) parts.push(`${names.join(", ")}: use ${entry.replacement}. ${entry.notReplaced}`);
  }
  if (parts.length === 0) return null;
  return `[OMC] Retired settings in use (no effect): ${parts.join(" | ")}`;
}
