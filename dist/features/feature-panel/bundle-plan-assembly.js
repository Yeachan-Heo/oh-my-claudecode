/**
 * Change assembly for the bundle plans: rows, effects, consent, the plan code and the warnings.
 * Everything here is a pure function of the panel model and the catalog: nothing is written.
 */
import { createHash } from 'node:crypto';
import { entryOf, isOnNow, SESSION_OLD_NOTE, viewOf } from './bundle-plan-state.js';
const LIST_NOTE = 'a list does not remember who turned it off';
// ---------------------------------------------------------------------------------------------------------------------------------
// Rows, drafts and effects
function fromOf(view) {
    return view.mode === undefined ? view.state : `${view.state}, ${view.mode}`;
}
/** The effects a change shows: those of the state it leads to. A reset leads to the default, which may be either state. */
function effectsFor(view, to, mode) {
    const defaultState = view.whenUnset.state;
    const states = to === 'reset' ? (defaultState === 'depends' ? ['on', 'off'] : [defaultState]) : [to];
    return view.effects.filter((effect) => states.includes(effect.when) && (effect.mode === undefined || mode === undefined || effect.mode === mode));
}
/**
 * The consent a change needs. `on`: costs money and removes protection. `off`: removes protection. `reset`: removes protection from
 * the off effects, when the default is not on. Sends data, blocks and the rest need no consent.
 */
function consentFor(view, to, mode) {
    const effects = effectsFor(view, to, mode);
    let kinds;
    let relevant = effects;
    if (to === 'on')
        kinds = ['costs-money', 'removes-protection'];
    else if (to === 'off')
        kinds = ['removes-protection'];
    else {
        kinds = view.whenUnset.state === 'on' ? [] : ['removes-protection'];
        relevant = effects.filter((effect) => effect.when === 'off');
    }
    return kinds.flatMap((kind) => {
        const texts = relevant.filter((effect) => effect.kind === kind).map((effect) => effect.text);
        return texts.length === 0 ? [] : [{ kind, text: texts.join(' ') }];
    });
}
export function draftOf(input) {
    const { view, to, mode } = input;
    const notes = [input.note, view.oldInSession === true ? SESSION_OLD_NOTE : undefined].filter((text) => text !== undefined);
    const row = {
        id: input.id,
        title: input.title,
        role: input.role,
        from: fromOf(view),
        to,
        effects: effectsFor(view, to, mode),
        missing: input.gaps.map((gap) => gap.text),
        ...(mode === undefined ? {} : { mode }),
        ...(input.onBecause === undefined ? {} : { onBecause: input.onBecause }),
        ...(notes.length === 0 ? {} : { note: notes.join(' ') }),
    };
    const change = { target: input.target, to, expected: view.revision, ...(mode === undefined ? {} : { mode }) };
    return {
        id: input.id,
        title: input.title,
        role: input.role,
        category: input.category,
        order: input.order,
        change,
        row,
        gaps: input.gaps,
        consent: consentFor(view, to, mode),
    };
}
export const CATEGORY = { uses: 1, core: 2, route: 3, part: 4, addon: 5 };
/** The draft of a member: a change of its feature. */
export function memberDraft(model, m, to, order, note) {
    const view = viewOf(model, m.feature);
    const listNote = to === 'on' && entryOf(m.feature)?.switch.kind === 'list' && view.state === 'off' ? LIST_NOTE : undefined;
    return draftOf({
        target: { feature: m.feature },
        id: m.feature,
        title: view.title,
        role: m.role,
        category: CATEGORY[m.role],
        order,
        view,
        to,
        mode: to === 'on' ? m.mode : undefined,
        gaps: view.gaps,
        onBecause: m.spec?.onBecause,
        note: [note, listNote].filter((text) => text !== undefined).join(' ') || undefined,
    });
}
// ---------------------------------------------------------------------------------------------------------------------------------
// Warnings and plans
/** The pairs of the catalog that would both be on after the changes, when one of them is turned on by a change. */
export function conflictsAfter(model, catalog, changes) {
    const featureChange = new Map();
    for (const change of changes)
        if ('feature' in change.target)
            featureChange.set(change.target.feature, change);
    const before = (id) => viewOf(model, id).state === 'on';
    const after = (id) => {
        const change = featureChange.get(id);
        if (change === undefined)
            return before(id);
        if (change.to === 'on')
            return true;
        if (change.to === 'off')
            return false;
        return viewOf(model, id).whenUnset.state === 'on';
    };
    const known = (id) => model.features.some((feature) => feature.id === id);
    return catalog.conflicts.flatMap((pair) => {
        if (!known(pair.a) || !known(pair.b))
            return [];
        const bothOn = after(pair.a) && after(pair.b);
        const turnedOn = (after(pair.a) && !before(pair.a)) || (after(pair.b) && !before(pair.b));
        if (!bothOn || !turnedOn)
            return [];
        const titles = [viewOf(model, pair.a).title, viewOf(model, pair.b).title];
        return [{ a: pair.a, b: pair.b, titles, text: `${titles[0]} and ${titles[1]}: ${pair.text}` }];
    });
}
function codeOf(plan) {
    const json = JSON.stringify({
        bundle: plan.bundle,
        to: plan.to,
        rows: plan.rows.map((row) => [row.id, row.to, row.mode ?? null, row.from]),
        left: plan.left.map((item) => item.id),
        consent: plan.consent.map((group) => [group.kind, group.items.map((item) => item.id)]),
        warnings: plan.warnings.map((warning) => [warning.a, warning.b]),
    });
    return createHash('sha256').update(json).digest('hex').slice(0, 12);
}
export function assemble(input) {
    const { drafts } = input;
    // A switch gap is met when a change turns its switch on, or when the switch is on and no change turns it off.
    const changed = new Map();
    for (const draft of drafts)
        changed.set(draft.id, draft.change.to === 'on' ? 'on' : 'off');
    const metByPlan = (id) => changed.get(id) === 'on' || (changed.get(id) === undefined && isOnNow(input.model, id));
    // A turned-on feature's gaps are read with the values the whole plan gives, so a `when` on a value the plan sets is seen before the write.
    const planned = drafts.map((draft) => ({
        id: draft.id,
        to: draft.change.to,
        ...(draft.change.mode === undefined ? {} : { mode: draft.change.mode }),
    }));
    const gapsOfDraft = (draft) => {
        const { target } = draft.change;
        if (draft.change.to !== 'on' || !('feature' in target) || input.model.gapsAfter === undefined)
            return draft.gaps;
        return input.model.gapsAfter(target.feature, planned);
    };
    const rows = drafts.map((draft) => ({
        ...draft.row,
        missing: gapsOfDraft(draft)
            .filter((gap) => !(gap.kind === 'switch' && (gap.anyOf ?? []).some(metByPlan)))
            .map((gap) => gap.text),
    }));
    const consent = ['costs-money', 'removes-protection'].flatMap((kind) => {
        const items = drafts.flatMap((draft) => {
            const hit = draft.consent.find((entry) => entry.kind === kind);
            return hit === undefined ? [] : [{ id: draft.id, title: draft.title, role: draft.role, text: hit.text }];
        });
        return items.length === 0 ? [] : [{ kind, items }];
    });
    const changes = drafts.map((draft) => draft.change);
    const warnings = conflictsAfter(input.model, input.catalog, changes);
    const plan = {
        bundle: input.bundle,
        to: input.to,
        status: input.status,
        rows,
        changes,
        left: input.left,
        byHand: input.byHand,
        questions: input.questions,
        consent,
        warnings,
    };
    return { ...plan, code: codeOf(plan) };
}
export function invalidPlan(bundle, to, problem) {
    const plan = {
        bundle,
        to,
        status: 'invalid',
        problem,
        rows: [],
        changes: [],
        left: [],
        byHand: [],
        questions: [],
        consent: [],
        warnings: [],
    };
    return { ...plan, code: codeOf(plan) };
}
