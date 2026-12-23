import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  coordinatorAnswerPath,
  coordinatorGatePath,
  coordinatorPermissionPath,
  isCoordinatorKey,
  writeCoordinatorFileOnce,
} from '../../scripts/lib/coordinator-events.mjs';
import { CoordinatorError } from './envelope.js';
import { readAllEvents, type CoordinatorEvent } from './events.js';
import { maskSecrets } from '../../scripts/lib/jev-mask.mjs';
import { findEntry, readRegistry } from './registry.js';

/**
 * Approval gates of a coordinated session. The session's settings file runs scripts/coordinator-gate.mjs for two
 * hooks: AskUserQuestion (PreToolUse, mode question) and PermissionRequest (mode permission). The gate records a
 * pending question or request in the event log and waits for the controller's answer or decision. The tools here are
 * the controller's side: list the open items, answer a question, decide a request.
 */

/** Gate hook timeout in seconds; the gate ends itself earlier (590 s), so the host timeout is the outer bound. */
export const GATE_HOOK_TIMEOUT_SECONDS = 600;

export type GateMode = 'register' | 'stop-failure' | 'question' | 'permission';

/** Absolute path of scripts/coordinator-gate.mjs in the package this module belongs to. */
export function resolveGateScript(fromDir: string = dirname(fileURLToPath(import.meta.url))): string {
  let dir = resolve(fromDir);
  for (let depth = 0; depth < 5; depth++) {
    const candidate = join(dir, 'scripts', 'coordinator-gate.mjs');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('scripts/coordinator-gate.mjs was not found next to the session coordinator');
}

export interface GateHook {
  type: 'command';
  command: string;
  args: string[];
  timeout: number;
  matcher?: string;
}

/** The settings hook of one gate: the node binary, the gate script and the mode. */
export function gateHook(mode: GateMode, timeoutSeconds: number, gateScript: string = resolveGateScript()): GateHook {
  return { type: 'command', command: process.execPath, args: [gateScript, mode], timeout: timeoutSeconds };
}

/**
 * The settings `hooks` block of a coordinated session. SessionStart registers the session, StopFailure records a failed
 * turn, PreToolUse on AskUserQuestion and PermissionRequest (any tool) are the approval gates.
 */
export function coordinatedSessionHooks(gateScript: string = resolveGateScript()): Record<string, Array<{ matcher?: string; hooks: GateHook[] }>> {
  return {
    SessionStart: [{ hooks: [gateHook('register', 30, gateScript)] }],
    StopFailure: [{ hooks: [gateHook('stop-failure', 30, gateScript)] }],
    PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [gateHook('question', GATE_HOOK_TIMEOUT_SECONDS, gateScript)] }],
    PermissionRequest: [{ matcher: '*', hooks: [gateHook('permission', GATE_HOOK_TIMEOUT_SECONDS, gateScript)] }],
  };
}

interface PendingGate {
  id: string;
  key: string;
  type: 'question' | 'permission';
  questions?: Array<{ question: string; multiSelect?: boolean; options?: Array<{ label: string }> }>;
  tool_name?: string;
}

function requireText(value: unknown, code: string, message: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new CoordinatorError(code, message);
  return value;
}

/** The pending record of a gate item, or a not-found refusal. */
function pendingOf(id: string, type: PendingGate['type'], notFound: string): PendingGate {
  if (!isCoordinatorKey(id)) throw new CoordinatorError(notFound, `no open ${type} ${id}`);
  const path = coordinatorGatePath(id);
  if (!existsSync(path)) throw new CoordinatorError(notFound, `no open ${type} ${id}`);
  let record: PendingGate;
  try {
    record = JSON.parse(readFileSync(path, 'utf8')) as PendingGate;
  } catch {
    throw new CoordinatorError(notFound, `no open ${type} ${id}`);
  }
  if (record.type !== type) throw new CoordinatorError(notFound, `no open ${type} ${id}`);
  return record;
}

/** Publishes an answer or decision exactly once: a writer that finds the file already there (a concurrent controller) is refused. */
function writeOnce(path: string, value: unknown, code: string, message: string): void {
  try {
    writeCoordinatorFileOnce(path, value);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new CoordinatorError(code, message);
    throw error;
  }
}

function expiredIds(events: CoordinatorEvent[], expiredType: string): Set<string> {
  return new Set(events.filter((event) => event.type === expiredType && typeof event.id === 'string').map((event) => String(event.id)));
}

/** The registry entry of a session when it is a registered session (no gates), else undefined. */
function registeredEntry(session: string) {
  const entry = findEntry(readRegistry(), session);
  return entry?.registered ? entry : undefined;
}

function keyOf(session: string): string {
  const entry = findEntry(readRegistry(), session);
  if (entry) return entry.key;
  if (isCoordinatorKey(session)) return session;
  throw new CoordinatorError('session_not_found', `no registered session ${session}`);
}

export function listQuestions(session: string): Record<string, unknown> {
  if (registeredEntry(session)) return { questions: [], gates: false };
  const key = keyOf(session);
  const events = readAllEvents(key);
  const closed = expiredIds(events, 'question_expired');
  const questions = events
    .filter((event) => event.type === 'question' && typeof event.id === 'string' && !closed.has(String(event.id)) && !existsSync(coordinatorAnswerPath(String(event.id))))
    .map((event) => ({ question_id: event.id, questions: event.questions, created_at: event.created_at }));
  return { questions, gates: true };
}

export function listPermissionRequests(session: string): Record<string, unknown> {
  if (registeredEntry(session)) return { requests: [], gates: false };
  const key = keyOf(session);
  const events = readAllEvents(key);
  const closed = expiredIds(events, 'permission_expired');
  const requests = events
    .filter((event) => event.type === 'permission_request' && typeof event.id === 'string' && !closed.has(String(event.id)) && !existsSync(coordinatorPermissionPath(String(event.id))))
    .map((event) => ({ request_id: event.id, tool_name: event.tool_name, tool_input: event.tool_input, created_at: event.created_at }));
  return { requests, gates: true };
}

/** Answers an open question. The labels must be options of the question; a question is answered once. */
export function submitAnswer(args: Record<string, unknown>): Record<string, unknown> {
  const id = requireText(args.question_id, 'question_id_required', 'question_id is required');
  const answers = args.answers;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) throw new CoordinatorError('answers_required', 'answers is an object: question text to the chosen label');
  const pending = pendingOf(id, 'question', 'question_not_found');
  const events = readAllEvents(pending.key);
  if (expiredIds(events, 'question_expired').has(id)) throw new CoordinatorError('question_expired', 'the question was not answered in time');
  if (existsSync(coordinatorAnswerPath(id))) throw new CoordinatorError('already_resolved', 'the question was already answered');
  const record = answers as Record<string, unknown>;
  const resolved: Record<string, string | string[]> = {};
  for (const question of pending.questions ?? []) {
    // The controller reads a question and its labels masked (list_questions), so an answer may name either form.
    const name = [question.question, maskSecrets(question.question)].find((candidate) => record[candidate] !== undefined);
    const value = name === undefined ? undefined : record[name];
    const labels = Array.isArray(value) ? value : [value];
    if (value === undefined || labels.length === 0) throw new CoordinatorError('invalid_answer', `no answer for "${question.question}"`);
    if (!question.multiSelect && labels.length > 1) throw new CoordinatorError('invalid_option', `"${question.question}" takes one label`);
    const options = question.options ?? [];
    // The answer is stored with the original label, which is the one the host's question carries.
    const chosen = labels.map((label) => {
      const option = options.find((item) => typeof label === 'string' && (item.label === label || maskSecrets(item.label) === label));
      if (!option) throw new CoordinatorError('invalid_option', `"${String(label)}" is not an option of "${question.question}"`);
      return option.label;
    });
    resolved[question.question] = Array.isArray(value) ? chosen : chosen[0];
  }
  writeOnce(coordinatorAnswerPath(id), { answers: resolved, answered_at: new Date().toISOString() }, 'already_resolved', 'the question was already answered');
  return { accepted: true, question_id: id };
}

/** Allows or denies an open permission request. A request is decided once. */
export function decidePermission(args: Record<string, unknown>): Record<string, unknown> {
  const id = requireText(args.request_id, 'request_id_required', 'request_id is required');
  const decision = args.decision;
  if (decision !== 'allow' && decision !== 'deny') throw new CoordinatorError('decision_invalid', 'decision is allow or deny');
  const message = typeof args.message === 'string' && args.message !== '' ? args.message : undefined;
  const pending = pendingOf(id, 'permission', 'request_not_found');
  const events = readAllEvents(pending.key);
  if (expiredIds(events, 'permission_expired').has(id)) throw new CoordinatorError('permission_expired', 'the request was not decided in time');
  if (existsSync(coordinatorPermissionPath(id))) throw new CoordinatorError('already_resolved', 'the request was already decided');
  writeOnce(coordinatorPermissionPath(id), { behavior: decision, ...(message ? { message } : {}), decided_at: new Date().toISOString() }, 'already_resolved', 'the request was already decided');
  return { decided: true, request_id: id, behavior: decision };
}
