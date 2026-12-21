#!/usr/bin/env node
/* global process */

/**
 * Background worker of the recall hook (OMC_MEMORY_RECALL_DELIVERY=async). The prompt hook starts it detached and writes the
 * prompt to its stdin as one JSON object: { root, sessionId, prompt, runId }. It computes the answer of the prompt and settles
 * the session's handle, unless another prompt has taken the handle in the meantime. Errors end the worker without an answer.
 *
 * The model of OMC_MEMORY_SELECTOR=model is the claude child of the provider (no tools, no settings, no session written),
 * started with the same launcher as the other one-shot calls. Its answer is read by the bridge, which checks the identifiers.
 */

import { createRequire } from 'module';
import { readStdin } from './stdin.mjs';
import { loadRecallBridge } from './recall-bridge.mjs';
import { loadEnvelope } from './context-text-loader.mjs';
import { hardenWindowsExeSearch } from './windows-search.mjs';

hardenWindowsExeSearch();

const require = createRequire(import.meta.url);
const { runClaudeChild } = require('../provider/lib/claude-child.cjs');

const SELECTOR_MODEL = 'haiku';
const SELECTOR_TIMEOUT_MS = 30_000;
const SELECTOR_ROLE = 'You select stored notes that answer a question. Reply only with the JSON object that the schema asks for.';
const SELECTOR_SCHEMA = {
  type: 'object',
  properties: { ids: { type: 'array', items: { type: 'string' } } },
  required: ['ids'],
};

// The text of the answer, or null: a failed call, a timeout, an error answer, or no text.
function answerText(result) {
  if (!result || result.error || result.timedOut || result.code !== 0) return null;
  const last = String(result.stdout || '').trim().split('\n').pop() ?? '';
  let parsed;
  try {
    parsed = JSON.parse(last);
  } catch {
    return null;
  }
  if (!parsed || parsed.is_error) return null;
  if (parsed.structured_output && typeof parsed.structured_output === 'object') return JSON.stringify(parsed.structured_output);
  return typeof parsed.result === 'string' && parsed.result.trim() !== '' ? parsed.result : null;
}

async function runModel(prompt) {
  const result = await runClaudeChild({
    env: process.env,
    role: SELECTOR_ROLE,
    model: SELECTOR_MODEL,
    prompt,
    timeoutMs: SELECTOR_TIMEOUT_MS,
    maxTurns: 1,
    jsonSchema: SELECTOR_SCHEMA,
  });
  return answerText(result);
}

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
    runModel,
  });
}

main().catch(() => {
  // The worker has no output: a failure leaves its handle unsettled, and the prompt hook answered already.
}).finally(() => process.exit(0));
