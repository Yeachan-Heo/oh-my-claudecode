/**
 * Research gate. With OMC_RESEARCH_GATE=1 the PostToolUse hook writes a per-session marker (research-gate-state.json)
 * when a research_* tool runs for a run that is still open, and removes it when the run is closed or incomplete. The
 * Stop hook reads the marker (checkResearchGate) and keeps the session from ending while the run is open. Both sides do
 * nothing unless the switch is on. The Stop decision lives here, once, for scripts/persistent-mode.mjs, the installed
 * template and checkPersistentModes (src/hooks/persistent-mode/index.ts) through research-gate.d.mts. A Stop blocks once
 * per turn: the re-entry of a continuation (stop_hook_active) is released before this check runs.
 */

import { existsSync, readFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { Buffer } from 'buffer';
import process from 'process';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { resolveOmcStateRoot, resolveSessionStatePathsForHook } from './state-root.mjs';

export const RESEARCH_GATE_STATE = 'research-gate';
const RESEARCH_TOOL_SUFFIXES = ['__research_start', '__research_exec', '__research_ledger', '__research_complete'];
const SESSION_ID_ALLOWLIST = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
// Across turns, a Stop blocks at most this many times without progress (a new notebook cell or ledger entry); the next Stop is released.
const MAX_BLOCKS_WITHOUT_PROGRESS = 3;
const MARKER_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const REASON_MAX_BYTES = 500;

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
 * output. The marker is refreshed for every call of the same run; its blocks count and progress mark are kept. A marker
 * of another run that is still open is kept as it is: a call of a second run neither replaces nor removes it.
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
    if (!sameRun && isUsableMarker(previous, sessionId) && isSafeResearchRunId(previous.researchSessionID)
      && readJsonOrNull(join(omcRoot, 'research', 'runs', previous.researchSessionID, 'run.json'))?.status === 'active') {
      return;
    }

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

/** A marker of this session, written within the last 24 hours. */
function isUsableMarker(marker, sessionId) {
  if (marker === null || typeof marker !== 'object') return false;
  if (marker._meta?.sessionId !== sessionId) return false;
  const updated = Date.parse(marker.updatedAt);
  return Number.isFinite(updated) && Date.now() - updated <= MARKER_MAX_AGE_MS;
}

/**
 * A claim has a final verdict when the last evaluate (research_ledger op=evaluate) says accepted or rejected and no
 * evidence was added after it. The verdict is read from the ledger; the rules are not repeated here.
 */
function hasFinalVerdict(claim, evidence) {
  const evaluation = claim.evaluation;
  if (evaluation?.finalVerdict !== 'accepted' && evaluation?.finalVerdict !== 'rejected') return false;
  const evaluatedAt = Date.parse(evaluation.evaluatedAt);
  if (!Number.isFinite(evaluatedAt)) return false;
  return evidence
    .filter((entry) => entry.claimId === claim.id)
    .every((entry) => Date.parse(entry.addedAt) <= evaluatedAt);
}

function blockReason(runId, status, unverdicted) {
  const ids = [...unverdicted];
  const build = () => {
    const parts = [];
    if (status === 'active') parts.push('the run is still active');
    if (ids.length > 0) parts.push(`no accepted or rejected verdict for ${ids.join(', ')}`);
    return `[OMC research] Run ${runId} is not finished: ${parts.join('; ')}. Run research_ledger op=evaluate for each claim, ` +
      'then research_complete final=true. To end without a final report, call research_complete final=false.';
  };
  let reason = build();
  while (Buffer.byteLength(reason, 'utf8') > REASON_MAX_BYTES && ids.length > 0) {
    ids.pop();
    reason = build();
  }
  return Buffer.byteLength(reason, 'utf8') > REASON_MAX_BYTES
    ? '[OMC research] The research run is not finished. Call research_complete final=false to end it.'
    : reason;
}

/**
 * The Stop decision of the research gate. null lets the Stop through. {decision: 'block', reason} keeps it open. Each block
 * is counted in the marker; across turns, three blocks without progress release the Stop with a systemMessage. A run
 * that is not active (closed by research_complete, or incomplete) lets the Stop through: its closing call already removed
 * the marker, and research_complete refuses final=true while a claim is uncertain. Every read error releases the Stop.
 */
export async function checkResearchGate(directory, sessionId, env = process.env) {
  if (env.OMC_RESEARCH_GATE !== '1') return null;
  if (typeof sessionId !== 'string' || !SESSION_ID_ALLOWLIST.test(sessionId)) return null;
  try {
    const { readPath, writePath } = await resolveSessionStatePathsForHook(directory, RESEARCH_GATE_STATE, sessionId);
    const marker = readJsonOrNull(readPath);
    if (!isUsableMarker(marker, sessionId) || !isSafeResearchRunId(marker.researchSessionID)) return null;
    const runId = marker.researchSessionID;

    const omcRoot = await resolveOmcStateRoot(directory);
    const runDir = join(omcRoot, 'research', 'runs', runId);
    const run = readJsonOrNull(join(runDir, 'run.json'));
    if (run?.status !== 'active') return null;
    const notebook = readJsonOrNull(join(runDir, 'notebook.ipynb'));
    if (!Array.isArray(notebook?.cells)) return null;
    const ledger = readJsonOrNull(join(runDir, 'ledger.json')) ?? { claims: [], evidence: [] };
    if (!Array.isArray(ledger.claims) || !Array.isArray(ledger.evidence)) return null;
    const unverdicted = ledger.claims.filter((claim) => !hasFinalVerdict(claim, ledger.evidence)).map((claim) => claim.id);

    const progress = notebook.cells.length + ledger.claims.length + ledger.evidence.length;
    const progressAtLastBlock = Number.isInteger(marker.progressAtLastBlock) ? marker.progressAtLastBlock : 0;
    let blocks = Number.isInteger(marker.blocks) ? marker.blocks : 0;
    if (progress > progressAtLastBlock) blocks = 0;
    if (blocks >= MAX_BLOCKS_WITHOUT_PROGRESS) {
      return {
        decision: 'release',
        systemMessage: `[OMC research] Stop released: run ${runId} was blocked ${blocks} times with no new notebook cell or ledger entry.`,
      };
    }
    atomicWriteFileSync(writePath, JSON.stringify({ ...marker, blocks: blocks + 1, progressAtLastBlock: progress }, null, 2));
    return { decision: 'block', reason: blockReason(runId, run.status, unverdicted) };
  } catch (error) {
    process.stderr.write(`[research-gate] Stop released: ${error?.message || error}\n`);
    return null;
  }
}
