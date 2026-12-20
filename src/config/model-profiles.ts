import type { ModelProfileConfig, PluginConfig, ProfilePermissionMode } from "../shared/types.js";

/** The permission modes a profile may set (ProfilePermissionMode). */
export const PROFILE_PERMISSION_MODES: readonly ProfilePermissionMode[] = ["default", "acceptEdits", "plan", "dontAsk"];

/**
 * Checks the fields that a profile sets for an ACP session (permissionMode, role). Throws, naming the profile, when a
 * value is not allowed. Profiles without these fields pass.
 */
export function validateModelProfiles(profiles: Record<string, ModelProfileConfig> | undefined): void {
  for (const [name, profile] of Object.entries(profiles ?? {})) {
    if (profile.permissionMode !== undefined && !PROFILE_PERMISSION_MODES.includes(profile.permissionMode)) {
      throw new Error(
        `modelProfiles.${name}.permissionMode must be one of ${PROFILE_PERMISSION_MODES.join(", ")} (got ${JSON.stringify(profile.permissionMode)})`,
      );
    }
    if (profile.role !== undefined && (typeof profile.role !== "string" || profile.role.trim() === "")) {
      throw new Error(`modelProfiles.${name}.role must be a non-empty agent name`);
    }
  }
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
