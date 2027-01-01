#!/usr/bin/env node

/**
 * Memory recall hook (OMC_MEMORY_RECALL=on|shadow, or OMC_MEMORY=1 while OMC_MEMORY_RECALL is unset; default off).
 *   UserPromptSubmit  injects the approved memory that answers a question about the past, framed as untrusted data when OMC_UNTRUSTED_ENVELOPE is on.
 *   PreCompact        prints the list of items injected in this session, as instructions for the summary, and the save reminder (OMC_MEMORY=1).
 *   PostCompact       clears the dedupe state, so the next turn may inject the items again (with the switch on or shadow).
 *
 * Runs the bridge bundle dist/hooks/memory-recall-bridge.cjs. Without it, or on any error, a prompt turn answers
 * continue without injection and reports on stderr. The bridge is built by scripts/build-memory-recall-bridge.mjs.
 */

import { createRequire } from 'module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStdin } from './lib/stdin.mjs';
import { isOffRecordEgress } from './lib/off-record-gate.mjs';
import { loadEnvelope } from './lib/context-text-loader.mjs';
import { loadRecallBridge } from './lib/recall-bridge.mjs';
import { loadSecretLiterals } from './lib/secret-literals.mjs';
import { stripPrivate } from './lib/private-tags.mjs';

const { memorySwitch } = createRequire(import.meta.url)('./lib/memory-switch.cjs');

const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map(token => token.trim());
const isDisabled = process.env.DISABLE_OMC === '1' ||
  process.env.DISABLE_OMC === 'true' ||
  skipHooks.includes('memory-recall') ||
  Boolean(process.env.OMC_TEAM_WORKER);

// The recall switch: on or shadow runs the recall; off (the default) returns before the bridge is loaded.
const recallOn = memorySwitch('recall', process.env) !== 'off';

const SILENT = JSON.stringify({ continue: true, suppressOutput: true });
const UTILITY_BRIDGE = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'hooks', 'memory-utility-bridge.cjs');

const WORKER_SCRIPT = fileURLToPath(new URL('./lib/memory-recall-worker.mjs', import.meta.url));

// The utility bundle records owner corrections of the items injected in this session (OMC_MEMORY_UTILITY=1).
function loadUtilityBridge() {
  try {
    const require = createRequire(import.meta.url);
    return require(UTILITY_BRIDGE);
  } catch {
    return null;
  }
}

async function readPayload() {
  const input = await readStdin();
  try {
    return input.trim() ? JSON.parse(input) : {};
  } catch {
    return {}; // A payload that is not JSON is treated as empty.
  }
}

function targetOf(data) {
  const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
  const payloadId = typeof data.session_id === 'string' ? data.session_id.trim() : '';
  const sessionId = payloadId || process.env.OMC_SESSION_ID?.trim() || 'unknown';
  return { cwd, sessionId };
}

// The text as the model reads it: framed as untrusted data.
async function frame(text) {
  const envelope = await loadEnvelope();
  return envelope ? envelope.untrustedEnvelopeAround(text, 'file-content') : text;
}

// Async delivery (OMC_MEMORY_RECALL_DELIVERY=async): the synchronous part always answers now. The worker's items join it when the
// worker settles within the wait; otherwise they come at the next PostToolUse.
async function promptContext(bridge, target) {
  if (!bridge.recallAsyncOn(process.env)) {
    const text = await bridge.recallForPrompt(target);
    return text ? frame(text) : null;
  }
  // A prompt the recall does not serve (a slash command, a host message, the no-recall line) starts no worker and delivers nothing.
  if (!bridge.recallEligible(target.prompt, process.env)) {
    bridge.recallAsyncCancel(target);
    return null;
  }
  const runId = bridge.recallAsyncStart({ ...target, workerScript: WORKER_SCRIPT, env: process.env });
  const [fast, settled] = await Promise.all([
    bridge.recallDeterministic(target),
    bridge.recallAsyncWait({ ...target, runId, waitMs: bridge.recallWaitMs(process.env) }),
  ]);
  const delivered = settled.ready ? bridge.recallAsyncDeliver(target) : null;
  const text = [fast, delivered].filter(Boolean).join('\n\n');
  return text ? frame(text) : null;
}

async function promptTurn(bridge, data) {
  const { cwd, sessionId } = targetOf(data);
  // A stored secret store that cannot be read: the prompt goes nowhere (judge, reranker, external source) and nothing is recorded.
  const secrets = loadSecretLiterals();
  if (secrets.notice) {
    console.error(secrets.notice);
    return console.log(SILENT);
  }
  // The query may leave the process (judge, reranker, embedding endpoint, external source): sanitizeQuery in the bridge
  // masks the stored secret values, the credential patterns and the private key blocks before truncation. With
  // OMC_PRIVATE_TAGS=1 its private tag blocks are removed first.
  const promptText = typeof data.prompt === 'string' ? data.prompt : '';
  const prompt = process.env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(promptText) : promptText;
  if (!prompt.trim()) return console.log(SILENT);
  // The worker of async delivery answers nothing: no recursion.
  if (bridge.recallWorkerGuard(process.env)) return console.log(SILENT);
  // Off-record: nothing of this turn leaves the process, the search and the judge included.
  if (await isOffRecordEgress({ directory: cwd, sessionId, prompt })) return console.log(SILENT);
  // A remember request in the prompt makes its mark, the approval of the next save in this session (OMC_MEMORY=1 only).
  bridge.recordRememberRequest({ cwd, sessionId, prompt });
  // The skip token of the utility hook (memory-utility-posttool) turns off the owner-correction record as well.
  if (process.env.OMC_MEMORY_UTILITY === '1' && !skipHooks.includes('memory-utility-posttool')) {
    loadUtilityBridge()?.recordOwnerCorrectionEvent({ cwd, sessionId, prompt });
  }

  const additionalContext = await promptContext(bridge, { prompt, cwd, sessionId });
  if (!additionalContext) return console.log(SILENT);
  console.log(JSON.stringify({
    continue: true,
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext },
  }));
}

// The hook event of the payload; a compaction event never prints the silent answer, only its own output.
let event;

// The list is its instruction line and the items. The items are stored text, so they go in the same untrusted-data
// envelope as a prompt turn; the instruction stays outside it.
async function compactionText(list) {
  const [instruction, ...items] = list.split('\n');
  const envelope = await loadEnvelope();
  return envelope ? `${instruction}\n${envelope.untrustedEnvelopeAround(items.join('\n'), 'file-content')}` : list;
}

async function main() {
  const data = await readPayload();
  event = data.hook_event_name;
  const isCompactEvent = event === 'PreCompact' || event === 'PostCompact';
  if (isDisabled || !recallOn) return isCompactEvent ? undefined : console.log(SILENT);

  const bridge = loadRecallBridge();
  if (!bridge) return isCompactEvent ? undefined : console.log(SILENT);

  const target = targetOf(data);
  if (event === 'PreCompact') {
    const list = await bridge.recallPreCompact(target);
    const lines = [list ? await compactionText(list) : null, bridge.recallSaveReminder(target)].filter(Boolean);
    if (lines.length > 0) process.stdout.write(`${lines.join('\n')}\n`);
    return undefined;
  }
  if (event === 'PostCompact') {
    bridge.recallPostCompact(target);
    return undefined;
  }
  return promptTurn(bridge, data);
}

try {
  await main();
} catch {
  if (event !== 'PreCompact' && event !== 'PostCompact') console.log(SILENT);
}
