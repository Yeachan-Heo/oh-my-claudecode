/* global console, process */
/**
 * Loader of the memory recall bridge bundle (dist/hooks/memory-recall-bridge.cjs, built by scripts/build-memory-recall-bridge.mjs)
 * for the hook scripts that need it. Returns null when the bundle is missing: the hook then does nothing new.
 */

import { createRequire } from 'module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnvelope } from './context-text-loader.mjs';

const RECALL_BRIDGE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'hooks', 'memory-recall-bridge.cjs');

export function loadRecallBridge() {
  try {
    const require = createRequire(import.meta.url);
    return require(RECALL_BRIDGE);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? `${error.code}: ` : '';
    console.error(`[omc memory-recall] dist/ unavailable: ${code}${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * The items of the background recall worker for a session, once, for PostToolUse, framed as untrusted data. Null unless async
 * delivery is on and the worker settled with items that were not delivered yet.
 */
export async function takePendingRecall(root, sessionId) {
  if (String(process.env.OMC_MEMORY_RECALL_DELIVERY ?? '').trim().toLowerCase() !== 'async') return null;
  const bridge = loadRecallBridge();
  if (!bridge) return null;
  const text = bridge.recallAsyncDeliver({ cwd: root, sessionId });
  if (!text) return null;
  const envelopeText = await loadEnvelope();
  return envelopeText ? envelopeText.untrustedEnvelopeAround(text, 'file-content') : text;
}
