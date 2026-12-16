#!/usr/bin/env node

/**
 * InstructionsLoaded Hook: journal of the rule and instruction files that Claude Code loads natively.
 *
 * Claude Code reports each such load with the file path and the reason (path_glob_match, nested_traversal,
 * session_start, compact). The event is appended to the session journal that the rules and directory-context
 * injectors read, so a file Claude Code has already loaded is not injected a second time (OMC_RULES_NATIVE_DEDUPE).
 * The hook writes no context: it always answers with continue.
 */

import { dirname, isAbsolute, join, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

function getRuntimeBaseDir() {
  return process.env.CLAUDE_PLUGIN_ROOT || join(__dirname, '..');
}

async function main() {
  const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((hook) => hook.trim());
  if (
    process.env.DISABLE_OMC === '1' ||
    process.env.DISABLE_OMC === 'true' ||
    skipHooks.includes('instructions-loaded-journal')
  ) {
    console.log(JSON.stringify({ continue: true, suppressOutput: true }));
    return;
  }

  // Start reading stdin before the first await, so the payload is read as soon as the hook starts.
  const pendingInput = readStdin();
  try {
    const input = await pendingInput;
    let data = {};
    try { data = JSON.parse(input); } catch { /* ignore parse errors */ }

    const sessionId = data.session_id || data.sessionId || '';
    const rawPath = data.file_path || data.filePath || '';
    if (sessionId && rawPath) {
      const cwd = data.cwd || process.cwd();
      const filePath = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
      const loadReason = typeof data.load_reason === 'string' ? data.load_reason : 'unknown';
      const { recordInstructionsLoaded } = await import(
        pathToFileURL(join(getRuntimeBaseDir(), 'dist', 'hooks', 'rules-injector', 'instructions-loaded.js')).href
      );
      recordInstructionsLoaded(sessionId, filePath, loadReason);
    }
  } catch {
    // The journal only lets the injectors skip files; without an entry they inject as before.
  }
  console.log(JSON.stringify({ continue: true, suppressOutput: true }));
}

main();
