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
import { changesBlock, keepChangesFit, cpSlice, hintBlock, pointerBlock, precompactBlock, recalledBlock, recalledItemsFit } from './format.js';
import { isNoRecallTurn, isPastQuestion, maskMemoryText, recallGate, recallMode, redactSecrets, sanitizeQuery, userPromptWords } from './gate.js';
import { loadApprovedCandidates, overlapScore, sha256Of, wordsOf } from './candidates.js';
import { appendShadow } from './log.js';
import { hintFor, judgeConfigFrom, JUDGE_TIMEOUT_MS, rerankConfigFrom, rerankScores, selectRelevant, summarizeHits, } from './judge.js';
import { DEDUPE_TURNS, expireDedupe, readState, writeState } from './state.js';
import { externalRecallText } from './external.js';
import { stripPrivate } from '../../../scripts/lib/private-tags.mjs';
import { loadSecretLiterals } from '../../../scripts/lib/secret-literals.mjs';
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
/** The ids that memory utility attenuated (OMC_MEMORY_UTILITY=1): left out of automatic recall, never deleted. */
export function attenuatedIds(root, env = process.env) {
    return new Set(utilityEnabled(env) ? [...utilityEffects(root)].filter(([, effect]) => effect.attenuated).map(([id]) => id) : []);
}
export function dedupedRecently(state, id) {
    const record = state.injected[id];
    return record !== undefined && state.turn - record.turn < DEDUPE_TURNS;
}
function dedupedFreeRecently(state, id) {
    const record = state.freeInjected[id];
    return record !== undefined && state.turn - record.turn < DEDUPE_TURNS;
}
/**
 * Milliseconds one judge or hint call may take: at most JUDGE_TIMEOUT_MS, and none once the deadline minus the reserve
 * has passed.
 */
function judgeBudget(deadline) {
    if (deadline === undefined)
        return JUDGE_TIMEOUT_MS;
    return Math.max(0, Math.min(JUDGE_TIMEOUT_MS, deadline - JUDGE_RESERVE_MS - Date.now()));
}
/**
 * Reminders for injected items that were removed or whose text changed. A removed item gets one line; a changed
 * item gets its before and after. Nothing is updated here: the caller applies a reminder's record change only when
 * the reminder is shown, so an item that did not fit the block is reported on a later turn.
 */
function reminders(state, byId, mask) {
    const found = [];
    for (const [id, record] of Object.entries(state.injected)) {
        const current = byId.get(id);
        if (!current) {
            found.push({ change: { id, removed: true }, apply: () => { delete state.injected[id]; } });
        }
        else if (current.sha256 !== record.sha256) {
            const preview = cpSlice(mask(current.text), PREVIEW_CHARS);
            found.push({
                change: { id, before: mask(record.preview), after: preview },
                apply: () => { state.injected[id] = { ...record, sha256: current.sha256, preview }; },
            });
        }
    }
    return found;
}
/** Breaker of the judge: after three timeouts in a row the judge is off for ten minutes. */
function noteJudge(state, reason, now) {
    if (reason === null) {
        state.judgeTimeouts = 0;
        return;
    }
    if (reason !== 'timeout')
        return;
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
function previewAround(content, query, hitOffset) {
    const lower = content.toLowerCase();
    let hit = -1;
    for (const word of wordsOf(query)) {
        const at = lower.indexOf(word);
        if (at !== -1 && (hit === -1 || at < hit))
            hit = at;
    }
    if (hit === -1)
        hit = Math.min(Math.max(hitOffset, 0), content.length);
    const start = Math.max(0, hit - PREVIEW_BEFORE);
    const end = Math.min(content.length, start + PREVIEW_CHARS - 2);
    const body = content.slice(start, end).replace(/\s+/g, ' ').trim();
    return `${start > 0 ? '…' : ''}${body}${end < content.length ? '…' : ''}`;
}
/** Wiki search hits that are served: not conflicted, not superseded or withdrawn, and not past their valid_until. */
async function freeHits(root, query, now, literals, signal) {
    if (!memoryIndexEnabled())
        return [];
    let search;
    try {
        // The search masks each preview before its window is cut, so a secret cut at the window start is still masked.
        search = await searchMemoryWiki(root, query, { limit: SEARCH_LIMIT, kinds: ['wiki'], signal, mask: redactSecrets });
    }
    catch {
        return [];
    }
    if (!search)
        return [];
    const hits = [];
    for (const match of search.matches) {
        // The page is read from its own file: a hit in the global library is not a page of the project wiki.
        const page = readPageFile(match.doc.path, basename(match.doc.path));
        if (!page || page.frontmatter.conflicted || !hasActiveLifecycle(page))
            continue;
        const validUntil = page.frontmatter.valid_until ? Date.parse(page.frontmatter.valid_until) : Number.NaN;
        if (!Number.isNaN(validUntil) && validUntil <= now)
            continue;
        const maskedContent = maskMemoryText(page.content, literals);
        // The judge and the reranker get a window cut from the whole page after redactSecrets, so a secret the cut would split is masked.
        const redactedContent = redactSecrets(maskedContent);
        hits.push({
            id: match.doc.id,
            title: maskMemoryText(match.doc.title, literals),
            text: cpSlice(previewAround(maskedContent, query, match.citation.offset), PREVIEW_CHARS),
            judgeText: cpSlice(previewAround(redactedContent, query, match.citation.offset), PREVIEW_CHARS),
            recall: page.frontmatter.recall === true,
        });
    }
    return hits;
}
/**
 * The judge decides which free hits are injected, or writes one summary of them. Without a judge the hits are
 * pointers only (see runRecall). `summarized` lists the hits the summary was written from.
 */
async function judgeFreeHits(state, judge, judgeOpen, query, hits, now, timeoutMs, mask) {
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
        if (!verdict.ok)
            return { items: [], verdicts: [], summarized: [] };
        const items = hits.filter((_, index) => verdict.relevant[index]).map(hit => ({ id: hit.id, text: hit.text }));
        const verdicts = hits.map((hit, index) => ({ id: hit.id, verdict: verdict.relevant[index] ? 'relevant' : 'not-relevant' }));
        return { items, verdicts, summarized: [] };
    }
    return { items: [], verdicts: [], summarized: [] };
}
/** Whether a hint may be given now: fewer than two accepted hints in the last ten minutes. */
function hintAllowed(state, now) {
    state.hintTimes = state.hintTimes.filter(time => now - time < HINT_WINDOW_MS);
    return state.hintTimes.length < HINTS_PER_WINDOW;
}
/**
 * Run one recall turn for a prompt. Off unless OMC_MEMORY_RECALL is on or shadow. Never throws for a missing
 * wiki or project memory; callers add their own time budget and fail-open handling.
 */
export async function runRecall(input) {
    const env = input.env ?? process.env;
    const mode = recallMode(env);
    if (mode === 'off')
        return { mode, context: null };
    const secrets = loadSecretLiterals();
    if (secrets.notice)
        return { mode, context: null };
    const mask = (text) => maskMemoryText(text, secrets.literals);
    const prompt = env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(input.prompt) : input.prompt;
    const words = userPromptWords(prompt);
    if (words === null || isNoRecallTurn(prompt, env))
        return { mode, context: null };
    const deterministic = input.deterministic === true;
    const now = input.now ?? Date.now();
    const stored = readState(input.root, input.sessionId);
    const state = { ...stored, turn: stored.turn + 1 };
    // Memory utility (OMC_MEMORY_UTILITY=1): an attenuated item is left out of automatic recall, never deleted.
    const attenuated = attenuatedIds(input.utilityRoot, env);
    const allCandidates = (await loadApprovedCandidates(input.root, now)).map(candidate => ({
        ...candidate,
        title: mask(candidate.title),
        text: mask(candidate.text),
    }));
    const candidates = allCandidates.filter(candidate => !attenuated.has(candidate.id));
    const byId = new Map(allCandidates.map(candidate => [candidate.id, candidate]));
    const reminding = reminders(state, byId, mask);
    const pastOK = recallGate(env) === 'always' || isPastQuestion(words);
    const query = sanitizeQuery(words);
    const queryWords = wordsOf(query);
    const scored = pastOK
        ? candidates
            .map(candidate => ({ candidate, score: overlapScore(queryWords, candidate) }))
            .filter(hit => hit.score >= MIN_HIT)
            .sort((a, b) => b.score - a.score)
        : [];
    // Dedupe before the cut: an item recalled in the last turns does not take one of the three places.
    const hits = scored.filter(hit => !dedupedRecently(state, hit.candidate.id)).slice(0, MAX_ITEMS);
    const approvedItems = hits.map(hit => ({ id: hit.candidate.id, text: hit.candidate.text }));
    const approvedIds = new Set(approvedItems.map(item => item.id));
    const judge = deterministic ? null : judgeConfigFrom(env, input.root);
    const rerank = deterministic ? null : rerankConfigFrom(env, input.root);
    const judgeOpen = judge !== null && state.judgeOffUntil <= now;
    const strong = hits.some(hit => hit.score >= STRONG_HIT);
    let freeItems = [];
    let summarized = [];
    let verdicts = [];
    let pointers = [];
    // The external service is searched once per eligible prompt, and only where it injects (the on mode). It starts
    // beside the wiki step, so the judge and the search share the hook's time instead of adding to each other.
    const externalSearch = mode === 'on' && pastOK && judgeBudget(input.deadline) > 0
        ? externalRecallText(input.root, query, env, mask).catch(() => null)
        : null;
    if (pastOK && !strong && !deterministic) {
        // A wiki page that is already approved is injected from its approved text only, once.
        const freeFound = (await freeHits(input.root, query, now, secrets.literals, input.signal))
            .filter(hit => !attenuated.has(hit.id) && !byId.has(hit.id) && !dedupedFreeRecently(state, hit.id));
        // The judge budget is what is left after the search.
        const timeoutMs = judgeBudget(input.deadline);
        if (freeFound.length > 0 && timeoutMs > 0) {
            // Only pages with `recall: true` have their text judged or reranked; the other hits are shown as titles.
            const judgeable = freeFound.filter(hit => hit.recall);
            if (judge || !rerank) {
                if (judgeable.length > 0) {
                    const judged = await judgeFreeHits(state, judge, judgeOpen, query, judgeable, now, timeoutMs, mask);
                    freeItems = judged.items;
                    verdicts = judged.verdicts;
                    summarized = judged.summarized;
                }
                if (!judge && approvedItems.length === 0)
                    pointers = freeFound.map(hit => ({ id: mask(hit.id), title: hit.title }));
            }
            else if (judgeable.length > 0) {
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
    const itemsBlock = shown.length > 0 ? recalledBlock(shown) : pointerBlock(pointers);
    const seenBefore = state.seen;
    const seenReadyBefore = state.seenReady;
    if (mode === 'shadow') {
        const parts = [changesText, itemsBlock].filter(part => part !== '');
        const row = {
            ts: new Date(now).toISOString(),
            session_id: input.sessionId,
            gate: pastOK ? 'pass' : 'skip',
            candidates: shown.map(item => item.id),
            verdicts,
            bytes: Buffer.byteLength(parts.join('\n\n'), 'utf8'),
        };
        appendShadow(input.root, row);
        return { mode, context: null };
    }
    // A result that arrives after the caller gave up is not injected, so its items are not recorded as injected and stay
    // eligible on the next turn. The judge breaker still counts a timeout that happened, so only its fields are saved.
    if (input.deadline !== undefined && Date.now() > input.deadline) {
        writeState(input.root, input.sessionId, { ...stored, judgeTimeouts: state.judgeTimeouts, judgeOffUntil: state.judgeOffUntil });
        return { mode, context: null };
    }
    for (const reminder of shownReminders)
        reminder.apply();
    for (const item of shown) {
        if (approvedIds.has(item.id)) {
            const candidate = byId.get(item.id);
            if (candidate)
                state.injected[item.id] = { turn: state.turn, sha256: candidate.sha256, preview: cpSlice(candidate.text, PREVIEW_CHARS) };
        }
        else if (item.id !== SUMMARY_ID) {
            state.freeInjected[item.id] = { turn: state.turn, sha256: sha256Of(item.text), preview: cpSlice(item.text, PREVIEW_CHARS) };
        }
    }
    // A summary stands for the pages it was written from: those are not summarized again within the dedupe window.
    if (shown.some(item => item.id === SUMMARY_ID)) {
        for (const hit of summarized) {
            state.freeInjected[hit.id] = { turn: state.turn, sha256: sha256Of(hit.text), preview: cpSlice(hit.text, PREVIEW_CHARS) };
        }
    }
    state.seen = Object.fromEntries(candidates.map(candidate => [candidate.id, candidate.sha256]));
    state.seenReady = true;
    writeState(input.root, input.sessionId, state);
    // The hint comes after the state is saved, so a slow judge cannot lose the dedupe record of this turn.
    let hint = null;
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
/** The list of items injected in this session, for the summary before a compaction. Empty when none. */
export function preCompactText(root, sessionId) {
    const secrets = loadSecretLiterals();
    if (secrets.notice)
        return '';
    const state = readState(root, sessionId);
    const entries = Object.entries({ ...state.freeInjected, ...state.injected })
        .filter(([id]) => pageStillServed(root, id))
        .sort((a, b) => a[1].turn - b[1].turn);
    return precompactBlock(entries.map(([id, record]) => ({ id, preview: maskMemoryText(record.preview, secrets.literals) })));
}
/** Whether a stored item is still served: a wiki or library page that was deleted, conflicted, withdrawn or expired is not. */
function pageStillServed(root, id) {
    const read = (dir, slug) => {
        const filename = `${slug}.md`;
        const page = readPageFile(join(dir, filename), filename);
        if (!page || page.frontmatter.conflicted || !hasActiveLifecycle(page))
            return false;
        const validUntil = page.frontmatter.valid_until ? Date.parse(page.frontmatter.valid_until) : Number.NaN;
        return Number.isNaN(validUntil) || validUntil > Date.now();
    };
    if (id.startsWith('wiki:'))
        return read(getWikiDir(root), id.slice('wiki:'.length));
    if (id.startsWith('global:'))
        return read(globalWikiDir(), id.slice('global:'.length));
    return true;
}
/** After a compaction the injected text may be gone from the context: the next turn may inject it again. */
export function postCompactClear(root, sessionId) {
    expireDedupe(root, sessionId);
}
