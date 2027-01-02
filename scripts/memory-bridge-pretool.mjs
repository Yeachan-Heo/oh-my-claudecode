#!/usr/bin/env node

/**
 * PreToolUse Hook: memory bridge. Adds the observation index to the context of a call that reads Claude Code's native memory
 * folder or calls another server's memory tool. Silent otherwise, and silent without OMC_OBSERVATIONS=1.
 */

import { readStdin } from './lib/stdin.mjs';
import { bridgeContext, isNewBridgeContext, wantsObservationContext } from './lib/memory-bridge.mjs';
import { closeEvents, eventsDbPath, observationRowsOnRecord, observationsOn, openEvents } from './lib/observation-store.mjs';
import { offRecordEverSync } from './lib/off-record-gate.mjs';
import { getClaudeConfigDir } from './lib/config-dir.mjs';
import { observationMemoryRoot } from './lib/memory-root.mjs';
import { memorySwitch } from './lib/memory-switch.cjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';

const INDEX_CANDIDATES = 200;

async function main() {
  const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((hook) => hook.trim());
  if (
    process.env.DISABLE_OMC === '1' ||
    process.env.DISABLE_OMC === 'true' ||
    skipHooks.includes('memory-bridge-pretool') ||
    skipHooks.includes('pre-tool-use')
  ) {
    return;
  }
  if (!observationsOn(process.env)) return;
  try {
    const payload = JSON.parse(await readStdin());
    const claudeDir = getClaudeConfigDir();
    if (!wantsObservationContext({ toolName: payload.tool_name, toolInput: payload.tool_input, env: process.env, claudeDir })) return;
    const directory = typeof payload.cwd === 'string' && payload.cwd !== '' ? payload.cwd : process.cwd();
    const omcRoot = await resolveOmcStateRoot(directory);
    // The observations are read from the root the observer writes them to: under OMC_MEMORY=1 the memory location of the folder that owns
    // them (observationMemoryRoot), where a refused location gives none. The bridge record stays in the state root of the worktree
    // (isNewBridgeContext).
    const eventsRoot = memorySwitch('memory', process.env) ? await observationMemoryRoot(directory) : omcRoot;
    if (eventsRoot === null) return;
    const db = openEvents(eventsRoot, { create: false });
    if (!db) return;
    let rows;
    try {
      rows = observationRowsOnRecord(db, INDEX_CANDIDATES, offRecordEverSync);
    } finally {
      closeEvents(db);
    }
    const context = bridgeContext({
      toolName: payload.tool_name,
      toolInput: payload.tool_input,
      env: process.env,
      claudeDir,
      rows,
      reference: eventsDbPath(eventsRoot),
    });
    if (context && isNewBridgeContext({ omcRoot, sessionId: payload.session_id, agentId: payload.agent_id, context })) {
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: context } }));
    }
  } catch {
    // The bridge adds context or nothing: a failure never blocks the call.
  }
}

main();
