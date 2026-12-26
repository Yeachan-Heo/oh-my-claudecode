#!/usr/bin/env node

// Stop hook for the per-branch note (opt-in OMC_HANDOFF=1, see lib/branch-note.mjs). It saves the last assistant message of the turn
// and prints nothing, which Claude Code reads as continue: it never blocks a stop. Without the switch it returns at once.
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { readStdin } from './lib/stdin.mjs';
import { recordBranchNote } from './lib/branch-note.mjs';
import { handoffEnabled } from './lib/handoff-inject.mjs';

function parseInput(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

async function main() {
  if (!handoffEnabled(process.env)) return;
  const data = parseInput(await readStdin());
  const directory = typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : process.cwd();
  const omcRoot = await resolveOmcStateRoot(directory);
  recordBranchNote(omcRoot, {
    directory,
    sessionId: data.session_id || data.sessionId || '',
    lastMessage: data.last_assistant_message,
  });
}

main().catch(() => {
  // The note is advisory: a failed write never affects the stop.
});
