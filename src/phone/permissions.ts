/**
 * Spoken consent for irreversible actions of the phone session, TypeScript side. The session's PermissionRequest hook
 * is recorded by the coordinator's gate; this module lists the open requests of the phone session, names the kind of
 * each action by the phone gate's table (scripts/phone-gate.mjs), and exchanges one question and one answer with the voice process through two files in the
 * bridge folder. The voice process reads the question and decides it (scripts/phone/consent.py); bridge.py writes
 * the answer. The supervisor (src/phone/supervisor.ts) drives the exchange.
 *
 * The question carries only the request id, the kind and a description. The command and the tool input never reach the
 * question file, so the voice process never reads them aloud.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isCoordinatorKey } from '../../scripts/lib/coordinator-events.mjs';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { decidePermission, listPermissionRequests } from '../coordinator/gates.js';
import { ASKED_KINDS, classifyIrreversible } from '../../scripts/phone-gate.mjs';
import { phonePaths } from './paths.js';

/** The kinds of consent the voice process knows; the same spelling as KINDS in scripts/phone/consent.py. */
export const CONSENT_KINDS = ['message', 'payment', 'delete', 'production_stop', 'publish'] as const;
export type ConsentKind = (typeof CONSENT_KINDS)[number];

/** The question the supervisor writes for the voice process, and the answer bridge.py writes back. */
export const PERMISSION_QUESTION_FILE = 'permission-question';
export const PERMISSION_ANSWER_FILE = 'permission-answer';

/** The longest description the voice process reads aloud. */
const DESCRIPTION_MAX_CHARS = 200;

const SESSION_KEY_FILE = 'session-key';

/**
 * The coordinator key of one purpose of the phone session: the call, or a trial. Created on first use and kept in a 0600 file
 * of its own, so every start reads the same key. The call is the default.
 */
export function phoneSessionKey(purpose: 'call' | 'try' = 'call'): string {
  const file = join(phonePaths().root, purpose === 'call' ? SESSION_KEY_FILE : `${SESSION_KEY_FILE}-${purpose}`);
  if (existsSync(file)) {
    const stored = readFileSync(file, 'utf8').trim();
    if (isCoordinatorKey(stored)) return stored;
  }
  const key = randomUUID();
  mkdirSync(phonePaths().root, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(file, `${key}\n`, undefined, undefined, true);
  return key;
}

export interface PermissionRequest {
  requestId: string;
  toolName: string;
  toolInput: unknown;
}

export interface PermissionQuestion {
  /** The request the answer decides. */
  id: string;
  kind: ConsentKind;
  /** What the action is, in the session's own words. Empty when the session gave none. */
  description: string;
}

export interface PermissionAnswer {
  id: string;
  allowed: boolean;
  /** The reason the voice process gives: yes, refused, early, timeout, interrupted or hangup. */
  reason: string;
}

/** The coordinator as the phone sees it: list the open requests of a session, and decide one. */
export interface PermissionPort {
  /** The open permission requests of the phone session. Throws when the coordinator cannot be read. */
  list(): PermissionRequest[];
  /** Allows or denies one request. Throws when the coordinator refuses the decision, for example after it expired. */
  decide(requestId: string, allowed: boolean, message: string): void;
}

/** The two files of the exchange in the bridge folder. */
export interface PermissionExchange {
  /** Removes an earlier answer, then writes the question. */
  ask(question: PermissionQuestion): void;
  /** The answer written for the open question, or null when none is written yet. Throws when the file is not valid. */
  answer(): PermissionAnswer | null;
  /** Whether the question file is there. */
  questionOpen(): boolean;
  /** Removes the question and the answer. */
  clear(): void;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function commandOf(toolInput: unknown): string | null {
  const command = recordOf(toolInput)?.command;
  return typeof command === 'string' ? command : null;
}

function isConsentKind(name: string | undefined): name is ConsentKind {
  return (CONSENT_KINDS as readonly string[]).includes(name ?? '');
}

/**
 * The kind of an irreversible action, by the table of the phone gate (ASKED_KINDS). Null for a tool the gate does not ask
 * about, and for a call the gate cannot read: neither is put to the owner.
 */
export function consentKindOf(toolName: string, toolInput: unknown): ConsentKind | null {
  let kind: ReturnType<typeof classifyIrreversible>;
  try {
    kind = classifyIrreversible({ toolName, toolInput }, null);
  } catch {
    return null;
  }
  const name = kind === null ? undefined : ASKED_KINDS.get(kind);
  return isConsentKind(name) ? name : null;
}

/** The description the session wrote for the action (Bash `description`), shortened. A description that repeats the command is dropped. */
function descriptionOf(toolInput: unknown): string {
  const text = recordOf(toolInput)?.description;
  if (typeof text !== 'string') return '';
  const clean = text.replace(/\s+/g, ' ').trim().slice(0, DESCRIPTION_MAX_CHARS);
  const command = commandOf(toolInput)?.trim() ?? '';
  if (command !== '' && clean.includes(command)) return '';
  return clean;
}

/** The question for a request, or null when the request is not an irreversible action. */
export function questionOf(request: PermissionRequest): PermissionQuestion | null {
  const kind = consentKindOf(request.toolName, request.toolInput);
  if (kind === null) return null;
  return { id: request.requestId, kind, description: descriptionOf(request.toolInput) };
}

interface CoordinatorCalls {
  listPermissionRequests(session: string): Record<string, unknown>;
  decidePermission(args: Record<string, unknown>): Record<string, unknown>;
}

/**
 * The requests of a coordinator list. An entry without an id cannot be decided and is left out. An entry without a tool name
 * is kept with an empty name, which the desk refuses at once, so one malformed entry does not hold up the others.
 */
function requestsOf(result: Record<string, unknown>): PermissionRequest[] {
  const items = result.requests;
  if (!Array.isArray(items)) throw new Error('the coordinator returned no request list');
  const requests: PermissionRequest[] = [];
  for (const item of items) {
    const record = recordOf(item);
    if (record === null || typeof record.request_id !== 'string') continue;
    const toolName = typeof record.tool_name === 'string' ? record.tool_name : '';
    requests.push({ requestId: record.request_id, toolName, toolInput: record.tool_input });
  }
  return requests;
}

/** The port over the coordinator's gates of one session key. The calls default to the real coordinator functions. */
export function coordinatorPermissions(
  sessionKey: string,
  calls: CoordinatorCalls = { listPermissionRequests, decidePermission },
): PermissionPort {
  return {
    list: () => requestsOf(calls.listPermissionRequests(sessionKey)),
    decide(requestId, allowed, message) {
      calls.decidePermission(
        allowed ? { request_id: requestId, decision: 'allow' } : { request_id: requestId, decision: 'deny', message },
      );
    },
  };
}

function parseAnswer(text: string): PermissionAnswer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Raised without the cause: a parser error can quote the file, and the file holds the owner's answer.
    throw new Error('the permission answer is not JSON');
  }
  const data = recordOf(parsed);
  if (data === null || typeof data.id !== 'string' || typeof data.allowed !== 'boolean' || typeof data.reason !== 'string') {
    throw new Error('the permission answer has the wrong fields');
  }
  return { id: data.id, allowed: data.allowed, reason: data.reason };
}

/** The exchange through the two files of the bridge folder. The files are 0600 and written in one step. */
export function bridgeExchange(bridgeDir: string): PermissionExchange {
  const questionFile = join(bridgeDir, PERMISSION_QUESTION_FILE);
  const answerFile = join(bridgeDir, PERMISSION_ANSWER_FILE);
  return {
    ask(question) {
      mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
      rmSync(answerFile, { force: true });
      const body = JSON.stringify({ id: question.id, kind: question.kind, description: question.description });
      atomicWriteFileSync(questionFile, body, undefined, undefined, true);
    },
    answer() {
      if (!existsSync(answerFile)) return null;
      return parseAnswer(readFileSync(answerFile, 'utf8'));
    },
    questionOpen: () => existsSync(questionFile),
    clear() {
      rmSync(questionFile, { force: true });
      rmSync(answerFile, { force: true });
    },
  };
}
