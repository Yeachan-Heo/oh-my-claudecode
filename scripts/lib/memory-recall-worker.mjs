#!/usr/bin/env node

/**
 * Background worker of the recall hook (OMC_MEMORY_RECALL_DELIVERY=async). The prompt hook starts it detached and writes the
 * prompt to its stdin as one JSON object: { root, sessionId, prompt, runId }. It computes the answer of the prompt and settles
 * the session's handle, unless another prompt has taken the handle in the meantime. Errors end the worker without an answer.
 */

import { readStdin } from './stdin.mjs';
import { loadRecallBridge } from './recall-bridge.mjs';
import { loadEnvelope } from './context-text-loader.mjs';

async function main() {
  const request = JSON.parse(await readStdin(5000));
  if (typeof request?.root !== 'string' || typeof request?.runId !== 'string') return;
  const bridge = loadRecallBridge();
  if (!bridge) return;
  const envelopeText = await loadEnvelope();
  const envelope = (text) => (envelopeText ? envelopeText.untrustedEnvelopeAround(text, 'file-content') : text);
  await bridge.recallAsyncRun({
    cwd: request.root,
    sessionId: typeof request.sessionId === 'string' ? request.sessionId : 'unknown',
    prompt: typeof request.prompt === 'string' ? request.prompt : '',
    runId: request.runId,
    envelope,
  });
}

main().catch(() => {
  // The worker has no output: a failure leaves its handle unsettled, and the prompt hook answered already.
}).finally(() => process.exit(0));
