/**
 * Entry points of the memory utility hooks. scripts/memory-utility-posttool.mjs and scripts/memory-recall.mjs load the
 * bundle dist/hooks/memory-utility-bridge.cjs, built by scripts/build-memory-utility-bridge.mjs. Both functions are
 * fail-open: an error leaves the tool result and the prompt as they are.
 */

import { utilityEnabled } from '../../lib/memory-utility/observations.js';
import { resolveMemoryUtilityRoot, resolveSessionMemoryRoot } from '../project-memory/root.js';
import { recordOwnerCorrection, recordPostTool, type PostToolEvent } from './record.js';
import { offRecordMarkedSync } from '../../../scripts/lib/off-record-gate.mjs';

export interface PostToolInput extends PostToolEvent {
  /** The payload's cwd: the observations and the recall state go to its memory utility root, as memory_feedback and the CLI read them. */
  cwd: string;
}

export async function recordPostToolEvent(input: PostToolInput): Promise<void> {
  if (!utilityEnabled() || offRecordMarkedSync(input.sessionId)) return;
  try {
    const { cwd, ...event } = input;
    const session = resolveSessionMemoryRoot(cwd);
    if (!session.ok) return;
    await recordPostTool(resolveMemoryUtilityRoot(cwd), session.root, event);
  } catch {
    // Fail-open: a failed observation never changes the tool result.
  }
}

export function recordOwnerCorrectionEvent(input: { cwd: string; sessionId: string; prompt: string }): void {
  if (!utilityEnabled() || offRecordMarkedSync(input.sessionId)) return;
  try {
    const session = resolveSessionMemoryRoot(input.cwd);
    if (!session.ok) return;
    recordOwnerCorrection(resolveMemoryUtilityRoot(input.cwd), session.root, { sessionId: input.sessionId, prompt: input.prompt });
  } catch {
    // Fail-open: a failed observation never changes the prompt.
  }
}
