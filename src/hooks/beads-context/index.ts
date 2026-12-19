import { getOMCConfig, type OMCConfig } from '../../features/auto-update.js';
import { BEADS_INSTRUCTIONS, BEADS_RUST_INSTRUCTIONS } from './constants.js';
import type { TaskTool, BeadsContextConfig, BeadsPrimeResult } from './types.js';

export type { TaskTool, BeadsContextConfig, BeadsPrimeResult } from './types.js';
export { BEADS_INSTRUCTIONS, BEADS_RUST_INSTRUCTIONS } from './constants.js';

/**
 * Instructions map for each task tool variant.
 */
const INSTRUCTIONS_MAP: Record<Exclude<TaskTool, 'builtin'>, string> = {
  'beads': BEADS_INSTRUCTIONS,
  'beads-rust': BEADS_RUST_INSTRUCTIONS,
};

/**
 * Get beads instructions for the given tool variant.
 */
export function getBeadsInstructions(tool: Exclude<TaskTool, 'builtin'>): string {
  const instructions = INSTRUCTIONS_MAP[tool];
  if (!instructions) {
    throw new Error(`Unknown task tool: ${tool}`);
  }
  return instructions;
}

/**
 * Beads context config from omc-config.json (or from the given parsed config).
 */
export function getBeadsContextConfig(omcConfig: Partial<OMCConfig> = getOMCConfig()): BeadsContextConfig {
  return {
    taskTool: omcConfig.taskTool ?? 'builtin',
    injectInstructions: omcConfig.taskToolConfig?.injectInstructions ?? true,
    useMcp: omcConfig.taskToolConfig?.useMcp ?? false,
  };
}

/**
 * Text injected at SessionStart for the configured task tool, or null when nothing is injected.
 * `runPrime` runs only for taskTool beads. A failed prime gives the static instructions and the reason.
 */
export function buildBeadsContext(config: BeadsContextConfig, runPrime: () => BeadsPrimeResult): string | null {
  if (config.taskTool === 'builtin' || !config.injectInstructions) return null;
  if (config.taskTool === 'beads-rust') return getBeadsInstructions('beads-rust');
  if (config.taskTool !== 'beads') return null;
  const prime = runPrime();
  if (prime.ok) return prime.context;
  return `${getBeadsInstructions('beads')}\n\nbd unavailable: ${prime.reason}`;
}
