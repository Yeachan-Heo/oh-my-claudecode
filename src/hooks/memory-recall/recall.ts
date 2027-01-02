/**
 * One recall turn: gate, approved candidates, reminders about changed items, dedupe, a search of the wiki index for
 * the rest (judged, reranked, or shown as pointers), and the text to inject. The on mode injects and records the
 * injected items, then offers the optional hint. The shadow mode returns before anything is recorded: its row shows
 * what the on mode would inject, but it does not simulate dedupe, reminders, the judge breaker or hints.
 * The hook script frames the returned text as untrusted data and writes it out.
 */

import { basename, join } from 'path';
import { searchMemoryWiki, memoryIndexEnabled, globalWikiDir } from '../wiki/memory-index.js';
import { utilityEnabled } from '../../lib/memory-utility/observations.js';
import { utilityEffects } from '../../lib/memory-utility/projection.js';
import { getWikiDir, hasActiveLifecycle, readPageFile } from '../wiki/storage.js';
import type { WikiOrigin } from '../wiki/types.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { changesBlock, keepChangesFit, cpSlice, hintBlock, pointerBlock, precompactBlock, recalledBlock, recalledItemsFit, type ChangeItem, type MemoryItem, type PointerItem } from './format.js';
import { isNoRecallTurn, isPastQuestion, maskMemoryText, recallGate, recallMode, redactSecrets, sanitizeQuery, userPromptWords, type RecallMode } from './gate.js';
import {
  consentedPagesOf, dayOf, eligibleItemsOf, identifiedDirectivesOf, identifiedNotesOf, loadApprovedCandidates, overlapScore, rankCandidateOf,
  sha256Of, shownTextOf, topicQueryOf, wordsOf, type Candidate,
} from './candidates.js';
import { approvableOf } from '../../features/memory/approvable.js';
import { listLiveClaims } from '../wiki/claims.js';
import { loadProjectMemory } from '../project-memory/storage.js';
import { rankMemory, type MemoryRankCandidate } from '../wiki/memory-rank.js';
import { appendShadow, type ShadowRow } from './log.js';
import {
  hintFor, judgeConfigFrom, JUDGE_TIMEOUT_MS, rerankConfigFrom, rerankScores, selectRelevant, summarizeHits,
  type JudgeConfig, type JudgeFailure,
} from './judge.js';
import { DEDUPE_TURNS, expireDedupe, readState, writeState, type InjectedRecord, type RecallState } from './state.js';
import { autoRecallServiceOf, externalRecallText } from './external.js';
import { memoryEgress } from '../../lib/external-policy.js';
import type { MemoryEgress } from '../../../scripts/lib/memory-egress.mjs';
import { stripPrivate } from '../../../scripts/lib/private-tags.mjs';
import { loadSecretLiterals } from '../../../scripts/lib/secret-literals.mjs';

export interface RecallInput {
  /**
   * The hook payload's working directory. The external switch reads it and its worktree root, so a linked worktree or a
   * subdirectory is judged by its own project file as well as by the memory root.
   */
  cwd: string;
  /**
   * Project root: the directory whose .omc/ holds the wiki and the session state. Null for a directory in no project (the home
   * directory under OMC_MEMORY=1): the recall then takes only the approved library entries, and its state is in global-memory/state.
   */
  root: string | null;
  /** Memory utility root (resolveMemoryUtilityRoot): where the utility observations and their effects are. Null with no project. */
  utilityRoot: string | null;
  sessionId: string;
  prompt: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  /**
   * The synchronous part of the async hook, which runs on every prompt beside the worker: approved items, reminders and
   * the external source only. No wiki search, judge, reranker or hint, so it finishes at once.
   */
  deterministic?: boolean;
  /**
   * Epoch ms after which the caller has given up. No judge call starts after it, and a result computed after it
   * is not recorded: the caller did not inject it, so the dedupe state must not say it did.
   */
  deadline?: number;
  /** Cancels requests that outlive the caller's budget, such as embedding calls. */
  signal?: AbortSignal;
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
/** Time kept back from the caller's deadline, so a judge answer is recorded before the caller gives up. */
const JUDGE_RESERVE_MS = 300;
/** The id of the one text the judge writes from several wiki hits in summarize mode. */
const SUMMARY_ID = 'summary:judge';

/** A wiki search hit that is not an approved item: it may be judged, reranked, or shown as a pointer. */
interface FreeHit {
  id: string;
  title: string;
  text: string;
  /** The same window cut from the page after redactSecrets: the only text sent to the judge and the reranker. */
  judgeText: string;
  /** Only a page with `recall: true` may have its text sent to the judge or the reranker or put in the context. */
  recall: boolean;
  /** Who wrote the page; a page without an origin is the owner's. */
  origin: WikiOrigin;
  /** Day the page was created, YYYY-MM-DD, for the ranking. */
  created: string;
}

/** A reminder about a changed item, and the update of its record that the reminder makes once it is shown. */
interface Reminder {
  change: ChangeItem;
  apply: () => void;
}

/** The ids that memory utility attenuated (OMC_MEMORY_UTILITY=1): left out of automatic recall, never deleted. */
export function attenuatedIds(root: string | null, env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set(
    root !== null && utilityEnabled(env) ? [...utilityEffects(root)].filter(([, effect]) => effect.attenuated).map(([id]) => id) : [],
  );
}

/**
 * Whether an external memory service is configured with autoRecall (OMC_MEMORY_EXTERNAL_CONFIG) and may be searched for the
 * prompt in `cwd` (see autoRecallServiceOf). Only the configuration files are read, so nothing is sent by the check.
 */
export function externalAutoRecallOn(cwd: string, root: string | null, env: NodeJS.ProcessEnv = process.env): boolean {
  return root !== null && autoRecallServiceOf(cwd, root, env) !== null;
}

/**
 * Whether an approved item was shown within the dedupe window, by a prompt or by the session start. `sha256` is the text's current
 * digest: when given (under OMC_MEMORY=1), a text that changed since it was shown is not in the window, so the new text comes back.
 */
export function dedupedRecently(state: RecallState, id: string, sha256?: string): boolean {
  const record = state.injected[id];
  if (record === undefined || state.turn - record.turn >= DEDUPE_TURNS) return false;
  return sha256 === undefined || record.sha256 === sha256;
}

/** A wiki hit injected, or shown as a title, within the dedupe window. A title is not injected content, so it is kept apart. */
function dedupedFreeRecently(state: RecallState, id: string): boolean {
  const record = state.freeInjected[id];
  if (record !== undefined && state.turn - record.turn < DEDUPE_TURNS) return true;
  const pointedTurn = state.pointed[id];
  return pointedTurn !== undefined && state.turn - pointedTurn < DEDUPE_TURNS;
}

/**
 * Milliseconds one judge or hint call may take: at most JUDGE_TIMEOUT_MS, and none once the deadline minus the reserve
 * has passed.
 */
function judgeBudget(deadline: number | undefined): number {
  if (deadline === undefined) return JUDGE_TIMEOUT_MS;
  return Math.max(0, Math.min(JUDGE_TIMEOUT_MS, deadline - JUDGE_RESERVE_MS - Date.now()));
}

/** The text a reminder gives for an item that is still stored but no longer approved: its new text is not shown. */
const UNAPPROVED_TEXT = 'not approved now, so its current text is not shown';

/**
 * The public ids of the items the memory holds now, approved or not, as eligibleItemsOf lists them. Under OMC_MEMORY=1 a recorded item
 * missing from the approved items is then reported as unapproved, not as removed. Only the ids are taken from the list.
 */
async function storedIdsOf(root: string | null, now: number): Promise<Set<string>> {
  const eligible = await eligibleItemsOf(root, now);
  const ids = new Set<string>();
  const held = new Set<string>();
  for (const item of eligible) {
    if (item.approvable.kind === 'page') {
      ids.add(`${item.scope === 'global' ? 'global' : 'wiki'}:${item.approvable.entryId.replace(/\.md$/, '')}`);
    } else {
      held.add(item.approvable.entryId);
    }
  }
  // A directory in no project has no claims, directives or notes: its stored ids are the library pages alone.
  if (root === null) return ids;
  const named = (id: string, entryId: string): void => {
    if (held.has(entryId)) ids.add(id);
  };
  for (const claim of listLiveClaims(root)) {
    named(`claim:${claim.frontmatter.id}`, approvableOf({ kind: 'claim', claim }).entryId);
  }
  const memory = await loadProjectMemory(root);
  for (const { id, directive } of identifiedDirectivesOf(root, memory)) {
    named(id, approvableOf({ kind: 'directive', directive }).entryId);
  }
  for (const { id, note } of identifiedNotesOf(root, memory)) {
    named(id, approvableOf({ kind: 'note', note }).entryId);
  }
  return ids;
}

/**
 * Reminders for injected items that were removed or whose text changed. A removed item gets one line; a changed
 * item gets its before and after. `stored` (OMC_MEMORY=1 only) holds the ids of the items still in memory: an item
 * in it that is no longer approved is reported without its new text, not as removed. Nothing is updated here: the caller
 * applies a reminder's record change only when the reminder is shown, so an item that did not fit the block is reported on a later turn.
 */
function reminders(
  state: RecallState,
  byId: Map<string, Candidate>,
  mask: (text: string) => string,
  stored: ReadonlySet<string> | null,
): Reminder[] {
  const found: Reminder[] = [];
  for (const [id, record] of Object.entries(state.injected)) {
    const current = byId.get(id);
    if (!current && stored?.has(id)) {
      found.push({
        change: { id, before: mask(record.preview), after: UNAPPROVED_TEXT },
        apply: () => { delete state.injected[id]; },
      });
    } else if (!current) {
      found.push({ change: { id, removed: true }, apply: () => { delete state.injected[id]; } });
    } else if (current.sha256 !== record.sha256) {
      const preview = cpSlice(mask(shownTextOf(current)), PREVIEW_CHARS);
      found.push({
        change: { id, before: mask(record.preview), after: preview },
        apply: () => { state.injected[id] = { ...record, sha256: current.sha256, preview }; },
      });
    }
  }
  return found;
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

/** The preview starts at most this many characters before the hit, so the hit and the text after it stay in the preview. */
const PREVIEW_BEFORE = 60;
/**
 * A window of masked content around the first query word, or around the original hit offset. The window and its two
 * ellipses fit within PREVIEW_CHARS.
 */
function previewAround(content: string, query: string, hitOffset: number, memory: boolean): string {
  const lower = content.toLowerCase();
  let hit = -1;
  for (const word of wordsOf(query, memory)) {
    const at = lower.indexOf(word);
    if (at !== -1 && (hit === -1 || at < hit)) hit = at;
  }
  if (hit === -1) hit = Math.min(Math.max(hitOffset, 0), content.length);
  const start = Math.max(0, hit - PREVIEW_BEFORE);
  const end = Math.min(content.length, start + PREVIEW_CHARS - 2);
  const body = content.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${body}${end < content.length ? '…' : ''}`;
}

/**
 * A wiki hit as memory-rank.ts reads it: its preview is the text the ranker sees. Its title is the masked title. A hit of the
 * global library (`global:` id) belongs to no project, as rankCandidateOf gives it.
 */
function freeRankOf(hit: FreeHit, project: string | null): MemoryRankCandidate {
  return rankCandidateOf({ id: hit.id, title: hit.title, text: hit.text, sha256: sha256Of(hit.text), kind: 'wiki', created: hit.created }, project);
}

/**
 * The items memory-rank.ts keeps for the query, best first, each with its score. Items it drops are not returned.
 */
function rankedBy<T extends { id: string }>(
  items: T[],
  toRank: (item: T) => MemoryRankCandidate,
  query: string,
  project: string | null,
  now: number,
  memory: boolean,
): Array<{ item: T; score: number }> {
  const byId = new Map(items.map(item => [item.id, item]));
  return rankMemory({ text: query, project, today: dayOf(now, now), memory }, items.map(toRank)).flatMap(hit => {
    const item = byId.get(hit.candidate.id);
    return item ? [{ item, score: hit.score }] : [];
  });
}

/**
 * Wiki search hits that are served: not conflicted, not superseded or withdrawn, and not past their valid_until. The local
 * gate searches the index without vectors or writes. `egress` is the memory egress of the prompt, which the search applies to
 * its vectors. The caller decides from `origin` which titles may be shown.
 */
async function freeHits(
  root: string,
  query: string,
  now: number,
  literals: readonly string[],
  local: boolean,
  egress: MemoryEgress,
  memory: boolean,
  signal?: AbortSignal,
): Promise<FreeHit[]> {
  if (!memoryIndexEnabled()) return [];
  let search: Awaited<ReturnType<typeof searchMemoryWiki>>;
  try {
    // The search masks each preview before its window is cut, so a secret cut at the window start is still masked.
    search = await searchMemoryWiki(root, query, {
      limit: SEARCH_LIMIT,
      kinds: ['wiki'],
      signal,
      memory,
      mask: redactSecrets,
      localOnly: local,
      egress,
      ...(local ? { readOnly: true, now } : {}),
    });
  } catch {
    return [];
  }
  if (!search) return [];
  const hits: FreeHit[] = [];
  for (const match of search.matches) {
    // The page is read from its own file: a hit in the global library is not a page of the project wiki.
    const page = readPageFile(match.doc.path, basename(match.doc.path));
    if (!page || page.frontmatter.conflicted || !hasActiveLifecycle(page)) continue;
    const validUntil = page.frontmatter.valid_until ? Date.parse(page.frontmatter.valid_until) : Number.NaN;
    if (!Number.isNaN(validUntil) && validUntil <= now) continue;
    const maskedContent = maskMemoryText(page.content, literals);
    // The judge and the reranker get a window cut from the whole page after redactSecrets, so a secret the cut would split is masked.
    const redactedContent = redactSecrets(maskedContent);
    hits.push({
      id: match.doc.id,
      title: maskMemoryText(match.doc.title, literals),
      text: cpSlice(previewAround(maskedContent, query, match.citation.offset, memory), PREVIEW_CHARS),
      judgeText: cpSlice(previewAround(redactedContent, query, match.citation.offset, memory), PREVIEW_CHARS),
      recall: page.frontmatter.recall === true,
      // A page without an origin that an import wrote is marked by its imported tag, not taken for the owner's.
      origin: page.frontmatter.origin ?? (page.frontmatter.tags.includes('imported') ? 'imported' : 'owner'),
      created: dayOf(Date.parse(page.frontmatter.created), now),
    });
  }
  return hits;
}

function pointerItemsOf(hits: FreeHit[], mask: (text: string) => string): PointerItem[] {
  return hits.map(hit => ({ id: mask(hit.id), title: hit.title }));
}

/**
 * The hits whose titles the pointer block writes: the shortest prefix of `hits` that already gives the whole block, none
 * when the block is empty. The block cuts its list where the byte limit ends, so the rest is not shown and not recorded.
 */
function pointedHits(hits: FreeHit[], mask: (text: string) => string): FreeHit[] {
  const block = pointerBlock(pointerItemsOf(hits, mask));
  if (block === '') return [];
  const count = hits.findIndex((_, index) => pointerBlock(pointerItemsOf(hits.slice(0, index + 1), mask)) === block);
  return hits.slice(0, count + 1);
}

/**
 * The judge decides which free hits are injected, or writes one summary of them. Without a judge the hits are
 * pointers only (see runRecall). `summarized` lists the hits the summary was written from.
 */
async function judgeFreeHits(
  state: RecallState,
  judge: JudgeConfig | null,
  judgeOpen: boolean,
  query: string,
  hits: FreeHit[],
  now: number,
  timeoutMs: number,
  mask: (text: string) => string,
): Promise<{ items: MemoryItem[]; verdicts: Array<{ id: string; verdict: string }>; summarized: FreeHit[] }> {
  if (judge && judgeOpen) {
    const previews = hits.map(hit => hit.judgeText);
    if (judge.mode === 'summarize') {
      const answer = await summarizeHits(judge, query, previews, timeoutMs, mask);
      noteJudge(state, answer.ok ? null : answer.reason, now);
      const text = answer.ok ? answer.text : null;
      return { items: text ? [{ id: SUMMARY_ID, text }] : [], verdicts: [], summarized: text ? hits : [] };
    }
    const verdict = await selectRelevant(judge, query, previews, timeoutMs);
    noteJudge(state, verdict.ok ? null : verdict.reason, now);
    if (!verdict.ok) return { items: [], verdicts: [], summarized: [] };
    const items = hits.filter((_, index) => verdict.relevant[index]).map(hit => ({ id: hit.id, text: hit.text }));
    const verdicts = hits.map((hit, index) => ({ id: hit.id, verdict: verdict.relevant[index] ? 'relevant' : 'not-relevant' }));
    return { items, verdicts, summarized: [] };
  }
  return { items: [], verdicts: [], summarized: [] };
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
  const secrets = loadSecretLiterals();
  if (secrets.notice) return { mode, context: null };
  const mask = (text: string): string => maskMemoryText(text, secrets.literals);
  const prompt = env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(input.prompt) : input.prompt;
  const words = userPromptWords(prompt);
  if (words === null || isNoRecallTurn(prompt, env)) return { mode, context: null };
  // A directory in no project gets only its approved items and their reminders: no wiki search, judge, reranker, hint or external service.
  const deterministic = input.deterministic === true || input.root === null;

  const now = input.now ?? Date.now();
  const stored = readState(input.root, input.sessionId);
  const state: RecallState = { ...stored, turn: stored.turn + 1 };
  // Memory utility (OMC_MEMORY_UTILITY=1): an attenuated item is left out of automatic recall, never deleted.
  const attenuated = attenuatedIds(input.utilityRoot, env);
  const allCandidates = (await loadApprovedCandidates(input.root, now, env)).map(candidate => ({
    ...candidate,
    title: mask(candidate.title),
    text: mask(candidate.text),
  }));
  // The local gate (the default with OMC_MEMORY=1) gives no directive: the session start and the summary before a
  // compaction already show them, so the hook does not repeat them on every prompt.
  const gate = recallGate(env, externalAutoRecallOn(input.cwd, input.root, env));
  const local = gate === 'local';
  const memoryOn = memorySwitch('memory', env);
  const candidates = allCandidates.filter(candidate => !attenuated.has(candidate.id) && !(local && candidate.kind === 'directive'));
  const byId = new Map(allCandidates.map(candidate => [candidate.id, candidate]));

  // Under OMC_MEMORY=1 the stored ids are read only when a recorded item is missing from the approved items.
  const storedIds = memoryOn && Object.keys(state.injected).some(id => !byId.has(id)) ? await storedIdsOf(input.root, now) : null;
  const reminding = reminders(state, byId, mask, storedIds);
  const pastOK = gate !== 'escalate' || isPastQuestion(words);
  const query = sanitizeQuery(words);
  // The search and the ranking take the topic of the prompt: the words of a question are not counted against the entries.
  const topic = topicQueryOf(query, memoryOn);
  const queryWords = wordsOf(query, memoryOn);
  // The local gate ranks with memory-rank.ts, which drops a weak match; the other gates count the words they share.
  const scored = pastOK
    ? local
      ? rankedBy(candidates, candidate => rankCandidateOf(candidate, input.root), topic, input.root, now, memoryOn)
      : candidates
        .map(candidate => ({ item: candidate, score: overlapScore(queryWords, candidate, memoryOn) }))
        .filter(hit => hit.score >= MIN_HIT)
        .sort((a, b) => b.score - a.score)
    : [];
  // Dedupe before the cut: an item recalled in the last turns does not take one of the three places.
  const hits = scored.filter(hit => !dedupedRecently(state, hit.item.id, memoryOn ? hit.item.sha256 : undefined)).slice(0, MAX_ITEMS);
  const approvedItems: MemoryItem[] = hits.map(hit => ({ id: hit.item.id, text: shownTextOf(hit.item) }));
  const approvedIds = new Set(approvedItems.map(item => item.id));

  // The local gate sends nothing beyond this machine: no judge, reranker, vectors or external service.
  // Every request below goes through the egress: under disableExternalLLM it admits only a literal loopback address.
  const egress = input.root === null ? null : memoryEgress(input.cwd, input.root);
  const judge = deterministic || local || egress === null ? null : judgeConfigFrom(env, egress);
  const rerank = deterministic || local || egress === null ? null : rerankConfigFrom(env, egress);
  const judgeOpen = judge !== null && state.judgeOffUntil <= now;
  const strong = !local && hits.some(hit => hit.score >= STRONG_HIT);
  let freeItems: MemoryItem[] = [];
  let summarized: FreeHit[] = [];
  let verdicts: Array<{ id: string; verdict: string }> = [];
  let pointed: FreeHit[] = [];
  // The external service is searched once per eligible prompt, and only where it injects (the on mode). It starts
  // beside the wiki step, so the judge and the search share the hook's time instead of adding to each other.
  const externalSearch = mode === 'on' && pastOK && !local && input.root !== null && judgeBudget(input.deadline) > 0
    ? externalRecallText(input.cwd, input.root, query, env, mask).catch(() => null)
    : null;
  if (input.root !== null && egress !== null && pastOK && !strong && !deterministic && topic !== '') {
    // A wiki page that is already approved is injected from its approved text only, once.
    const found = (await freeHits(input.root, topic, now, secrets.literals, local, egress, memoryOn, input.signal))
      .filter(hit => !attenuated.has(hit.id) && !byId.has(hit.id) && !dedupedFreeRecently(state, hit.id))
      // The local gate and OMC_MEMORY=1 show no title of a page the team or an import wrote.
      .filter(hit => !(local || memoryOn) || (hit.origin !== 'team' && hit.origin !== 'imported'));
    // The local gate keeps the hits memory-rank.ts scores, best first; the other gates keep the search order.
    const freeFound = local ? rankedBy(found, hit => freeRankOf(hit, input.root), topic, input.root, now, memoryOn).map(hit => hit.item) : found;
    // The judge budget is what is left after the search.
    const timeoutMs = judgeBudget(input.deadline);
    if (freeFound.length > 0 && timeoutMs > 0 && memoryOn) {
      // Under OMC_MEMORY=1 no hit is judged or reranked: page text is injected only once approved (loadApprovedCandidates),
      // so the hits are shown as titles.
      if (approvedItems.length === 0) pointed = freeFound;
    } else if (freeFound.length > 0 && timeoutMs > 0) {
      // Only pages with `recall: true` have their text judged or reranked; the other hits are shown as titles.
      const judgeable = freeFound.filter(hit => hit.recall);
      if (judge || !rerank) {
        if (judgeable.length > 0) {
          const judged = await judgeFreeHits(state, judge, judgeOpen, query, judgeable, now, timeoutMs, mask);
          freeItems = judged.items;
          verdicts = judged.verdicts;
          summarized = judged.summarized;
        }
        if (!judge && approvedItems.length === 0) pointed = freeFound;
      } else if (judgeable.length > 0) {
        const scores = await rerankScores(rerank, query, judgeable.map(hit => hit.judgeText), timeoutMs);
        if (scores.ok) {
          freeItems = judgeable
            .filter((_, index) => scores.scores[index] >= rerank.threshold)
            .map(hit => ({ id: hit.id, text: hit.text }));
        }
      }
    }
  }

  const items = [...approvedItems, ...freeItems].slice(0, MAX_ITEMS);
  const external = externalSearch === null ? null : await externalSearch;
  // Only the items and reminders that fit the blocks are shown, so only they are recorded.
  const shown = recalledItemsFit(items);
  const shownReminders = keepChangesFit(reminding, reminder => reminder.change);
  const changesText = changesBlock(shownReminders.map(reminder => reminder.change));
  // The titles are shown only when no item is, and only those that fit the pointer block.
  const pointedShown = shown.length === 0 ? pointedHits(pointed, mask) : [];
  const itemsBlock = shown.length > 0 ? recalledBlock(shown) : pointerBlock(pointerItemsOf(pointedShown, mask));
  const seenBefore = state.seen;
  const seenReadyBefore = state.seenReady;

  if (mode === 'shadow') {
    const parts = [changesText, itemsBlock].filter(part => part !== '');
    const row: ShadowRow = {
      ts: new Date(now).toISOString(),
      session_id: input.sessionId,
      gate: pastOK ? 'pass' : 'skip',
      candidates: shown.map(item => item.id),
      verdicts,
      bytes: Buffer.byteLength(parts.join('\n\n'), 'utf8'),
    };
    if (input.root !== null) appendShadow(input.root, row);
    return { mode, context: null };
  }

  // A result that arrives after the caller gave up is not injected, so its items are not recorded as injected and stay
  // eligible on the next turn. The judge breaker still counts a timeout that happened, so only its fields are saved.
  // The caller's timer can fire just before the clock reaches the deadline, so its signal counts too.
  if (input.signal?.aborted === true || (input.deadline !== undefined && Date.now() > input.deadline)) {
    writeState(input.root, input.sessionId, { ...stored, judgeTimeouts: state.judgeTimeouts, judgeOffUntil: state.judgeOffUntil });
    return { mode, context: null };
  }

  for (const reminder of shownReminders) reminder.apply();
  for (const item of shown) {
    if (approvedIds.has(item.id)) {
      const candidate = byId.get(item.id);
      if (candidate) state.injected[item.id] = { turn: state.turn, sha256: candidate.sha256, preview: cpSlice(shownTextOf(candidate), PREVIEW_CHARS) };
    } else if (item.id !== SUMMARY_ID) {
      state.freeInjected[item.id] = { turn: state.turn, sha256: sha256Of(item.text), preview: cpSlice(item.text, PREVIEW_CHARS) };
    }
  }
  // A summary stands for the pages it was written from: those are not summarized again within the dedupe window.
  if (shown.some(item => item.id === SUMMARY_ID)) {
    for (const hit of summarized) {
      state.freeInjected[hit.id] = { turn: state.turn, sha256: sha256Of(hit.text), preview: cpSlice(hit.text, PREVIEW_CHARS) };
    }
  }
  for (const hit of pointedShown) state.pointed[hit.id] = state.turn;
  state.seen = Object.fromEntries(candidates.map(candidate => [candidate.id, candidate.sha256]));
  state.seenReady = true;
  writeState(input.root, input.sessionId, state);

  // The hint comes after the state is saved, so a slow judge cannot lose the dedupe record of this turn.
  let hint: string | null = null;
  const hintTimeout = judgeBudget(input.deadline);
  if (mode === 'on' && judge && judge.mode === 'select' && judgeOpen && pastOK && seenReadyBefore && hintTimeout > 0) {
    const fresh = candidates.find(candidate => seenBefore[candidate.id] !== candidate.sha256);
    if (fresh && hintAllowed(state, now)) {
      const answer = await hintFor(judge, query, cpSlice(redactSecrets(fresh.text), 500), hintTimeout);
      noteJudge(state, answer.ok ? null : answer.reason, now);
      if (answer.ok && answer.changes && answer.sentence.trim() !== '') {
        hint = hintBlock(mask(answer.sentence));
        state.hintTimes.push(now);
      }
      writeState(input.root, input.sessionId, state);
    }
  }

  const parts = [changesText, itemsBlock, external ?? '', hint ?? ''].filter(part => part !== '');
  const context = parts.length === 0 ? null : parts.join('\n\n');
  return { mode, context };
}

/**
 * The list of items injected in this session, for the summary before a compaction. Empty when none, or when the approved
 * items cannot be read: the summary is then left without items instead of failing the hook.
 */
export async function preCompactText(root: string, sessionId: string): Promise<string> {
  const secrets = loadSecretLiterals();
  if (secrets.notice) return '';
  const state = readState(root, sessionId);
  const memoryOn = memorySwitch('memory', process.env);
  let approved: Set<string>;
  try {
    approved = new Set((await loadApprovedCandidates(root, Date.now())).map(candidate => candidate.id));
  } catch {
    return '';
  }
  const entries = Object.entries({ ...state.freeInjected, ...state.injected })
    .filter(([id]) => servedAtCompaction(root, id, approved, memoryOn))
    .sort((a, b) => a[1].turn - b[1].turn);
  return precompactBlock(entries.map(([id, record]) => ({ id, preview: maskMemoryText(record.preview, secrets.literals) })));
}

/**
 * Whether a stored item is still served. A claim, directive or note is served while the approved items have it; a wiki or
 * library page is checked by pageStillServed. Under OMC_MEMORY=1 only the approved items are served, pages included.
 */
function servedAtCompaction(root: string, id: string, approved: ReadonlySet<string>, memoryOn: boolean): boolean {
  if (memoryOn || id.startsWith('claim:') || id.startsWith('directive:') || id.startsWith('note:')) return approved.has(id);
  return pageStillServed(root, id);
}

/** Whether a stored wiki or library page is still served: one that was deleted, conflicted, withdrawn or expired is not. */
function pageStillServed(root: string, id: string): boolean {
  const read = (dir: string, slug: string): boolean => {
    const filename = `${slug}.md`;
    const page = readPageFile(join(dir, filename), filename);
    if (!page || page.frontmatter.conflicted || !hasActiveLifecycle(page)) return false;
    const validUntil = page.frontmatter.valid_until ? Date.parse(page.frontmatter.valid_until) : Number.NaN;
    return Number.isNaN(validUntil) || validUntil > Date.now();
  };
  if (id.startsWith('wiki:')) return read(getWikiDir(root), id.slice('wiki:'.length));
  if (id.startsWith('global:')) return read(globalWikiDir(), id.slice('global:'.length));
  return true;
}

/** After a compaction the injected text may be gone from the context: the next turn may inject it again. */
export function postCompactClear(root: string, sessionId: string): void {
  expireDedupe(root, sessionId);
}

/**
 * An approved item the session start wrote out: its id, the sha256 of its approved text as the start read it, and the text it showed
 * (the shown text with its automatic label, as the start wrote it).
 */
export interface ShownPage {
  id: string;
  sha256: string;
  preview: string;
}

/** Whether an id names a wiki page, of the project or of the library (see eligiblePagesOf). */
function isPageId(id: string): boolean {
  return id.startsWith('wiki:') || id.startsWith('global:');
}

/**
 * Records the approved items that the session start showed, so the prompts of the session do not show them again within the dedupe
 * window. The caller runs it once the blocks are in the hook output. A page whose approved text changed since the start read it is
 * not recorded: a page is checked again here. A rule (a note or a directive) is not checked again: the start chose it from the
 * approved items just before. `afterCompact` marks the records of a start after a compaction (see InjectedRecord.moment); a clear is
 * not marked, since no PostCompact follows it. Nothing is recorded when the secret store is unreadable, because the recall then
 * selects nothing either.
 */
export function recordShownApproved(root: string | null, sessionId: string, shown: ShownPage[], afterCompact = false): void {
  const secrets = loadSecretLiterals();
  if (secrets.notice || shown.length === 0) return;
  const pages = new Map(consentedPagesOf(root, Date.now()).pages.map(page => [page.id, page]));
  const state = readState(root, sessionId);
  for (const { id, sha256, preview } of shown) {
    if (isPageId(id) && pages.get(id)?.sha256 !== sha256) continue;
    const record: InjectedRecord = { turn: state.turn, sha256, preview: cpSlice(maskMemoryText(preview, secrets.literals), PREVIEW_CHARS) };
    state.injected[id] = afterCompact ? { ...record, moment: 'after-compact' } : record;
  }
  writeState(root, sessionId, state);
}
