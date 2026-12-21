/**
 * Background delivery of the recall hook (OMC_MEMORY_RECALL_DELIVERY=async, with OMC_MEMORY_RECALL=on).
 *
 * The prompt hook starts one detached worker per prompt and waits a short time (OMC_RECALL_WAIT_MS) for it. The worker
 * writes its answer into a handle file per session. The hook delivers the answer when it is in time, and otherwise its own
 * fast answer (recall.ts, deterministic); the answer of a late worker is delivered at the next PostToolUse, once.
 * A new prompt stops the worker of the previous prompt, but only when the process still has the start identity recorded
 * in the handle: a PID that was reused by another process is never signalled.
 */

import { createHash, randomUUID } from 'crypto';
import { spawn } from 'child_process';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { strictProcessStartIdentityForPlatform } from '../../team/team-owner-epoch.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { loadApprovedCandidates, overlapScore, wordsOf, type Candidate } from './candidates.js';
import { recalledBlock, cpSlice, type MemoryItem } from './format.js';
import { isPastQuestion, recallGate, recallMode, sanitizeQuery } from './gate.js';
import { appendRecallFailed } from './log.js';
import { dedupedRecently, MAX_ITEMS, MIN_HIT } from './recall.js';
import { readState, writeState } from './state.js';
import { selectWithModel, selectorModel, type ModelRunner } from './selector.js';

const DEFAULT_WAIT_MS = 100;
const MAX_WAIT_MS = 5000;
const POLL_MS = 10;
const PREVIEW_CHARS = 220;

/** The handle of one session: the last prompt's worker, its answer when settled, and whether that answer is delivered. */
export interface RecallHandle {
  runId: string;
  pid: number | null;
  procStart: string | null;
  startedAt: string;
  settledAt: string | null;
  consumed: boolean;
  /** The framed text to inject, or null when the worker found nothing. */
  context: string | null;
}

/** OMC_MEMORY_RECALL_DELIVERY: async only when set to async; anything else is sync. */
export function recallDeliveryAsync(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.OMC_MEMORY_RECALL_DELIVERY ?? '').trim().toLowerCase() === 'async';
}

/** OMC_RECALL_WORKER=1 marks the worker process: it never starts another worker. */
export function isRecallWorker(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.OMC_RECALL_WORKER ?? '').trim() === '1';
}

/** Whether the prompt hook starts the worker: async delivery with the recall switch on, and not inside a worker. */
export function recallAsyncOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return recallDeliveryAsync(env) && recallMode(env) === 'on' && !isRecallWorker(env);
}

/** OMC_RECALL_WAIT_MS: how long the prompt hook waits for its worker, in milliseconds (0 to 5000, default 100). */
export function recallWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env.OMC_RECALL_WAIT_MS ?? '').trim();
  if (raw === '') return DEFAULT_WAIT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) return DEFAULT_WAIT_MS;
  return Math.min(value, MAX_WAIT_MS);
}

/** The handle file of a session: <state>/state/recall/<session>.json. The name is hashed, so any session id is safe. */
export function recallHandlePath(root: string, sessionId: string): string {
  const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
  return join(getOmcRoot(root), 'state', 'recall', `${digest}.json`);
}

function readHandle(path: string): RecallHandle | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<RecallHandle>;
    return typeof parsed.runId === 'string' ? (parsed as RecallHandle) : null;
  } catch {
    return null;
  }
}

function writeHandle(path: string, handle: RecallHandle): void {
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, JSON.stringify(handle));
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Starts the worker of a prompt and returns its run id. The worker of the previous prompt is stopped first, but only
 * when the process still has the start identity the handle recorded. The worker reads the prompt from its stdin.
 */
export function startRecallWorker(input: {
  root: string;
  sessionId: string;
  prompt: string;
  workerScript: string;
  env: NodeJS.ProcessEnv;
}): string {
  const path = recallHandlePath(input.root, input.sessionId);
  const previous = readHandle(path);
  if (previous?.pid && previous.procStart) {
    if (strictProcessStartIdentityForPlatform(previous.pid) === previous.procStart) {
      try {
        process.kill(previous.pid, 'SIGTERM');
      } catch {
        // The worker already ended.
      }
    }
  }
  const runId = randomUUID();
  writeHandle(path, {
    runId, pid: null, procStart: null, startedAt: new Date().toISOString(), settledAt: null, consumed: false, context: null,
  });
  const child = spawn(process.execPath, [input.workerScript], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    cwd: input.root,
    env: { ...input.env, OMC_RECALL_WORKER: '1' },
  });
  child.on('error', () => {
    // A worker that cannot start leaves its handle unsettled; the hook answers with the deterministic result.
  });
  child.stdin?.on('error', () => {
    // The worker closed its stdin early: it is not reading the prompt, so it cannot answer.
  });
  child.stdin?.end(JSON.stringify({ root: input.root, sessionId: input.sessionId, prompt: input.prompt, runId }));
  child.unref();
  if (child.pid !== undefined) {
    const current = readHandle(path);
    if (current?.runId === runId) {
      writeHandle(path, { ...current, pid: child.pid, procStart: strictProcessStartIdentityForPlatform(child.pid) });
    }
  }
  return runId;
}

/**
 * Waits up to waitMs for the worker of runId. Ready when the worker settled (its answer, possibly none) and marks the
 * answer delivered. Not ready when the time is up or another prompt has taken the handle.
 */
export async function waitForRecallWorker(input: {
  root: string;
  sessionId: string;
  runId: string;
  waitMs: number;
}): Promise<{ ready: true; context: string | null } | { ready: false }> {
  const path = recallHandlePath(input.root, input.sessionId);
  const deadline = Date.now() + input.waitMs;
  for (;;) {
    const handle = readHandle(path);
    if (handle?.runId !== input.runId) return { ready: false };
    if (handle.settledAt !== null) {
      if (!handle.consumed) writeHandle(path, { ...handle, consumed: true });
      return { ready: true, context: handle.context };
    }
    if (Date.now() >= deadline) return { ready: false };
    await sleep(POLL_MS);
  }
}

/**
 * The answer of the session's worker, once: null unless the worker settled with a text that was not delivered yet.
 * Called at PostToolUse. The text is delivered from then on only as the `consumed` mark is set.
 */
export function takeRecallAnswer(root: string, sessionId: string): string | null {
  const path = recallHandlePath(root, sessionId);
  const handle = readHandle(path);
  if (!handle || handle.settledAt === null || handle.consumed || handle.context === null) return null;
  writeHandle(path, { ...handle, consumed: true });
  return handle.context;
}

// The approved items the worker may inject without a model: the pool scored by shared words.
function scoredCandidates(pool: Candidate[], query: string): Candidate[] {
  const words = wordsOf(query);
  return pool
    .map(candidate => ({ candidate, score: overlapScore(words, candidate) }))
    .filter(hit => hit.score >= MIN_HIT)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_ITEMS)
    .map(hit => hit.candidate);
}

/** Records the injected items in the dedupe state, the same way the prompt hook does. */
function recordInjected(root: string, sessionId: string, items: Candidate[]): void {
  const state = readState(root, sessionId);
  const turn = state.turn + 1;
  const injected = { ...state.injected };
  for (const item of items) {
    injected[item.id] = { turn, sha256: item.sha256, preview: cpSlice(item.text, PREVIEW_CHARS) };
  }
  writeState(root, sessionId, { ...state, turn, injected });
}

/**
 * The worker process: computes the answer for one prompt and settles the handle with it. Writes nothing when another
 * prompt has taken the handle, and records a recall_failed row when it cannot give an answer.
 */
export async function runRecallWorker(input: {
  root: string;
  sessionId: string;
  prompt: string;
  runId: string;
  envelope: (text: string) => string;
  /** The model of OMC_MEMORY_SELECTOR=model; without it the model selector cannot answer. */
  runModel?: ModelRunner;
  now?: number;
}): Promise<void> {
  const path = recallHandlePath(input.root, input.sessionId);
  if (readHandle(path)?.runId !== input.runId) return;
  const now = input.now ?? Date.now();
  let context: string | null = null;
  const pastOK = recallGate() === 'always' || isPastQuestion(input.prompt);
  if (pastOK) {
    const query = sanitizeQuery(input.prompt);
    const state = readState(input.root, input.sessionId);
    const pool = (await loadApprovedCandidates(input.root, now)).filter(candidate => !dedupedRecently(state, candidate.id));
    let items: Candidate[];
    if (selectorModel()) {
      const selection = input.runModel
        ? await selectWithModel(query, pool, input.runModel)
        : { ok: false as const, reason: 'no-answer' as const };
      if (!selection.ok) {
        recordRecallFailed(input.root, input.sessionId, selection.reason, now);
        items = [];
      } else {
        items = selection.ids.flatMap(id => pool.filter(candidate => candidate.id === id));
      }
    } else {
      items = scoredCandidates(pool, query);
    }
    if (items.length > 0) {
      const block = recalledBlock(items.map((item): MemoryItem => ({ id: item.id, text: item.text })));
      if (block !== '') {
        context = input.envelope(block);
        recordInjected(input.root, input.sessionId, items);
      }
    }
  }
  const current = readHandle(path);
  if (current?.runId !== input.runId) return;
  writeHandle(path, { ...current, settledAt: new Date(now).toISOString(), context });
}

/** Records a worker failure in the recall log. The caller settles the handle without a context. */
export function recordRecallFailed(root: string, sessionId: string, reason: string, now: number = Date.now()): void {
  appendRecallFailed(root, { ts: new Date(now).toISOString(), session_id: sessionId, event: 'recall_failed', reason });
}
