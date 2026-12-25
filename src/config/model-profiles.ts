import type { ModelProfileConfig, PluginConfig, ProfilePermissionMode } from "../shared/types.js";

/** The permission modes a profile may set (ProfilePermissionMode). */
export const PROFILE_PERMISSION_MODES: readonly ProfilePermissionMode[] = ["default", "acceptEdits", "plan", "dontAsk"];

/**
 * Checks one profile, selected by an ACP session, for the fields it sets there (permissionMode, role). Returns the
 * problem, naming the profile, or undefined when the profile passes. Profiles without these fields pass.
 * The config loader does not run this check: an unselected profile never blocks a load.
 */
export function modelProfileProblem(name: string, profile: unknown): string | undefined {
  if (typeof profile !== "object" || profile === null || Array.isArray(profile)) {
    return `modelProfiles.${name} must be an object`;
  }
  const { permissionMode, role } = profile as ModelProfileConfig;
  if (permissionMode !== undefined && !PROFILE_PERMISSION_MODES.includes(permissionMode)) {
    return `modelProfiles.${name}.permissionMode must be one of ${PROFILE_PERMISSION_MODES.join(", ")} (got ${JSON.stringify(permissionMode)})`;
  }
  if (role !== undefined && (typeof role !== "string" || role.trim() === "")) {
    return `modelProfiles.${name}.role must be a non-empty agent name`;
  }
  return undefined;
}

/**
 * Name of the model profile to apply. OMC_MODEL_PROFILE wins over
 * activeModelProfile from the merged config files (project over user).
 * Blank values count as unset. Returns undefined when no profile is selected.
 */
export function selectModelProfileName(
  config: Pick<PluginConfig, "activeModelProfile">,
  envName: string | undefined,
): string | undefined {
  const fromEnv = envName?.trim();
  if (fromEnv) return fromEnv;
  const fromFile = config.activeModelProfile?.trim();
  return fromFile || undefined;
}

/**
 * The part of a profile that is layered over the base config. `main` is not
 * included: only the launcher reads it. Other keys are not part of a profile.
 */
export function pickModelProfileOverlay(profile: ModelProfileConfig): Partial<PluginConfig> {
  const overlay: Partial<PluginConfig> = {};
  if (profile.routing?.tierModels) {
    overlay.routing = { tierModels: profile.routing.tierModels };
  }
  if (profile.agents) {
    overlay.agents = profile.agents;
  }
  if (profile.team?.roleRouting) {
    overlay.team = { roleRouting: profile.team.roleRouting };
  }
  return overlay;
}

/** Names of the profiles defined in the merged config, for messages. */
export function listModelProfileNames(config: Pick<PluginConfig, "modelProfiles">): string[] {
  return Object.keys(config.modelProfiles ?? {});
}
