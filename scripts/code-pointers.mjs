#!/usr/bin/env node
/* global console, process */

/**
 * Code pointers hook. With OMC_CODE_POINTERS=1, UserPromptSubmit adds the index pointers of a task prompt to the context as
 * additionalContext. With OMC_CODE_POINTERS_AGENTS=1, PreToolUse on the Agent and Task tools adds the same block to the
 * subagent prompt through updatedInput, which replaces the whole tool input: the other fields are copied back unchanged.
 * The block comes from dist/lib/code-index/pointers.js and is bounded to 2.5 s; any failure, no block, or a switch that is
 * off leaves the prompt unchanged.
 */

import { readStdin } from './lib/stdin.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

// The pointer module runs git: the Windows executable search must not start from the working directory.
hardenWindowsExeSearch();

const SILENT = { continue: true, suppressOutput: true };
const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);
// The switch that each event needs. Without it the pointer module is not loaded at all.
const SWITCH_BY_EVENT = new Map([
  ['UserPromptSubmit', 'OMC_CODE_POINTERS'],
  ['PreToolUse', 'OMC_CODE_POINTERS_AGENTS'],
]);

const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((token) => token.trim());
const isDisabled =
  process.env.DISABLE_OMC === '1' || process.env.DISABLE_OMC === 'true' || skipHooks.includes('code-pointers');

async function promptOutput(pointers, payload) {
  if (!pointers.codePointersEnabled()) return SILENT;
  const block = await pointers.pointerBlockWithin(payload.cwd || process.cwd(), String(payload.prompt ?? ''));
  if (block === '') return SILENT;
  return { continue: true, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: block } };
}

async function subagentOutput(pointers, payload) {
  const toolInput = payload.tool_input ?? {};
  if (!pointers.codePointersAgentsEnabled() || !SUBAGENT_TOOLS.has(payload.tool_name)) return SILENT;
  const prompt = typeof toolInput.prompt === 'string' ? toolInput.prompt : '';
  if (prompt === '') return SILENT;
  const block = await pointers.pointerBlockWithin(payload.cwd || process.cwd(), prompt);
  if (block === '') return SILENT;
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: 'Index pointers added to the subagent prompt.',
      updatedInput: { ...toolInput, prompt: `${prompt}\n\n${block}` },
    },
  };
}

async function main() {
  if (isDisabled) return SILENT;
  let payload;
  try {
    payload = JSON.parse((await readStdin(2000)) || '{}');
  } catch {
    return SILENT;
  }
  const switchName = SWITCH_BY_EVENT.get(payload.hook_event_name);
  if (switchName === undefined || process.env[switchName] !== '1') return SILENT;
  const pointers = await import('../dist/lib/code-index/pointers.js');
  if (payload.hook_event_name === 'UserPromptSubmit') return promptOutput(pointers, payload);
  return subagentOutput(pointers, payload);
}

main().then(
  (output) => {
    console.log(JSON.stringify(output));
    process.exit(0);
  },
  () => {
    console.log(JSON.stringify(SILENT));
    process.exit(0);
  },
);
