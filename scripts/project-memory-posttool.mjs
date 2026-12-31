#!/usr/bin/env node

/**
 * PostToolUse Hook: Project Memory Learning
 * Learns from tool outputs and updates project memory
 */

import { readStdin } from './lib/stdin.mjs';
import { offRecordMarkedSync } from './lib/off-record-gate.mjs';
import { memorySwitch } from './lib/memory-switch.cjs';
import { memoryProjectRootOf } from './lib/memory-root.mjs';

// Debug logging helper - gated behind OMC_DEBUG env var
const debugLog = (...args) => {
  if (process.env.OMC_DEBUG) console.error('[omc:debug:project-memory]', ...args);
};

// The hook is registered with 30 s for a media Read (OMC_MEDIA_MEMORY=1); every other run answers within 3 s of its start.
const ANSWER_DEADLINE_MS = 3000;
let answered = false;

// The answer of this hook. The media memory context, when there is one, goes out as PostToolUse additional context.
function answer(additionalContext) {
  if (answered) return;
  answered = true;
  console.log(JSON.stringify(additionalContext
    ? { continue: true, hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } }
    : { continue: true }));
}

let learnFromToolOutput = null;
let findProjectRoot = null;

async function loadRuntimeModules() {
  try {
    learnFromToolOutput = (await import('../dist/hooks/project-memory/learner.js')).learnFromToolOutput;
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && /dist\//.test(err?.message)) {
      debugLog('dist/ learner module not found, skipping');
    } else {
      debugLog('Unexpected learner import error:', err?.code, err?.message);
    }
  }
  try {
    findProjectRoot = (await import('../dist/hooks/rules-injector/finder.js')).findProjectRoot;
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && /dist\//.test(err?.message)) {
      debugLog('dist/ finder module not found, skipping');
    } else {
      debugLog('Unexpected finder import error:', err?.code, err?.message);
    }
  }
}

// Loaded on demand: a missing media module must not take the whole hook down.
async function loadMediaContext(data) {
  try {
    const { mediaReadContext } = await import('./lib/media-memory-hook.mjs');
    return await mediaReadContext(data);
  } catch (err) {
    console.error('media-memory:', err?.message);
    return null;
  }
}

/**
 * Main hook execution
 */
async function main() {
  const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((hook) => hook.trim());
  if (
    process.env.DISABLE_OMC === '1' ||
    process.env.DISABLE_OMC === 'true' ||
    skipHooks.includes('project-memory-posttool') ||
    skipHooks.includes('post-tool-use')
  ) {
    console.log(JSON.stringify({ continue: true }));
    return;
  }

  // Unref'd: the timer never keeps a finished hook alive. It exits once the answer is flushed.
  const deadline = setTimeout(() => {
    answer();
    process.stdout.write('', () => process.exit(0));
  }, ANSWER_DEADLINE_MS).unref();

  let mediaContext = null;
  try {
    const input = await readStdin();
    const data = JSON.parse(input);
    if (process.env.OMC_MEDIA_MEMORY === '1' && data.tool_name === 'Read') clearTimeout(deadline);
    mediaContext = await loadMediaContext(data);
    await loadRuntimeModules();

    // Early exit if imports failed
    if (!learnFromToolOutput) {
      answer(mediaContext);
      return;
    }

    // The project memory root of the directory. Under OMC_MEMORY=1 it is memoryProjectRootOf, the root the memory tools address,
    // and null when that location is refused, so nothing is read or written. Otherwise it is the nearest project marker.
    const directory = data.cwd || data.directory || process.cwd();
    const projectRoot = memorySwitch('memory', process.env)
      ? memoryProjectRootOf(directory)
      : (findProjectRoot?.(directory) ?? null);

    // An off-record session (OMC_OFF_RECORD=1 and its marker) teaches the project memory nothing.
    if (projectRoot && !offRecordMarkedSync(data.session_id || data.sessionId)) {
      // Learn from tool output
      // The session directory names the linked worktree the recorded file paths are relative to.
      await learnFromToolOutput(
        data.tool_name || data.toolName || '',
        data.tool_input || data.toolInput || {},
        data.tool_response || data.toolOutput || '',
        projectRoot,
        undefined,
        directory
      );
    }

    // Return success
    answer(mediaContext);
  } catch (error) {
    // Always continue on error
    answer(mediaContext);
  }
}

main();
