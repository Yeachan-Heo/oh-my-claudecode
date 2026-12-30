import type { PluginConfig } from "../../shared/types.js";
/**
 * Plan output settings for an autopilot prompt. A config the loader rejects must not stop the Stop hook: the reason
 * goes to stderr and the caller falls back to the default plan path.
 */
export declare function loadPlanOutputConfig(directory: string): PluginConfig | undefined;
