import type { PluginConfig, ProfilePermissionMode } from '../../shared/types.js';
export interface SessionProfile {
    /** Model of the session: the profile's `main`. */
    readonly model?: string;
    readonly permissionMode?: ProfilePermissionMode;
    /** Prompt of the role agent, added to the system prompt of the session. */
    readonly rolePrompt?: string;
}
export declare function resolveSessionProfile(config: PluginConfig, name: string): SessionProfile;
