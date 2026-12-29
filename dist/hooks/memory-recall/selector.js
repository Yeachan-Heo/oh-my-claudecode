/**
 * Model selector of the async recall worker (OMC_MEMORY_SELECTOR=model). The model reads the question and the title and
 * summary of each approved item, and answers with the identifiers of the items that answer it. The identifiers must all
 * be in the list: one unknown identifier rejects the whole answer. The model call itself is made by the caller (the worker
 * runs the claude child), so this module stays free of process handling.
 */
import { cpSlice } from './format.js';
import { MAX_ITEMS } from './recall.js';
const SUMMARY_CHARS = 220;
/** OMC_MEMORY_SELECTOR: model selects with the model; anything else is off (the scored selection). */
export function selectorModel(env = process.env) {
    return String(env.OMC_MEMORY_SELECTOR ?? '').trim().toLowerCase() === 'model';
}
function collapse(text) {
    return text.replace(/\s+/g, ' ').trim();
}
/** The prompt for the model: the question and the notes it may pick from, with their identifiers. */
export function selectorPrompt(question, pool) {
    const notes = pool.map(item => `- id: ${item.id}; title: ${collapse(item.title)}; summary: ${cpSlice(collapse(item.text), SUMMARY_CHARS)}`);
    return [
        'Choose the notes below that answer the question. Use only the listed ids. Reply with the JSON object {"ids": [...]}, '
            + 'an empty list when no note answers the question.',
        '<question>',
        collapse(question),
        '</question>',
        '<notes>',
        ...notes,
        '</notes>',
    ].join('\n');
}
/** The selection in the model's answer. Null, a broken answer, or one identifier outside the list rejects the whole answer. */
export function parseSelectorAnswer(answer, pool) {
    if (answer === null)
        return { ok: false, reason: 'no-answer' };
    let parsed;
    try {
        parsed = JSON.parse(answer);
    }
    catch {
        return { ok: false, reason: 'invalid-answer' };
    }
    const ids = typeof parsed === 'object' && parsed !== null ? parsed.ids : undefined;
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string'))
        return { ok: false, reason: 'invalid-answer' };
    const known = new Set(pool.map(item => item.id));
    const unique = [...new Set(ids)];
    if (unique.some(id => !known.has(id)))
        return { ok: false, reason: 'unknown-id' };
    return { ok: true, ids: unique.slice(0, MAX_ITEMS) };
}
/** One selection over the pool. An empty pool is no call and an empty selection. */
export async function selectWithModel(question, pool, runModel) {
    if (pool.length === 0)
        return { ok: true, ids: [] };
    let answer;
    try {
        answer = await runModel(selectorPrompt(question, pool));
    }
    catch {
        return { ok: false, reason: 'no-answer' };
    }
    return parseSelectorAnswer(answer, pool);
}
