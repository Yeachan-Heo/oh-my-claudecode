/**
 * One recall turn: gate, approved candidates, reminders about changed items, dedupe, a search of the wiki index for
 * the rest (judged, reranked, or shown as pointers), and the text to inject. The on mode injects and records the
 * injected approved items; the shadow mode writes a row with what the on mode would inject and changes nothing else.
 * The hook script frames the returned text as untrusted data and writes it out.
 */

import { basename } from 'path';
import { searchMemoryWiki, memoryIndexEnabled } from '../wiki/memory-index.js';
import { utilityEnabled } from '../../lib/memory-utility/observations.js';
import { utilityEffects } from '../../lib/memory-utility/projection.js';
import { isActivePage, readPage } from '../wiki/storage.js';
import { changesBlock, cpSlice, hintBlock, pointerBlock, precompactBlock, recalledBlock, type ChangeItem, type MemoryItem, type PointerItem } from './format.js';
import { isNoRecallTurn, isPastQuestion, isUserPrompt, recallGate, recallMode, sanitizeQuery, type RecallMode } from './gate.js';
import { loadApprovedCandidates, overlapScore, wordsOf, type Candidate } from './candidates.js';
import { appendShadow, appendWake, type ShadowRow } from './log.js';
import {
  hintFor, judgeConfigFrom, JUDGE_TIMEOUT_MS, rerankConfigFrom, rerankScores, selectRelevant, summarizeHits,
  type JudgeConfig, type JudgeFailure,
} from './judge.js';
import { clearDedupe, DEDUPE_TURNS, readState, writeState, type RecallState } from './state.js';
import { externalRecallText } from './external.js';

export interface RecallInput {
  /** Project root: the directory whose .omc/ holds the wiki and the session state. */
  root: string;
  sessionId: string;
  prompt: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  /**
   * The fast answer of the async hook: approved items and the external source only. No wiki search, judge, reranker or
   * hint, so it finishes at once; the worker of the async mode gives the full answer later.
   */
  deterministic?: boolean;
}

export interface RecallResult {
  mode: RecallMode;
  /** Text for additionalContext, unframed; null when nothing is injected. */
  context: string | null;
}

/** Approved items with at least this many shared words are injected. */
export const MIN_HIT = 1;
/** An approved hit with this many shared words is strong: the wiki search does not run. */
const STRONG_HIT = 2;
export const MAX_ITEMS = 3;
const SEARCH_LIMIT = 5;
const PREVIEW_CHARS = 220;
const HINT_WINDOW_MS = 10 * 60 * 1000;
const HINTS_PER_WINDOW = 2;
const JUDGE_BREAK_TIMEOUTS = 3;
const JUDGE_BREAK_MS = 10 * 60 * 1000;

/** A wiki search hit that is not an approved item: it may be judged, reranked, or shown as a pointer. */
interface FreeHit {
  id: string;
  title: string;
  text: string;
}

export function dedupedRecently(state: RecallState, id: string): boolean {
  const record = state.injected[id];
  return record !== undefined && state.turn - record.turn < DEDUPE_TURNS;
}

/**
 * Reminders for injected items that were removed or whose text changed. A removed item gets one line; a changed
 * item gets its before and after. The record is dropped or updated, so each change is reported once.
 */
function reminders(state: RecallState, byId: Map<string, Candidate>): ChangeItem[] {
  const changes: ChangeItem[] = [];
  for (const [id, record] of Object.entries(state.injected)) {
    const current = byId.get(id);
    if (!current) {
      changes.push({ id, removed: true });
      delete state.injected[id];
    } else if (current.sha256 !== record.sha256) {
      const preview = cpSlice(current.text, PREVIEW_CHARS);
      changes.push({ id, before: record.preview, after: preview });
      state.injected[id] = { ...record, sha256: current.sha256, preview };
    }
  }
  return changes;
}

/** Breaker of the judge: after three timeouts in a row the judge is off for ten minutes. */
function noteJudge(state: RecallState, reason: JudgeFailure | null, now: number): void {
  if (reason === null) {
    state.judgeTimeouts = 0;
    return;
  }
  if (reason !== 'timeout') return;
  state.judgeTimeouts += 1;
  if (state.judgeTimeouts >= JUDGE_BREAK_TIMEOUTS) {
    state.judgeTimeouts = 0;
    state.judgeOffUntil = now + JUDGE_BREAK_MS;
  }
}

/** Wiki search hits that are served: not conflicted and not superseded or withdrawn. */
async function freeHits(root: string, query: string): Promise<FreeHit[]> {
  if (!memoryIndexEnabled()) return [];
  let search: Awaited<ReturnType<typeof searchMemoryWiki>>;
  try {
    search = await searchMemoryWiki(root, query, { limit: SEARCH_LIMIT, kinds: ['wiki'] });
  } catch {
    return [];
  }
  if (!search) return [];
  const hits: FreeHit[] = [];
  for (const match of search.matches) {
    const page = readPage(root, basename(match.doc.path));
    if (!page || page.frontmatter.conflicted || !isActivePage(page)) continue;
    hits.push({ id: match.doc.id, title: match.doc.title, text: cpSlice(match.preview.text, PREVIEW_CHARS) });
  }
  return hits;
}

/** The judge (or the reranker) decides which free hits are injected; without either, the hits are pointers only. */
async function judgeFreeHits(
  state: RecallState,
  judge: JudgeConfig | null,
  judgeOpen: boolean,
  query: string,
  hits: FreeHit[],
  now: number,
): Promise<{ items: MemoryItem[]; verdicts: Array<{ id: string; verdict: string }> }> {
  if (judge && judgeOpen) {
    const previews = hits.map(hit => hit.text);
    if (judge.mode === 'summarize') {
      const answer = await summarizeHits(judge, query, previews, JUDGE_TIMEOUT_MS);
      noteJudge(state, answer.ok ? null : answer.reason, now);
      return { items: answer.ok && answer.text ? [{ id: 'summary:judge', text: answer.text }] : [], verdicts: [] };
    }
    const verdict = await selectRelevant(judge, query, previews, JUDGE_TIMEOUT_MS);
    noteJudge(state, verdict.ok ? null : verdict.reason, now);
    if (!verdict.ok) return { items: [], verdicts: [] };
    const items = hits.filter((_, index) => verdict.relevant[index]).map(hit => ({ id: hit.id, text: hit.text }));
    const verdicts = hits.map((hit, index) => ({ id: hit.id, verdict: verdict.relevant[index] ? 'relevant' : 'not-relevant' }));
    return { items, verdicts };
  }
  return { items: [], verdicts: [] };
}

/** Whether a hint may be given now: fewer than two accepted hints in the last ten minutes. */
function hintAllowed(state: RecallState, now: number): boolean {
  state.hintTimes = state.hintTimes.filter(time => now - time < HINT_WINDOW_MS);
  return state.hintTimes.length < HINTS_PER_WINDOW;
}

/**
 * Run one recall turn for a prompt. Off unless OMC_MEMORY_RECALL is on or shadow. Never throws for a missing
 * wiki or project memory; callers add their own time budget and fail-open handling.
 */
export async function runRecall(input: RecallInput): Promise<RecallResult> {
  const env = input.env ?? process.env;
  const mode = recallMode(env);
  if (mode === 'off') return { mode, context: null };
  if (!isUserPrompt(input.prompt) || isNoRecallTurn(input.prompt, env)) return { mode, context: null };
  const deterministic = input.deterministic === true;

  const now = input.now ?? Date.now();
  const stored = readState(input.root, input.sessionId);
  const state: RecallState = { ...stored, turn: stored.turn + 1 };
  // Memory utility (OMC_MEMORY_UTILITY=1): an attenuated item is left out of automatic recall, never deleted.
  const attenuated = new Set(
    utilityEnabled(env) ? [...utilityEffects(input.root)].filter(([, effect]) => effect.attenuated).map(([id]) => id) : [],
  );
  const allCandidates = await loadApprovedCandidates(input.root, now);
  const candidates = allCandidates.filter(candidate => !attenuated.has(candidate.id));
  const byId = new Map(allCandidates.map(candidate => [candidate.id, candidate]));

  const changes = reminders(state, byId);
  const pastOK = recallGate(env) === 'always' || isPastQuestion(input.prompt);
  const query = sanitizeQuery(input.prompt);
  const queryWords = wordsOf(query);
  const scored = pastOK
    ? candidates
      .map(candidate => ({ candidate, score: overlapScore(queryWords, candidate) }))
      .filter(hit => hit.score >= MIN_HIT)
      .sort((a, b) => b.score - a.score)
    : [];
  const hits = scored.slice(0, MAX_ITEMS).filter(hit => !dedupedRecently(state, hit.candidate.id));
  const approvedItems: MemoryItem[] = hits.map(hit => ({ id: hit.candidate.id, text: hit.candidate.text }));

  const judge = deterministic ? null : judgeConfigFrom(env);
  const rerank = deterministic ? null : rerankConfigFrom(env);
  const judgeOpen = judge !== null && state.judgeOffUntil <= now;
  const strong = scored.some(hit => hit.score >= STRONG_HIT);
  let freeItems: MemoryItem[] = [];
  let verdicts: Array<{ id: string; verdict: string }> = [];
  let pointers: PointerItem[] = [];
  // The external service is searched once per eligible prompt, and only where it injects (the on mode). It starts
  // beside the wiki step, so the judge and the search share the hook's time instead of adding to each other.
  const externalSearch = mode === 'on' && pastOK ? externalRecallText(input.root, query, env).catch(() => null) : null;
  if (pastOK && !strong && !deterministic) {
    const freeFound = (await freeHits(input.root, query)).filter(hit => !attenuated.has(hit.id));
    if (judge || !rerank) {
      const judged = await judgeFreeHits(state, judge, judgeOpen, query, freeFound, now);
      freeItems = judged.items;
      verdicts = judged.verdicts;
      if (!judge && approvedItems.length === 0 && freeFound.length > 0) {
        pointers = freeFound.map(hit => ({ id: hit.id, title: hit.title }));
      }
    } else if (freeFound.length > 0) {
      const scores = await rerankScores(rerank, query, freeFound.map(hit => hit.text), JUDGE_TIMEOUT_MS);
      if (scores.ok) freeItems = freeFound.filter((_, index) => scores.scores[index] >= rerank.threshold).map(hit => ({ id: hit.id, text: hit.text }));
    }
  }

  const items = [...approvedItems, ...freeItems].slice(0, MAX_ITEMS);
  const approvedIds = new Set(approvedItems.map(item => item.id));
  const external = externalSearch === null ? null : await externalSearch;

  let hint: string | null = null;
  if (mode === 'on' && judge && judge.mode === 'select' && judgeOpen && state.seenReady) {
    const fresh = candidates.find(candidate => state.seen[candidate.id] !== candidate.sha256);
    if (fresh && hintAllowed(state, now)) {
      const answer = await hintFor(judge, query, cpSlice(fresh.text, 500), JUDGE_TIMEOUT_MS);
      noteJudge(state, answer.ok ? null : answer.reason, now);
      if (answer.ok && answer.changes && answer.sentence.trim() !== '') {
        hint = hintBlock(answer.sentence);
        state.hintTimes.push(now);
        appendWake(input.root, { ts: new Date(now).toISOString(), session_id: input.sessionId, id: fresh.id, sentence: hint });
      }
    }
  }

  const itemsBlock = items.length > 0 ? recalledBlock(items) : pointerBlock(pointers);
  const parts = [changesBlock(changes), itemsBlock, external ?? '', hint ?? ''].filter(part => part !== '');
  const context = parts.length === 0 ? null : parts.join('\n\n');

  if (mode === 'shadow') {
    const row: ShadowRow = {
      ts: new Date(now).toISOString(),
      session_id: input.sessionId,
      gate: pastOK ? 'pass' : 'skip',
      candidates: items.map(item => item.id),
      verdicts,
      bytes: Buffer.byteLength(context ?? '', 'utf8'),
    };
    appendShadow(input.root, row);
    return { mode, context: null };
  }

  for (const item of items) {
    if (!approvedIds.has(item.id)) continue;
    const candidate = byId.get(item.id);
    if (!candidate) continue;
    state.injected[item.id] = { turn: state.turn, sha256: candidate.sha256, preview: cpSlice(candidate.text, PREVIEW_CHARS) };
  }
  state.seen = Object.fromEntries(candidates.map(candidate => [candidate.id, candidate.sha256]));
  state.seenReady = true;
  writeState(input.root, input.sessionId, state);
  return { mode, context };
}

/** The list of items injected in this session, for the summary before a compaction. Empty when none. */
export function preCompactText(root: string, sessionId: string): string {
  const state = readState(root, sessionId);
  const entries = Object.entries(state.injected).sort((a, b) => a[1].turn - b[1].turn);
  return precompactBlock(entries.map(([id, record]) => ({ id, preview: record.preview })));
}

/** After a compaction the injected text may be gone from the context: the next turn may inject it again. */
export function postCompactClear(root: string, sessionId: string): void {
  clearDedupe(root, sessionId);
}
