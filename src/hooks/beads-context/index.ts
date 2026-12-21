import { contextCollector } from '../../features/context-injector/index.js';
import { getOMCConfig, type OMCConfig } from '../../features/auto-update.js';
import { getBeadsContextConfig as toBeadsContextConfig, getBeadsInstructions } from './core.js';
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

/**
 * Injects the instructions of the configured task tool for a session. Returns false when nothing is injected.
 */
export function registerBeadsContext(sessionId: string): boolean {
  const config = getBeadsContextConfig();

  if (config.taskTool === 'builtin' || !config.injectInstructions) {
    return false;
  }

  // Validate taskTool is a known value
  if (!['beads', 'beads-rust'].includes(config.taskTool)) {
    // Unknown tool value - don't inject wrong instructions
    return false;
  }

  contextCollector.register(sessionId, {
    id: 'beads-instructions',
    source: 'beads',
    content: getBeadsInstructions(config.taskTool),
    priority: 'normal',
  });

  return true;
}

/**
 * Clear beads context for a session.
 */
export function clearBeadsContext(sessionId: string): void {
  contextCollector.removeEntry(sessionId, 'beads', 'beads-instructions');
}
