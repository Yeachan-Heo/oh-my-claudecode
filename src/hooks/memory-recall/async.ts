/**
 * Background delivery of the recall hook (OMC_MEMORY_RECALL_DELIVERY=async, with OMC_MEMORY_RECALL=on).
 *
 * The prompt hook always runs the synchronous part (recall.ts, deterministic: reminders about changed or removed items,
 * the external source, the turn counter and the approved items), and starts one detached worker per prompt. The worker
 * selects the items of the prompt and settles the session's handle with them. The hook delivers those items when the
 * worker settles within OMC_RECALL_WAIT_MS, and otherwise the next PostToolUse of the main thread delivers them. An item
 * counts as injected only when it is delivered, and an item that was injected within the dedupe window is never delivered
 * again. The worker does not run the wiki search, the judge, the reranker or the hints: async delivery has none of them.
 * A new prompt stops the worker of the previous prompt, but only when the process still has the start identity recorded
 * in the handle: a PID that was reused by another process is never signalled.
 */

import { createHash, randomUUID } from 'crypto';
import { spawn } from 'child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'fs';
import { dirname, join } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { strictProcessStartIdentityForPlatform } from '../../team/team-owner-epoch.js';
import { memoryStateRoot } from '../../lib/memory-location.js';
import { getGlobalWikiDir } from '../../utils/paths.js';
import { readClaim } from '../wiki/claims.js';
import { readPage } from '../wiki/storage.js';
import { dayOf, loadApprovedCandidates, overlapScore, rankCandidateOf, shownTextOf, topicQueryOf, wordsOf, type Candidate } from './candidates.js';
import { recalledBlock, recalledItemsFit, cpSlice, type MemoryItem } from './format.js';
import { isPastQuestion, maskMemoryText, recallGate, recallMode, sanitizeQuery, userPromptWords } from './gate.js';
import { appendRecallFailed } from './log.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { attenuatedIds, dedupedRecently, externalAutoRecallOn, MAX_ITEMS, MIN_HIT } from './recall.js';
import { resolveMemoryUtilityRoot } from '../project-memory/root.js';
import { rankMemory } from '../wiki/memory-rank.js';
import { readState, writeState, type RecallState } from './state.js';
import { selectWithModel, selectorModel, type ModelRunner } from './selector.js';
import { loadSecretLiterals } from '../../../scripts/lib/secret-literals.mjs';
import { stripPrivate } from '../../../scripts/lib/private-tags.mjs';

const DEFAULT_WAIT_MS = 100;
const MAX_WAIT_MS = 5000;
const POLL_MS = 10;
const PREVIEW_CHARS = 220;

/** One item the worker selected: delivered later, never before the synchronous part has settled. */
export interface RecallItem {
  id: string;
  sha256: string;
  preview: string;
  text: string;
}

/** The handle of one session: the last prompt's worker and, once it has settled, the items it selected. */
export interface RecallHandle {
  runId: string;
  pid: number | null;
  procStart: string | null;
  startedAt: string;
  settledAt: string | null;
  items: RecallItem[];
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

/**
 * The handle file of a session: <state>/state/recall/<session>.json. The name is hashed, so any session id is safe. A null root, a
 * directory in no project, keeps it in the library's own state, global-memory/state.
 */
export function recallHandlePath(root: string | null, sessionId: string): string {
  const digest = createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
  const stateRoot = root === null ? dirname(getGlobalWikiDir()) : memoryStateRoot(root);
  return join(stateRoot, 'state', 'recall', `${digest}.json`);
}

// The claim file of one run: created once, by the process that delivers the run's items.
function claimPathOf(path: string, runId: string): string {
  return path.replace(/\.json$/, `.${runId}.delivered`);
}

function readHandle(path: string): RecallHandle | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<RecallHandle>;
    if (typeof parsed.runId !== 'string') return null;
    return { ...(parsed as RecallHandle), items: Array.isArray(parsed.items) ? parsed.items : [] };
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

// The worker leads its own process group (it is detached), so the group takes its claude child with it. Off POSIX, or when
// the group is gone, only the worker itself is signalled.
function killWorker(pid: number): void {
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGTERM');
      return;
    } catch {
      // No group of that id: signal the process alone.
    }
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // The worker already ended.
  }
}

// Stops the worker of a handle, but only when the process still has the start identity the handle recorded.
function stopWorker(handle: RecallHandle | null): void {
  if (!handle?.pid || !handle.procStart) return;
  if (strictProcessStartIdentityForPlatform(handle.pid) === handle.procStart) killWorker(handle.pid);
}

/**
 * Starts the worker of a prompt and returns its run id. The worker of the previous prompt is stopped first, and the
 * previous handle's claim is dropped. The worker reads the prompt from its stdin.
 */
export function startRecallWorker(input: {
  cwd: string;
  root: string | null;
  sessionId: string;
  prompt: string;
  workerScript: string;
  env: NodeJS.ProcessEnv;
}): string {
  const path = recallHandlePath(input.root, input.sessionId);
  const previous = readHandle(path);
  stopWorker(previous);
  if (previous) rmSync(claimPathOf(path, previous.runId), { force: true });
  const runId = randomUUID();
  writeHandle(path, { runId, pid: null, procStart: null, startedAt: new Date().toISOString(), settledAt: null, items: [] });
  const child = spawn(process.execPath, [input.workerScript], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    cwd: input.root ?? input.cwd,
    env: { ...input.env, OMC_RECALL_WORKER: '1' },
  });
  child.on('error', () => {
    // A worker that cannot start leaves its handle unsettled; the hook answers with the synchronous result.
  });
  child.stdin?.on('error', () => {
    // The worker closed its stdin early: it is not reading the prompt, so it cannot answer.
  });
  child.unref();
  // The worker reads its prompt from stdin before it does anything else, so the prompt is written last: the worker can settle
  // the handle only after its pid is recorded here, and this read-then-write cannot lose its result.
  if (child.pid !== undefined) {
    const current = readHandle(path);
    if (current?.runId === runId) {
      writeHandle(path, { ...current, pid: child.pid, procStart: strictProcessStartIdentityForPlatform(child.pid) });
    }
  }
  child.stdin?.end(JSON.stringify({ cwd: input.cwd, root: input.root, sessionId: input.sessionId, prompt: input.prompt, runId }));
  return runId;
}

/**
 * Ends the session's recall without a new prompt worker: the worker of the last prompt is stopped and its items are
 * dropped. Used for a prompt that the recall does not serve, so that an earlier answer is not delivered in its turn.
 */
export function cancelRecallWorker(root: string | null, sessionId: string): void {
  const path = recallHandlePath(root, sessionId);
  const previous = readHandle(path);
  stopWorker(previous);
  if (previous) rmSync(claimPathOf(path, previous.runId), { force: true });
  rmSync(path, { force: true });
}

/**
 * Waits up to waitMs for the worker of runId. Ready when the worker has settled (with its items, possibly none). Not
 * ready when the time is up or another prompt has taken the handle. Waiting marks nothing: delivery does that.
 */
export async function waitForRecallWorker(input: {
  root: string | null;
  sessionId: string;
  runId: string;
  waitMs: number;
}): Promise<{ ready: true } | { ready: false }> {
  const path = recallHandlePath(input.root, input.sessionId);
  const deadline = Date.now() + input.waitMs;
  for (;;) {
    const handle = readHandle(path);
    if (handle?.runId !== input.runId) return { ready: false };
    if (handle.settledAt !== null) return { ready: true };
    if (Date.now() >= deadline) return { ready: false };
    await sleep(POLL_MS);
  }
}

// Claims the delivery of a run: exactly one process creates its claim file, so two PostToolUse hooks that read the same
// handle together deliver its items once.
function claimDelivery(path: string, runId: string): boolean {
  try {
    closeSync(openSync(claimPathOf(path, runId), 'wx'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the page or claim a delivered item names still exists. The worker settles its items before a purge may run, so an item
 * whose page or claim was removed since must not reach the prompt. Directives and notes are not checked here.
 */
function stillExists(root: string | null, id: string): boolean {
  if (id.startsWith('claim:')) return root !== null && readClaim(root, id.slice('claim:'.length)) !== null;
  if (id.startsWith('wiki:')) return root !== null && readPage(root, `${id.slice('wiki:'.length)}.md`) !== null;
  if (id.startsWith('global:')) {
    return readPage({ wikiDir: getGlobalWikiDir(), project: null }, `${id.slice('global:'.length)}.md`) !== null;
  }
  return true;
}

/**
 * The items of the session's worker that are due now, unframed, or null. Called after the synchronous part of the prompt
 * (the hook) and at PostToolUse. An item whose page or claim no longer exists, or that was injected within the dedupe window, is
 * left out. The items that remain are recorded as injected here, the only moment an item of the worker counts as injected. Only the
 * items the recalled block shows are recorded; one that does not fit stays eligible for a later turn.
 */
export function deliverRecallAnswer(root: string | null, sessionId: string): string | null {
  const path = recallHandlePath(root, sessionId);
  const handle = readHandle(path);
  if (!handle || handle.settledAt === null || handle.items.length === 0) return null;
  if (!claimDelivery(path, handle.runId)) return null;
  const state = readState(root, sessionId);
  const memoryOn = memorySwitch('memory');
  const fresh = handle.items.filter(
    item => stillExists(root, item.id) && !dedupedRecently(state, item.id, memoryOn ? item.sha256 : undefined),
  );
  const memoryItems = fresh.map((item): MemoryItem => ({ id: item.id, text: item.text }));
  const shown = fresh.slice(0, recalledItemsFit(memoryItems).length);
  if (shown.length === 0) return null;
  for (const item of shown) state.injected[item.id] = { turn: state.turn, sha256: item.sha256, preview: item.preview };
  writeState(root, sessionId, state);
  return recalledBlock(memoryItems.slice(0, shown.length));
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

/**
 * The approved items the local gate settles for a prompt: memory-rank.ts ranks the entries, directives are left out (the
 * session start shows them), and the top MAX_ITEMS are kept. An item injected within the dedupe window is dropped after
 * that cut, not before it: the synchronous part picks the first MAX_ITEMS entries that are not in the window, so the items
 * settled here are never more than those, and the worker cannot add entries beyond MAX_ITEMS to a prompt. No question
 * check, no model and no network.
 */
function localChoice(pool: Candidate[], prompt: string, state: RecallState, root: string | null, now: number): Candidate[] {
  const memoryOn = memorySwitch('memory');
  const text = process.env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(prompt) : prompt;
  const words = userPromptWords(text);
  if (words === null) return [];
  const byId = new Map(pool.map(candidate => [candidate.id, candidate]));
  const ranked = rankMemory(
    { text: topicQueryOf(sanitizeQuery(words)), project: root, today: dayOf(now, now) },
    pool.filter(candidate => candidate.kind !== 'directive').map(candidate => rankCandidateOf(candidate, root)),
  );
  return ranked
    .flatMap(hit => {
      const candidate = byId.get(hit.candidate.id);
      return candidate ? [candidate] : [];
    })
    .slice(0, MAX_ITEMS)
    .filter(candidate => !dedupedRecently(state, candidate.id, memoryOn ? candidate.sha256 : undefined));
}

/**
 * The worker process: selects the items of one prompt and settles the handle with them. Records nothing as injected
 * (delivery does that), writes nothing when another prompt has taken the handle, and records a recall_failed row when
 * the model selector cannot answer. The local gate (OMC_MEMORY=1) ranks the approved items without a model.
 */
export async function runRecallWorker(input: {
  cwd: string;
  root: string | null;
  sessionId: string;
  prompt: string;
  runId: string;
  /** The model of OMC_MEMORY_SELECTOR=model; without it the model selector cannot answer. */
  runModel?: ModelRunner;
  now?: number;
}): Promise<void> {
  const path = recallHandlePath(input.root, input.sessionId);
  if (readHandle(path)?.runId !== input.runId) return;
  const now = input.now ?? Date.now();
  let items: RecallItem[] = [];
  // As in the synchronous path (runRecall): without a readable secret store nothing is selected.
  const secrets = loadSecretLiterals();
  const gate = recallGate(process.env, externalAutoRecallOn(input.cwd, input.root));
  // The local gate serves every prompt; the other gates serve a prompt only when it asks about the past (or always).
  const served = secrets.notice === '' && (gate === 'local' || gate === 'always' || isPastQuestion(input.prompt));
  if (served) {
    const state = readState(input.root, input.sessionId);
    // A directory in no project has no memory utility: nothing is attenuated there, as in the synchronous recall.
    const attenuated = attenuatedIds(input.root === null ? null : resolveMemoryUtilityRoot(input.cwd));
    // Masked before the selector and before the handle, as runRecall masks the candidates it injects. sha256 stays the candidate's.
    const pool = (await loadApprovedCandidates(input.root, now))
      .map(candidate => ({
        ...candidate,
        title: maskMemoryText(candidate.title, secrets.literals),
        text: maskMemoryText(candidate.text, secrets.literals),
      }))
      .filter(candidate => !attenuated.has(candidate.id));
    let chosen: Candidate[];
    if (gate === 'local') {
      chosen = localChoice(pool, input.prompt, state, input.root, now);
    } else {
      const query = sanitizeQuery(input.prompt);
      const memoryOn = memorySwitch('memory');
      const fresh = pool.filter(candidate => !dedupedRecently(state, candidate.id, memoryOn ? candidate.sha256 : undefined));
      // A directory in no project has no selector model: its entries are scored by shared words, as the synchronous recall scores them.
      if (input.root !== null && selectorModel()) {
        const selection = input.runModel
          ? await selectWithModel(query, fresh, input.runModel)
          : { ok: false as const, reason: 'no-answer' as const };
        if (!selection.ok) {
          recordRecallFailed(input.root, input.sessionId, selection.reason, now);
          chosen = [];
        } else {
          chosen = selection.ids.flatMap(id => fresh.filter(candidate => candidate.id === id));
        }
      } else {
        chosen = scoredCandidates(fresh, query);
      }
    }
    items = chosen.map(candidate => ({
      id: candidate.id, sha256: candidate.sha256, preview: cpSlice(shownTextOf(candidate), PREVIEW_CHARS), text: shownTextOf(candidate),
    }));
  }
  const current = readHandle(path);
  if (current?.runId !== input.runId) return;
  writeHandle(path, { ...current, settledAt: new Date(now).toISOString(), items });
}

/** Records a worker failure in the recall log. The caller settles the handle without items. */
export function recordRecallFailed(root: string, sessionId: string, reason: string, now: number = Date.now()): void {
  appendRecallFailed(root, { ts: new Date(now).toISOString(), session_id: sessionId, event: 'recall_failed', reason });
}
