/**
 * Entry points of the memory utility hooks. scripts/memory-utility-posttool.mjs and scripts/memory-recall.mjs load the
 * bundle dist/hooks/memory-utility-bridge.cjs, built by scripts/build-memory-utility-bridge.mjs. Both functions are
 * fail-open: an error leaves the tool result and the prompt as they are.
 */

import { utilityEnabled } from '../../lib/memory-utility/observations.js';
import { resolveProjectMemoryRoot } from '../project-memory/root.js';
import { recordOwnerCorrection, recordPostTool, type PostToolEvent } from './record.js';

export interface PostToolInput extends PostToolEvent {
  /** The payload's cwd: the observations and the recall state go to the project memory root of it, as the CLI reads them. */
  cwd: string;
}

export async function recordPostToolEvent(input: PostToolInput): Promise<void> {
  if (!utilityEnabled()) return;
  try {
    const { cwd, ...event } = input;
    await recordPostTool(resolveProjectMemoryRoot(cwd), event);
  } catch {
    // Fail-open: a failed observation never changes the tool result.
  }
}

export function recordOwnerCorrectionEvent(input: { cwd: string; sessionId: string; prompt: string }): void {
  if (!utilityEnabled()) return;
  try {
    recordOwnerCorrection(resolveProjectMemoryRoot(input.cwd), { sessionId: input.sessionId, prompt: input.prompt });
  } catch {
    // Fail-open: a failed observation never changes the prompt.
  }
}
