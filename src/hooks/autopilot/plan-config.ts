import { loadConfig } from "../../config/loader.js";
import type { PluginConfig } from "../../shared/types.js";

/**
 * Plan output settings for an autopilot prompt. A config the loader rejects must not stop the Stop hook: the reason
 * goes to stderr and the caller falls back to the default plan path.
 */
export function loadPlanOutputConfig(directory: string): PluginConfig | undefined {
  try {
    return loadConfig(directory);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[OMC] autopilot: plan output settings not applied, using the default plan path. ${reason}`);
    return undefined;
  }
}
