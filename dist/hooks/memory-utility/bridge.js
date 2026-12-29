/**
 * Entry points of the memory utility hooks. scripts/memory-utility-posttool.mjs and scripts/memory-recall.mjs load the
 * bundle dist/hooks/memory-utility-bridge.cjs, built by scripts/build-memory-utility-bridge.mjs. Both functions are
 * fail-open: an error leaves the tool result and the prompt as they are.
 */
import { utilityEnabled } from '../../lib/memory-utility/observations.js';
import { resolveAnchoredProjectMemoryRoot, resolveMemoryUtilityRoot } from '../project-memory/root.js';
import { recordOwnerCorrection, recordPostTool } from './record.js';
import { offRecordMarkedSync } from '../../../scripts/lib/off-record-gate.mjs';
export async function recordPostToolEvent(input) {
    if (!utilityEnabled() || offRecordMarkedSync(input.sessionId))
        return;
    try {
        const { cwd, ...event } = input;
        await recordPostTool(resolveMemoryUtilityRoot(cwd), resolveAnchoredProjectMemoryRoot(cwd), event);
    }
    catch {
        // Fail-open: a failed observation never changes the tool result.
    }
}
export function recordOwnerCorrectionEvent(input) {
    if (!utilityEnabled() || offRecordMarkedSync(input.sessionId))
        return;
    try {
        recordOwnerCorrection(resolveMemoryUtilityRoot(input.cwd), resolveAnchoredProjectMemoryRoot(input.cwd), { sessionId: input.sessionId, prompt: input.prompt });
    }
    catch {
        // Fail-open: a failed observation never changes the prompt.
    }
}
