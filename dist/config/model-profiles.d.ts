import type { ModelProfileConfig, PluginConfig, ProfilePermissionMode } from "../shared/types.js";
/** The permission modes a profile may set (ProfilePermissionMode). */
export declare const PROFILE_PERMISSION_MODES: readonly ProfilePermissionMode[];
/**
 * Checks one profile, selected by an ACP session, for the fields it sets there (permissionMode, role). Returns the
 * problem, naming the profile, or undefined when the profile passes. Profiles without these fields pass.
 * The config loader does not run this check: an unselected profile never blocks a load.
 */
export declare function modelProfileProblem(name: string, profile: unknown): string | undefined;
/**
 * Name of the model profile to apply. OMC_MODEL_PROFILE wins over
 * activeModelProfile from the merged config files (project over user).
 * Blank values count as unset. Returns undefined when no profile is selected.
 */
export declare function selectModelProfileName(config: Pick<PluginConfig, "activeModelProfile">, envName: string | undefined): string | undefined;
/**
 * The part of a profile that is layered over the base config. `main` is not
 * included: only the launcher reads it. Other keys are not part of a profile.
 */
export declare function pickModelProfileOverlay(profile: ModelProfileConfig): Partial<PluginConfig>;
/** Names of the profiles defined in the merged config, for messages. */
export declare function listModelProfileNames(config: Pick<PluginConfig, "modelProfiles">): string[];
