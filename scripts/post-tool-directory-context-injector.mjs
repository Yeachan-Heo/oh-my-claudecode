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
 * Dedup is per session, per subagent within it, and per resolved context-file path (see the hook's
 * storage module), so the same AGENTS.md is injected at most once per session and per subagent
 * no matter how many files under it are touched.
 *
 * This module is not a hook of its own: post-tool-rules-injector.mjs, the one registered PostToolUse handler for these
 * tools, calls directoryContextFor in-process.
 */

import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { loadContextText, loadEnvelope } from './lib/context-text-loader.mjs';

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
// Opt-in untrusted-data envelope (OMC_UNTRUSTED_ENVELOPE=1 or true): the text is framed, and the frame cleans it (see
// untrustedEnvelopeAround); the frame is part of the text the injector measures against its budget (see render).
// Returns the context text for one accessed file within maxChars, or null when there is none. Context files that do not
// fit are left out and named in a notice (see the injector module).
export async function directoryContextFor({ toolName, filePath, sessionId, cwd, agentId }, maxChars) {
  if (!createDirectoryReadmeInjectorHook) return null;

  const hook = createDirectoryReadmeInjectorHook(cwd);
  const sanitize = await loadContextText();
  const envelope = await loadEnvelope();
  // The envelope loads the same module as the cleaning switch. With the envelope on alone the text is still cleaned with the
  // paths kept exact: the frame would otherwise clean the whole text, paths included.
  const cleaner = sanitize ?? envelope;
  let paths;
  const render = text => {
    if (!text || !cleaner) return text;
    if (paths === undefined) {
      try {
        paths = hook.getContextFilesForFile(filePath);
      } catch {
        // The paths are not known: the text is cleaned as a whole.
        paths = [];
      }
    }
    const cleaned = cleaner.cleanTextBlockKeeping(text, paths);
    return envelope ? envelope.untrustedEnvelopeAround(cleaned, 'file-content') : cleaned;
  };
  const contextText = hook.processToolExecution(toolName, filePath, sessionId, maxChars, text => render(text).length, agentId);
  return contextText ? render(contextText) : null;
}
