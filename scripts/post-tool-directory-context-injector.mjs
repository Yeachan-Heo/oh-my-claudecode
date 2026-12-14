#!/usr/bin/env node

/**
 * PostToolUse Directory Context Injector (issue #4006 finding 1)
 *
 * Injects the nearest README.md / AGENTS.md files, walking up from the
 * accessed file to the working directory root, into context when Claude
 * reads or edits a file.
 *
 * Claude Code's own memory loader discovers nested CLAUDE.md only, so a
 * nested AGENTS.md — which is exactly what `deepinit` generates — is never
 * loaded natively.
 *
 * Dedup is per session and per resolved context-file path (see the hook's
 * storage module), so the same AGENTS.md is injected at most once per session
 * no matter how many files under it are touched.
 *
 * post-tool-rules-injector.mjs, the one registered PostToolUse handler for these tools, calls
 * directoryContextFor in-process. The CLI entry below runs the same check as a standalone hook.
 */

import { realpathSync } from 'fs';
import { isAbsolute, join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';
import { loadContextText } from './lib/context-text-loader.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function getRuntimeBaseDir() {
  return process.env.CLAUDE_PLUGIN_ROOT || join(__dirname, '..');
}

// Dynamic import — graceful no-op when dist/ is not built (first run / dev)
let createDirectoryReadmeInjectorHook = null;
try {
  const runtimeBase = getRuntimeBaseDir();
  const mod = await import(
    pathToFileURL(join(runtimeBase, 'dist', 'hooks', 'directory-readme-injector', 'index.js')).href
  );
  createDirectoryReadmeInjectorHook = mod.createDirectoryReadmeInjectorHook;
} catch {
  // dist not available — skip directory context injection silently
}

// Opt-in text cleaning (OMC_CONTEXT_TEXT_SANITIZE=1 or true): the README text read from disk is cleaned before it is
// injected. The header and the truncation notice that the injector module writes name the file (the notice tells the model
// to read it), so the paths of the context files are identifiers: they are written exactly, and the text around them is
// cleaned (see cleanTextBlockKeeping). The module is loaded only when the switch is on; with the switch off the text is
// injected unchanged.
// Returns the context text for one accessed file, or null when there is none.
export async function directoryContextFor({ toolName, filePath, sessionId, cwd }) {
  if (!createDirectoryReadmeInjectorHook) return null;

  const hook = createDirectoryReadmeInjectorHook(cwd);
  const contextText = hook.processToolExecution(toolName, filePath, sessionId);
  if (!contextText) return null;

  const sanitize = await loadContextText();
  let paths = [];
  if (sanitize && typeof hook.getContextFilesForFile === 'function') {
    try {
      paths = hook.getContextFilesForFile(filePath);
    } catch {
      // The paths are not known: the text is cleaned as a whole.
    }
  }
  return sanitize ? sanitize.cleanTextBlockKeeping(contextText, paths) : contextText;
}

function isCliEntry() {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

async function main() {
  // Honor the documented kill switches (issues #838, #3253) with the same
  // `post-tool-use` event token as the other PostToolUse hooks.
  const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((s) => s.trim());
  if (
    process.env.DISABLE_OMC === '1' ||
    process.env.DISABLE_OMC === 'true' ||
    skipHooks.includes('post-tool-use')
  ) {
    console.log(JSON.stringify({ continue: true }));
    return;
  }

  try {
    const input = await readStdin();
    if (!input.trim()) {
      console.log(JSON.stringify({ continue: true }));
      return;
    }

    let data = {};
    try { data = JSON.parse(input); } catch { /* ignore parse errors */ }

    const toolName = data.tool_name || data.toolName || '';
    const toolInput = data.tool_input || data.toolInput || {};
    const sessionId = data.session_id || data.sessionId || 'unknown';
    const cwd = data.cwd || process.cwd();

    const rawPath = toolInput.file_path || toolInput.path || null;
    if (!rawPath) {
      console.log(JSON.stringify({ continue: true }));
      return;
    }

    const filePath = isAbsolute(rawPath) ? rawPath : join(cwd, rawPath);
    const context = await directoryContextFor({ toolName, filePath, sessionId, cwd });
    if (context) {
      console.log(JSON.stringify({
        continue: true,
        hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context },
      }));
    } else {
      console.log(JSON.stringify({ continue: true }));
    }
  } catch {
    // Always continue on error — context injection is additive only
    console.log(JSON.stringify({ continue: true }));
  }
}

if (isCliEntry()) main();
