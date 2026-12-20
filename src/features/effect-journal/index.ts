/**
 * Effect journal feature barrel: one locked record per protected effect key.
 */
export {
  beginEffect,
  effectRecordPath,
  findEffectRecordsByKey,
  isTerminalState,
  readEffectRecord,
  sha256Hex,
  transitionEffect,
} from './journal.js';
export type {
  BeginResult,
  EffectDecision,
  EffectReceipt,
  EffectRecord,
  EffectState,
  TransitionResult,
} from './types.js';