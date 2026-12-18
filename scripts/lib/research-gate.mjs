/**
 * Research gate, the marker side. With OMC_RESEARCH_GATE=1 the PostToolUse hook writes a per-session marker
 * (research-gate-state.json) when a research_* tool runs for a run that is still open, and removes it when the run is
 * closed or incomplete. The Stop hook reads the marker (checkResearchGate, added with the gate) and keeps the session
 * from ending while the run is open. Both sides do nothing unless the switch is on.
 */

import { existsSync, readFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { resolveOmcStateRoot, resolveSessionStatePathsForHook } from './state-root.mjs';

export const RESEARCH_GATE_STATE = 'research-gate';
const RESEARCH_TOOL_SUFFIXES = ['__research_start', '__research_exec', '__research_ledger', '__research_complete'];
const SESSION_ID_ALLOWLIST = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

/** The run id is a folder name: the same rule as validatePathSegment in src/tools/python-repl/paths.ts. */
export function isSafeResearchRunId(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return false;
  const normalized = value.normalize('NFC');
  return !(normalized.includes('..') || normalized.includes('/') || normalized.includes('\\') || normalized.includes('\0'));
}

function readJsonOrNull(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

function removeFile(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

/**
 * Writes or removes the marker of a session after a research_* tool call. Errors go to stderr and never reach the hook
 * output. The marker is refreshed for every call of the same run; its blocks count and progress mark are kept.
 */
export async function syncResearchGateMarker(directory, sessionId, toolName, toolInput, env = process.env) {
  if (env.OMC_RESEARCH_GATE !== '1') return;
  if (typeof toolName !== 'string' || !RESEARCH_TOOL_SUFFIXES.some((suffix) => toolName.endsWith(suffix))) return;
  const researchSessionID = toolInput?.researchSessionID;
  if (!isSafeResearchRunId(researchSessionID) || typeof sessionId !== 'string' || !SESSION_ID_ALLOWLIST.test(sessionId)) {
    return;
  }
  try {
    const omcRoot = await resolveOmcStateRoot(directory);
    const runDir = join(omcRoot, 'research', 'runs', researchSessionID);
    const run = readJsonOrNull(join(runDir, 'run.json'));
    const { writePath } = await resolveSessionStatePathsForHook(directory, RESEARCH_GATE_STATE, sessionId);
    const previous = readJsonOrNull(writePath);
    const sameRun = previous?.researchSessionID === researchSessionID;

    if (run?.status === 'closed' || run?.status === 'incomplete') {
      if (sameRun) removeFile(writePath);
      return;
    }
    if (run?.status !== 'active' && !existsSync(join(runDir, 'ledger.json'))) return;

    const marker = {
      researchSessionID,
      _meta: { sessionId },
      updatedAt: new Date().toISOString(),
      blocks: sameRun && Number.isInteger(previous.blocks) ? previous.blocks : 0,
      progressAtLastBlock: sameRun && Number.isInteger(previous.progressAtLastBlock) ? previous.progressAtLastBlock : 0,
    };
    atomicWriteFileSync(writePath, JSON.stringify(marker, null, 2));
  } catch (error) {
    process.stderr.write(`[research-gate] marker not updated: ${error?.message || error}\n`);
  }
}
