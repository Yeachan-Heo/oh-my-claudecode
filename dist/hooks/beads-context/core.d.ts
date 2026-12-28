import type { OMCConfig } from '../../features/auto-update.js';
import type { TaskTool, BeadsContextConfig, BeadsPrimeResult } from './types.js';
/**
 * Get beads instructions for the given tool variant.
 */
export declare function getBeadsInstructions(tool: Exclude<TaskTool, 'builtin'>): string;
/**
 * Beads context config from a parsed omc-config.json.
 */
export declare function getBeadsContextConfig(omcConfig: Partial<OMCConfig>): BeadsContextConfig;
/**
 * Text injected at SessionStart for the configured task tool, or null when nothing is injected.
 * `runPrime` runs only for taskTool beads. A failed prime gives the static instructions and the reason.
 */
export declare function buildBeadsContext(config: BeadsContextConfig, runPrime: () => BeadsPrimeResult): string | null;
