/**
 * Research gate. With OMC_RESEARCH_GATE=1 the PostToolUse hook keeps a per-session marker (research-gate-state.json) that
 * lists the open research runs of the session. A research_* call adds its run while the run is active, and a run that is
 * closed, incomplete, without run.json or older than 24 hours leaves the list. The Stop hook reads the marker
 * (checkResearchGate) and keeps the session from ending while an open run has blocks left. Both sides do nothing unless
 * the switch is on. The Stop decision lives here, once, for scripts/persistent-mode.mjs, the installed template and
 * checkPersistentModes (src/hooks/persistent-mode/index.ts) through research-gate.d.mts. A Stop blocks once per turn: the
 * re-entry of a continuation (stop_hook_active) is released before this check runs.
 */

import { readFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { Buffer } from 'buffer';
import process from 'process';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { resolveOmcStateRoot, resolveSessionStatePathsForHook } from './state-root.mjs';

// Marker shape: { _meta: { sessionId }, runs: [{ researchSessionID, updatedAt, blocks, progressAtLastBlock }] }.
// Any other shape, such as the former single-run marker, is no marker.
export const RESEARCH_GATE_STATE = 'research-gate';
const RESEARCH_TOOL_SUFFIXES = ['__research_start', '__research_exec', '__research_ledger', '__research_complete'];
const SESSION_ID_ALLOWLIST = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
// Per open run, a Stop blocks at most this many times without progress (a new notebook cell or ledger entry).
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

function runDirOf(omcRoot, runId) {
  return join(omcRoot, 'research', 'runs', runId);
}

function counter(value) {
  return Number.isInteger(value) ? value : 0;
}

/** The entries of a marker of this session, or null when the file is no marker of this session in the current shape. */
function markerRuns(marker, sessionId) {
  if (marker === null || typeof marker !== 'object') return null;
  if (marker._meta?.sessionId !== sessionId || !Array.isArray(marker.runs)) return null;
  return marker.runs.filter((entry) => entry !== null && typeof entry === 'object');
}

/** An entry written within the last 24 hours. */
function isFreshEntry(entry, now) {
  const updated = Date.parse(entry.updatedAt);
  return Number.isFinite(updated) && now - updated <= MARKER_MAX_AGE_MS;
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

/**
 * Names every open run, with the claims of that run that still lack a verdict. Past REASON_MAX_BYTES the claim ids go
 * first, then the last runs, and the count of runs left out is named instead.
 */
function blockReason(runs) {
  const shown = runs.map((run) => ({ runId: run.runId, unverdicted: [...run.unverdicted] }));
  const build = () => {
    const names = shown.map((run) => (run.unverdicted.length > 0
      ? `${run.runId} (no accepted or rejected verdict for ${run.unverdicted.join(', ')})`
      : run.runId));
    if (shown.length < runs.length) names.push(`${runs.length - shown.length} more`);
    return `[OMC research] Open runs are not finished: ${names.join('; ')}. Run research_ledger op=evaluate for each claim, ` +
      'then research_complete final=true for each run. To end without a final report, call research_complete final=false for each run.';
  };
  let reason = build();
  while (Buffer.byteLength(reason, 'utf8') > REASON_MAX_BYTES) {
    let withIds = null;
    for (const run of shown) if (run.unverdicted.length > 0) withIds = run;
    if (withIds) withIds.unverdicted.pop();
    else if (shown.length > 1) shown.pop();
    else break;
    reason = build();
  }
  return Buffer.byteLength(reason, 'utf8') > REASON_MAX_BYTES
    ? `[OMC research] ${runs.length} open research run(s) are not finished. Call research_complete final=false for each run to end them.`
    : reason;
}

/**
 * Writes or removes the marker of a session after a research_* tool call. Errors go to stderr and never reach the hook
 * output. The call's run is added while it is active and refreshed on every call; its blocks count and progress mark are
 * kept. The other entries stay while they are open, fresh and active; a second run is listed next to the first one.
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
    const run = readJsonOrNull(join(runDirOf(omcRoot, researchSessionID), 'run.json'));
    const { writePath } = await resolveSessionStatePathsForHook(directory, RESEARCH_GATE_STATE, sessionId);
    const now = Date.now();
    const previous = markerRuns(readJsonOrNull(writePath), sessionId) ?? [];
    const own = previous.find((entry) => entry.researchSessionID === researchSessionID);
    const runs = previous.filter((entry) => entry.researchSessionID !== researchSessionID
      && isFreshEntry(entry, now)
      && isSafeResearchRunId(entry.researchSessionID)
      && readJsonOrNull(join(runDirOf(omcRoot, entry.researchSessionID), 'run.json'))?.status === 'active');
    if (run?.status === 'active') {
      runs.push({
        researchSessionID,
        updatedAt: new Date(now).toISOString(),
        blocks: counter(own?.blocks),
        progressAtLastBlock: counter(own?.progressAtLastBlock),
      });
    }
    if (runs.length === 0) {
      removeFile(writePath);
      return;
    }
    atomicWriteFileSync(writePath, JSON.stringify({ _meta: { sessionId }, runs }, null, 2));
  } catch (error) {
    process.stderr.write(`[research-gate] marker not updated: ${error?.message || error}\n`);
  }
}

/**
 * The Stop decision of the research gate. null lets the Stop through. {decision: 'block', reason} keeps it open. The
 * open runs of the marker are checked; each block names every open run and counts one block against each run that has
 * blocks left. A run has three blocks without progress (a new notebook cell or ledger entry); a Stop is released with a
 * systemMessage once every open run has used them up. A run that is not active (closed by research_complete, or
 * incomplete) does not hold the Stop. Every read error releases the Stop.
 */
export async function checkResearchGate(directory, sessionId, env = process.env) {
  if (env.OMC_RESEARCH_GATE !== '1') return null;
  if (typeof sessionId !== 'string' || !SESSION_ID_ALLOWLIST.test(sessionId)) return null;
  try {
    const { readPath, writePath } = await resolveSessionStatePathsForHook(directory, RESEARCH_GATE_STATE, sessionId);
    const entries = markerRuns(readJsonOrNull(readPath), sessionId);
    if (entries === null) return null;

    const omcRoot = await resolveOmcStateRoot(directory);
    const now = Date.now();
    const open = [];
    for (const entry of entries) {
      if (!isFreshEntry(entry, now) || !isSafeResearchRunId(entry.researchSessionID)) continue;
      const runId = entry.researchSessionID;
      const runDir = runDirOf(omcRoot, runId);
      if (readJsonOrNull(join(runDir, 'run.json'))?.status !== 'active') continue;
      const notebook = readJsonOrNull(join(runDir, 'notebook.ipynb'));
      if (!Array.isArray(notebook?.cells)) continue;
      const ledger = readJsonOrNull(join(runDir, 'ledger.json')) ?? { claims: [], evidence: [] };
      if (!Array.isArray(ledger.claims) || !Array.isArray(ledger.evidence)) continue;

      const progress = notebook.cells.length + ledger.claims.length + ledger.evidence.length;
      const progressAtLastBlock = counter(entry.progressAtLastBlock);
      open.push({
        runId,
        updatedAt: entry.updatedAt,
        progress,
        progressAtLastBlock,
        blocks: progress > progressAtLastBlock ? 0 : counter(entry.blocks),
        unverdicted: ledger.claims.filter((claim) => !hasFinalVerdict(claim, ledger.evidence)).map((claim) => claim.id),
      });
    }
    if (open.length === 0) return null;

    if (!open.some((run) => run.blocks < MAX_BLOCKS_WITHOUT_PROGRESS)) {
      return {
        decision: 'release',
        systemMessage: `[OMC research] Stop released: ${open.map((run) => `run ${run.runId} was blocked ${run.blocks} times with no new notebook cell or ledger entry`).join('; ')}.`,
      };
    }
    const runs = open.map((run) => (run.blocks < MAX_BLOCKS_WITHOUT_PROGRESS
      ? { researchSessionID: run.runId, updatedAt: run.updatedAt, blocks: run.blocks + 1, progressAtLastBlock: run.progress }
      : { researchSessionID: run.runId, updatedAt: run.updatedAt, blocks: run.blocks, progressAtLastBlock: run.progressAtLastBlock }));
    atomicWriteFileSync(writePath, JSON.stringify({ _meta: { sessionId }, runs }, null, 2));
    return { decision: 'block', reason: blockReason(open) };
  } catch (error) {
    process.stderr.write(`[research-gate] Stop released: ${error?.message || error}\n`);
    return null;
  }
}
