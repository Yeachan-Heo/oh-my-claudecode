#!/usr/bin/env node
/* global process, console */
// PostToolUse hook of the task-list tools. Opt-in: does nothing unless OMC_TASK_LIST=1.
// NOT registered in hooks/hooks.json: scripts/post-tool-verifier.mjs saves the same calls, and a second registration would cost a node process
// per task tool call of every user. Kept as its own entry point for tests and for hooks registered by hand. Matcher: the task_list tool of the OMC server, TaskCreate, TaskUpdate, TodoWrite, update_plan, wrap_up.
// Saves the list of the calling agent (agent_id of the hook input, main thread: "main") to
// <OMC_TASK_LIST_LOG_DIR or <state root>/state/task-list>/lists/<session_id>/<key>.json.
// PostToolUse comes only after a call that ran, so a rejected call changes nothing. Never prints context and never blocks.

import { readStdin } from './lib/stdin.mjs';
import { hookEnv, parseHookInput, recordListCall, skipped } from './lib/jev-task-list.mjs';

const QUIET = JSON.stringify({ continue: true, suppressOutput: true });

async function main() {
  if (process.env.OMC_TASK_LIST !== '1' || skipped('post-tool-use')) {
    console.log(QUIET);
    return;
  }
  const data = parseHookInput(await readStdin());
  if (data) recordListCall(data, await hookEnv(data));
  console.log(QUIET);
}

main().catch(() => console.log(QUIET));
