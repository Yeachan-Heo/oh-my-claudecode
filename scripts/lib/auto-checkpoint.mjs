// Automatic checkpoints, driven by the UserPromptSubmit and PreToolUse hooks (OMC_AUTO_CHECKPOINT=1).
//
// The hook scripts read the switch before this module is loaded, so with the switch off the hooks start no extra work.
// The per-turn state lives in <stateDir>/sessions/<session>/auto-checkpoint.json:
//   turn        number of the turn (the count of prompts in the session)
//   prompt      the first 80 characters of the prompt, masked
//   snapshots   "<turn>:<agent>" keys that already have a checkpoint

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { maskSecrets } from './jev-mask.mjs';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash']);
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const PROMPT_CHARS = 80;
const SNAPSHOT_TIMEOUT_MS = 8000;
const CHECKPOINT_MODULE = new URL('../../dist/features/checkpoint/index.js', import.meta.url);

function statePath(stateDir, sessionId) {
  return join(stateDir, 'sessions', sessionId, 'auto-checkpoint.json');
}

function readState(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function writeState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state));
  renameSync(tmp, path);
}

/** Checkpoint label part for the agent: the agent id when the call comes from a subagent, otherwise "main". */
function agentLabel(agentId) {
  if (typeof agentId !== 'string') return 'main';
  const safe = agentId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
  return safe || 'main';
}

/** UserPromptSubmit: start a new turn of the session and record its prompt. */
export async function onTurn({ sessionId, prompt, stateDir }) {
  if (!SESSION_ID.test(sessionId) || typeof prompt !== 'string') return;
  const path = statePath(stateDir, sessionId);
  const previous = readState(path);
  const masked = maskSecrets(prompt).replace(/\s+/g, ' ').trim();
  writeState(path, {
    turn: (previous?.turn ?? 0) + 1,
    prompt: masked.slice(0, PROMPT_CHARS),
    snapshots: [],
  });
}

/**
 * PreToolUse: before a write tool runs, take one checkpoint per turn and agent. Fail-open: the tool runs whatever
 * happens here.
 */
export async function onPreTool({ sessionId, toolName, agentId, cwd, stateDir }) {
  if (!SESSION_ID.test(sessionId) || !WRITE_TOOLS.has(toolName)) return;
  const path = statePath(stateDir, sessionId);
  const state = readState(path);
  if (!state || !Number.isInteger(state.turn)) return;

  const agent = agentLabel(agentId);
  const key = `${state.turn}:${agent}`;
  const snapshots = Array.isArray(state.snapshots) ? state.snapshots : [];
  if (snapshots.includes(key)) return;
  // The key is recorded before the snapshot: a failed or slow snapshot is not retried by every later tool call.
  state.snapshots = [...snapshots, key];
  writeState(path, state);

  const checkpoint = await import(CHECKPOINT_MODULE.href);
  const label = `auto t${state.turn} ${agent}: ${state.prompt}`;
  checkpoint.createCheckpoint(cwd, label, { shadowFallback: true, skipIfUnchanged: true, timeoutMs: SNAPSHOT_TIMEOUT_MS });
  checkpoint.pruneCheckpoints(cwd, { prefix: 'auto ', ...checkpoint.autoCheckpointLimits(), shadowFallback: true });
}
