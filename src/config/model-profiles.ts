import type { ModelProfileConfig, PluginConfig } from "../shared/types.js";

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
