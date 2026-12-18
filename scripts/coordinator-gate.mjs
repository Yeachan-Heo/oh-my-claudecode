#!/usr/bin/env node
/* global process, setTimeout */
/**
 * Hook entry of a coordinated session. It is written into the --settings file of a session the session
 * coordinator starts: `command` is the node binary and `args` are this file and a mode. It is not run through run.cjs,
 * so it has no 60 s runner ceiling; the hook timeout comes from the settings file.
 *
 *   node coordinator-gate.mjs register       SessionStart: records session_registered
 *   node coordinator-gate.mjs stop-failure   StopFailure: records turn_failed with the error of the turn
 *   node coordinator-gate.mjs question       PreToolUse (AskUserQuestion): asks the controller and waits for its answer
 *   node coordinator-gate.mjs permission     PermissionRequest: asks the controller and waits for its decision
 *
 * The gate waits with its own deadline (590 s by default, OMC_COORDINATOR_GATE_DEADLINE_MS for tests), which is below the
 * hook timeout of the settings file. With no answer by then it records question_expired or permission_expired and exits 0
 * without a decision, so the session shows the prompt to the user as it would without the coordinator.
 * Without OMC_COORDINATOR_SESSION_KEY the script does nothing. It always exits 0.
 */
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { maskSecrets } from './lib/jev-mask.mjs';
import { appendCoordinatorEvent, coordinatorGatePath, coordinatorAnswerPath, coordinatorPermissionPath, writeCoordinatorFile } from './lib/coordinator-events.mjs';

const MODES = new Set(['register', 'stop-failure', 'question', 'permission']);
const DEFAULT_DEADLINE_MS = 590_000;
const POLL_MS = 100;

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function parseInput(text) {
  if (!text.trim()) return null;
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

const text = (value) => (typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value));

function deadlineMs() {
  const configured = Number(process.env.OMC_COORDINATOR_GATE_DEADLINE_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_DEADLINE_MS;
}

// Polls for a file the controller writes; resolves with its parsed content, or null at the deadline.
async function waitForFile(path, deadline) {
  for (;;) {
    if (existsSync(path)) {
      try {
        return JSON.parse(readFileSync(path, 'utf8'));
      } catch {
        // written by the controller in the middle of a write: read again
      }
    }
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

async function runQuestion(input, key) {
  const questions = Array.isArray(input.tool_input?.questions) ? input.tool_input.questions : null;
  if (!questions || questions.length === 0) return null;
  const id = randomUUID();
  const sessionId = input.session_id ?? key;
  // The record the controller reads to find the question and its options: written before the event, so a listed question can be answered.
  writeCoordinatorFile(coordinatorGatePath(id), { id, key, type: 'question', questions });
  appendCoordinatorEvent(key, { type: 'question', id, session_id: sessionId, questions });
  const answer = await waitForFile(coordinatorAnswerPath(id), Date.now() + deadlineMs());
  if (!answer) {
    appendCoordinatorEvent(key, { type: 'question_expired', id, session_id: sessionId });
    return null;
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput: { ...input.tool_input, questions, answers: answer.answers },
    },
  };
}

async function runPermission(input, key) {
  const id = randomUUID();
  const sessionId = input.session_id ?? key;
  writeCoordinatorFile(coordinatorGatePath(id), { id, key, type: 'permission', tool_name: text(input.tool_name) });
  appendCoordinatorEvent(key, { type: 'permission_request', id, session_id: sessionId, tool_name: text(input.tool_name), tool_input: input.tool_input ?? {} });
  appendCoordinatorEvent(key, { type: 'action_needed', id, session_id: sessionId, kind: 'permission', tool_name: text(input.tool_name) });
  const decision = await waitForFile(coordinatorPermissionPath(id), Date.now() + deadlineMs());
  if (!decision) {
    appendCoordinatorEvent(key, { type: 'permission_expired', id, session_id: sessionId });
    return null;
  }
  const body = { behavior: decision.behavior === 'deny' ? 'deny' : 'allow' };
  if (typeof decision.message === 'string' && decision.message !== '') body.message = decision.message;
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: body } };
}

/** Runs one gate. Returns the hook output object to print, or null for no decision. */
export async function runGate(mode, input, key) {
  if (!MODES.has(mode) || !input || !key) return null;
  if (mode === 'question') return runQuestion(input, key);
  if (mode === 'permission') return runPermission(input, key);
  const sessionId = input.session_id ?? input.sessionId ?? key;
  if (mode === 'register') {
    appendCoordinatorEvent(key, { type: 'session_registered', session_id: sessionId, cwd: text(input.cwd) });
    return null;
  }
  // stop-failure: the host's error code of the turn, and its details when given (both masked, bounded).
  appendCoordinatorEvent(key, {
    type: 'turn_failed',
    session_id: sessionId,
    error: maskSecrets(text(input.error)).slice(0, 500),
    detail: maskSecrets(text(input.error_details)).slice(0, 2000),
  });
  return null;
}

async function main() {
  const input = parseInput(await readStdin());
  const output = await runGate(process.argv[2], input, process.env.OMC_COORDINATOR_SESSION_KEY?.trim());
  if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}

// exitCode, not process.exit: a process.exit after a write to a pipe can cut the hook output short.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => { process.exitCode = code; }, () => { process.exitCode = 0; });
}

