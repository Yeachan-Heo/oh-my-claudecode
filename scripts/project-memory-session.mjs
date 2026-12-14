#!/usr/bin/env node

/**
 * SessionStart: project memory rescan.
 * Auto-detects the project environment and saves it to project memory.
 *
 * session-start.mjs calls rescanProjectMemory in-process; this file has no standalone entry.
 */

import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function getRuntimeBaseDir() {
  return process.env.CLAUDE_PLUGIN_ROOT || join(__dirname, '..');
}

// Rescans the project and saves its memory. The dist module is imported on demand: with dist missing the rescan is skipped
// silently (see issue #362).
export async function rescanProjectMemory(sessionId, directory) {
  let registerProjectMemoryContext = null;
  try {
    const mod = await import(pathToFileURL(join(getRuntimeBaseDir(), 'dist', 'hooks', 'project-memory', 'index.js')).href);
    registerProjectMemoryContext = mod.registerProjectMemoryContext;
  } catch {
    // dist not built or missing - skip the rescan silently
  }
  if (registerProjectMemoryContext) {
    await registerProjectMemoryContext(sessionId, directory);
  }
}
