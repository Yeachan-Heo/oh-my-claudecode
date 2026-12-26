#!/usr/bin/env node

/**
 * PostToolUse and PostToolUseFailure hook (failed Bash calls only), OMC_MEMORY_UTILITY=1 only (default off). Records the results of the recall tools and whether the
 * project's test or lint command passed after a recall (src/hooks/memory-utility/record.ts). Runs the bridge bundle
 * dist/hooks/memory-utility-bridge.cjs, built by scripts/build-memory-utility-bridge.mjs. Without the bundle, or on any
 * error, the hook answers silently.
 */

import { createRequire } from 'module';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { readStdin } from './lib/stdin.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map(token => token.trim());
const isDisabled = process.env.OMC_MEMORY_UTILITY !== '1' ||
  process.env.DISABLE_OMC === '1' ||
  process.env.DISABLE_OMC === 'true' ||
  skipHooks.includes('memory-utility-posttool');

const SILENT = JSON.stringify({ continue: true, suppressOutput: true });

function loadBridge() {
  try {
    const require = createRequire(import.meta.url);
    return require(join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'hooks', 'memory-utility-bridge.cjs'));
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

async function main() {
  // The verifier module graph loads only when the hook is on: a switch-off call exits before any heavy import.
  if (isDisabled) return console.log(SILENT);
  const bridge = loadBridge();
  if (!bridge) return console.log(SILENT);
  const { detectBashFailure } = await import('./post-tool-verifier.mjs');

  const data = parsePayload(await readStdin());
  const toolName = typeof data.tool_name === 'string' ? data.tool_name : '';
  // A failed Bash call arrives as PostToolUseFailure, with its output in the error field and no tool_response.
  // A call the user interrupted (Esc) arrives the same way with is_interrupt true: it did not fail.
  const failed = data.hook_event_name === 'PostToolUseFailure';
  const interrupted = data.is_interrupt === true;
  const raw = failed ? (data.error ?? '') : (data.tool_response ?? '');
  const responseText = typeof raw === 'string' ? raw : JSON.stringify(raw);
  await bridge.recordPostToolEvent({
    cwd: typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : process.cwd(),
    sessionId: typeof data.session_id === 'string' && data.session_id !== ''
      ? data.session_id
      : (process.env.OMC_SESSION_ID?.trim() || 'unknown'),
    toolName,
    toolInput: data.tool_input ?? {},
    responseText,
    bashFailed: toolName === 'Bash' && !interrupted && (failed || detectBashFailure(responseText)),
  });
  console.log(SILENT);
}

main().catch(() => console.log(SILENT));
