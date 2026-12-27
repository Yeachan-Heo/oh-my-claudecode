#!/usr/bin/env node

/**
 * PostToolUse and PostToolUseFailure hook, OMC_MEMORY_UTILITY=1 only (default off). Records the results of the recall tools and whether the
 * project's test or lint command passed after a recall (src/hooks/memory-utility/record.ts). Runs the bridge bundle
 * dist/hooks/memory-utility-bridge.cjs, built by scripts/build-memory-utility-bridge.mjs. Without the bundle, or on any
 * error, the hook answers silently.
 */

import { createRequire } from 'module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStdin } from './lib/stdin.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { offRecordMarkedSync } from './lib/off-record-gate.mjs';

hardenWindowsExeSearch();

const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map(token => token.trim());
const isDisabled = process.env.OMC_MEMORY_UTILITY !== '1' ||
  process.env.DISABLE_OMC === '1' ||
  process.env.DISABLE_OMC === 'true' ||
  skipHooks.includes('memory-utility-posttool');

const SILENT = JSON.stringify({ continue: true, suppressOutput: true });
const UTILITY_BRIDGE = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'hooks', 'memory-utility-bridge.cjs');

// The line Claude Code puts before the output of a failed Bash call. A passing run may print `exit code: 1` in a log
// line, so only this line marks a text output as failed.
const FAILED_BASH_LINE = /^Error: Exit code [1-9]\d*\s*$/m;

function loadBridge() {
  try {
    const require = createRequire(import.meta.url);
    return require(UTILITY_BRIDGE);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? `${error.code}: ` : '';
    console.error(`[omc memory-utility] dist/ unavailable: ${code}${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function parsePayload(input) {
  try {
    return input.trim() ? JSON.parse(input) : {};
  } catch {
    return {};
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

async function main() {
  // The verifier module graph loads only when the hook is on: a switch-off call exits before any heavy import.
  if (isDisabled) return console.log(SILENT);
  const bridge = loadBridge();
  if (!bridge) return console.log(SILENT);
  const { isBackgroundToolInvocation } = await import('./post-tool-verifier.mjs');

  const data = parsePayload(await readStdin());
  // An off-record session records nothing, as the project memory does.
  if (offRecordMarkedSync(data.session_id)) return console.log(SILENT);
  const toolName = typeof data.tool_name === 'string' ? data.tool_name : '';
  // A failed Bash call arrives as PostToolUseFailure, with its output in the error field and no tool_response.
  const failed = data.hook_event_name === 'PostToolUseFailure';
  const raw = failed ? (data.error ?? '') : (data.tool_response ?? '');
  const responseText = typeof raw === 'string' ? raw : JSON.stringify(raw);
  // A call the user interrupted (Esc) or a call started in the background has no verdict yet. A structured
  // tool_response of a PostToolUse carries no failure: Claude Code reports a failed call as PostToolUseFailure.
  const interrupted = data.is_interrupt === true || (isRecord(raw) && raw.interrupted === true);
  const inBackground = isBackgroundToolInvocation(data.tool_input) ||
    (isRecord(raw) && typeof raw.backgroundTaskId === 'string');
  let bashOutcome = 'inconclusive';
  if (toolName === 'Bash' && !interrupted && !inBackground) {
    if (failed) bashOutcome = 'failed';
    else if (isRecord(raw)) bashOutcome = 'passed';
    else bashOutcome = FAILED_BASH_LINE.test(responseText) ? 'failed' : 'passed';
  }
  await bridge.recordPostToolEvent({
    cwd: typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : process.cwd(),
    sessionId: typeof data.session_id === 'string' && data.session_id !== ''
      ? data.session_id
      : (process.env.OMC_SESSION_ID?.trim() || 'unknown'),
    toolName,
    toolInput: data.tool_input ?? {},
    responseText,
    bashOutcome,
  });
  console.log(SILENT);
}

main().catch(() => console.log(SILENT));
