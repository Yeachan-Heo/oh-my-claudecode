import { type OMCConfig } from '../../features/auto-update.js';
import type { BeadsContextConfig } from './types.js';
export { getBeadsInstructions, buildBeadsContext } from './core.js';
export { BEADS_INSTRUCTIONS, BEADS_RUST_INSTRUCTIONS } from './constants.js';
export type { TaskTool, BeadsContextConfig, BeadsPrimeResult } from './types.js';
/**
 * Beads context config from omc-config.json (or from the given parsed config).
 */
export declare function getBeadsContextConfig(omcConfig?: Partial<OMCConfig>): BeadsContextConfig;
/**
 * Register beads context for a session. Returns false when no instructions are injected.
 */
export declare function registerBeadsContext(sessionId: string): boolean;
/**
 * Clear beads context for a session.
 */
export declare function clearBeadsContext(sessionId: string): void;
