#!/usr/bin/env node
// PostModelSwitch hook for the model overlay. Not in hooks/hooks.json: register it yourself (see docs/HOOKS.md).
// Opt-in: exits at once unless OMC_MODEL_OVERLAY=1 or OMC_TASK_LIST_EAGER=native; the second one only records the session model.
import { join } from 'node:path';
import { readStdin } from './lib/stdin.mjs';
import {
  buildBlock,
  isModelOverlayEnabled,
  recordsSessionModel,
  commitOverlay,
  matchOverlay,
  readMarker,
  resolveSessionOwnerPid,
  sessionDirFor,
  writeHostModel,
  writeSessionModel,
} from './lib/model-overlay.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';

async function main() {
  if (!recordsSessionModel()) return;
  const data = JSON.parse((await readStdin()) || '{}');
  const toModel = typeof data.to_model === 'string' ? data.to_model.trim() : '';
  if (!toModel) return;

  const directory = data.cwd || process.cwd();
  const omcRoot = await resolveOmcStateRoot(directory);
  const stateDir = join(omcRoot, 'state');
  writeHostModel(stateDir, resolveSessionOwnerPid(), toModel);

  const sessionDir = sessionDirFor(omcRoot, data.session_id || data.sessionId || '');
  if (!sessionDir) return;
  writeSessionModel(sessionDir, toModel);
  if (!isModelOverlayEnabled()) return;

  const [entry] = matchOverlay(toModel, 'main');
  const current = entry?.name ?? null;
  const carried = readMarker(sessionDir)?.name ?? null;
  if (current === carried) return;

  let additionalContext;
  if (current) {
    additionalContext = buildBlock(current, 'main')?.full;
    if (!additionalContext) return;
  } else if (carried) {
    additionalContext = 'previous model overlay no longer applies';
  } else {
    return;
  }
  commitOverlay(sessionDir, current);
  process.stdout.write(`${JSON.stringify({
    continue: true,
    hookSpecificOutput: { hookEventName: 'PostModelSwitch', additionalContext },
  })}\n`);
}

main().catch(() => {
  // Advisory hook: a failure must not block the model switch.
});
