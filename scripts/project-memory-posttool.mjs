#!/usr/bin/env node

/**
 * PostToolUse Hook: Project Memory Learning
 * Learns from tool outputs and updates project memory
 */

import { readStdin } from './lib/stdin.mjs';

// Debug logging helper - gated behind OMC_DEBUG env var
const debugLog = (...args) => {
  if (process.env.OMC_DEBUG) console.error('[omc:debug:project-memory]', ...args);
};

// The answer of this hook. The media memory context, when there is one, goes out as PostToolUse additional context.
function answer(additionalContext) {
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

  let mediaContext = null;
  try {
    const input = await readStdin();
    const data = JSON.parse(input);
    mediaContext = await loadMediaContext(data);
    await loadRuntimeModules();

    // Early exit if imports failed
    if (!learnFromToolOutput || !findProjectRoot) {
      answer(mediaContext);
      return;
    }

    // Extract directory and find project root
    const directory = data.cwd || data.directory || process.cwd();
    const projectRoot = findProjectRoot(directory);

    if (projectRoot) {
      // Learn from tool output
      await learnFromToolOutput(
        data.tool_name || data.toolName || '',
        data.tool_input || data.toolInput || {},
        data.tool_response || data.toolOutput || '',
        projectRoot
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
