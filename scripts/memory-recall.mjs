#!/usr/bin/env node

/**
 * Memory recall hook (OMC_MEMORY_RECALL=on|shadow, default off).
 *   UserPromptSubmit  injects the approved memory that answers a question about the past, framed as untrusted data when OMC_UNTRUSTED_ENVELOPE is on.
 *   PreCompact        prints the list of items injected in this session, as instructions for the summary.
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
import { redactToolResponse } from './lib/tool-output-redact.mjs';
import { loadSecretLiterals } from './lib/secret-literals.mjs';
import { stripPrivate } from './lib/private-tags.mjs';

const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map(token => token.trim());
const isDisabled = process.env.DISABLE_OMC === '1' ||
  process.env.DISABLE_OMC === 'true' ||
  skipHooks.includes('memory-recall') ||
  Boolean(process.env.OMC_TEAM_WORKER);

// OMC_MEMORY_RECALL: on or shadow runs the recall; any other value (the default) returns before the bridge is loaded.
const recallSwitch = String(process.env.OMC_MEMORY_RECALL ?? '').trim().toLowerCase();
const recallOn = recallSwitch === 'on' || recallSwitch === 'shadow';

const SILENT = JSON.stringify({ continue: true, suppressOutput: true });
const RECALL_BRIDGE = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'hooks', 'memory-recall-bridge.cjs');
const UTILITY_BRIDGE = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'hooks', 'memory-utility-bridge.cjs');

function loadBridge() {
  try {
    const require = createRequire(import.meta.url);
    return require(RECALL_BRIDGE);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? `${error.code}: ` : '';
    console.error(`[omc memory-recall] dist/ unavailable: ${code}${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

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

async function promptTurn(bridge, data) {
  const { cwd, sessionId } = targetOf(data);
  // A stored secret store that cannot be read: the prompt goes nowhere (judge, reranker, external source) and nothing is recorded.
  const secrets = loadSecretLiterals();
  if (secrets.notice) {
    console.error(secrets.notice);
    return console.log(SILENT);
  }
  // The prompt is masked before it reaches the bridge: a query may leave the process (judge, reranker, external source). The stored
  // secret values are masked as well as the credential patterns. With OMC_PRIVATE_TAGS=1 its private blocks are removed first.
  const promptText = typeof data.prompt === 'string' ? data.prompt : '';
  const keptPrompt = process.env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(promptText) : promptText;
  const prompt = redactToolResponse('memory-recall', keptPrompt, { literals: secrets.literals }).value;
  if (!prompt.trim()) return console.log(SILENT);
  // Off-record: nothing of this turn leaves the process, the search and the judge included.
  if (await isOffRecordEgress({ directory: cwd, sessionId, prompt })) return console.log(SILENT);
  // The skip token of the utility hook (memory-utility-posttool) turns off the owner-correction record as well.
  if (process.env.OMC_MEMORY_UTILITY === '1' && !skipHooks.includes('memory-utility-posttool')) {
    loadUtilityBridge()?.recordOwnerCorrectionEvent({ cwd, sessionId, prompt });
  }

  const text = await bridge.recallForPrompt({ prompt, cwd, sessionId });
  if (!text) return console.log(SILENT);
  const envelope = await loadEnvelope();
  const additionalContext = envelope ? envelope.untrustedEnvelopeAround(text, 'file-content') : text;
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

  const bridge = loadBridge();
  if (!bridge) return isCompactEvent ? undefined : console.log(SILENT);

  const target = targetOf(data);
  if (event === 'PreCompact') {
    const list = bridge.recallPreCompact(target);
    if (list) process.stdout.write(`${await compactionText(list)}\n`);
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
