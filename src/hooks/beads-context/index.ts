import { getOMCConfig, type OMCConfig } from '../../features/auto-update.js';
import { getBeadsContextConfig as toBeadsContextConfig } from './core.js';
import type { BeadsContextConfig } from './types.js';

export { getBeadsInstructions, buildBeadsContext } from './core.js';
export { BEADS_INSTRUCTIONS, BEADS_RUST_INSTRUCTIONS } from './constants.js';
export type { TaskTool, BeadsContextConfig, BeadsPrimeResult } from './types.js';

/**
 * Beads context config from omc-config.json (or from the given parsed config).
 */
export function getBeadsContextConfig(omcConfig: Partial<OMCConfig> = getOMCConfig()): BeadsContextConfig {
  return toBeadsContextConfig(omcConfig);
}
