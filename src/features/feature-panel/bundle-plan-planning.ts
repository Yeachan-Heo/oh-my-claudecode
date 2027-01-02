/**
 * Turning a bundle on and off: the unit rules, draft sorting and the on and off plans.
 * Everything here is a pure function of the panel model and the catalog: nothing is written.
 */

import { switchesOf } from './needs.js';
import { REGISTRY } from './registry.js';
import { MEMORY_READER_OF } from './readers.js';
import type { BundlePlan, PlanLeft, PlanOptions, PlanQuestion } from './bundle-plan.js';
import { assemble, CATEGORY, draftOf, invalidPlan, memberDraft, type Draft, type PlanByHand } from './bundle-plan-assembly.js';
import {
  allMembersOf,
  entryOf,
  homeModeOf,
  isOnNow,
  listTitles,
  manualWithOptions,
  memberState,
  offeredByHandOf,
  optionOf,
  optionsOf,
  readerCannotTell,
  titleOfId,
  viewOf,
  viewOfBundle,
  type Member,
} from './bundle-plan-state.js';
import type { BundleEntry, BundleMember, Catalog, OptionalTexts, PanelModel, ReaderName, SwitchId, SwitchView } from './types.js';

const SECOND_SOURCE_OFF_NOTE = 'Reset would leave it on through another place, so it is set off.';
const READER_DEPENDS_OFF_NOTE = 'Without OMC_NOTIFY=0 the config file may still send notices, so it is set off.';
const STRICT_RERUN_NOTE = 'Saving security off lifts this limit unless a config file keeps it on; run this command again to see what is left.';
const CUSTOM_TEXT = 'holds a value the panel does not know';
const ON_BY_DEFAULT = 'on by default';
const NOT_REMEMBERED = 'does not remember that you turned it off';
const SET_BY_YOU_NOTE = 'on, set by you -> on by default';
const DEPENDS_NOTE = 'back to its default';
/** The row of a switch that the user set off by hand, which the bundle turns on. */
const OFF_BY_YOU_NOTE = 'off, set by you; the bundle turns it on';
/** The row of a switch that the plan leaves out while OMC_MEMORY=1 would turn it on: its off value is written, so it stays off. */
const OFF_UNDER_MEMORY_NOTE = 'Set off, since you left it out: OMC_MEMORY=1 would turn it on.';
/** The readers of the switches that OMC_MEMORY=1 turns on. */
const UMBRELLA_READERS = new Set<ReaderName>(Object.values(MEMORY_READER_OF));

/** The note of a plan that turns on OMC_MEMORY: what waits for approval is reviewed first, and refusing the plan writes nothing. */
const MEMORY_REVIEW_NOTE = 'Run omc memory review first to approve what waits for you. Refusing this plan writes nothing.';

/** Bundles that an earlier version had under another id, with the bundle that holds their features now. */
const RETIRED_BUNDLES = new Map<string, string>([
  ['project-recall', 'project-memory'],
  ['decision-memory', 'project-memory'],
]);

/** The problem to show for an id that a bundle had before; undefined for every other id. Nothing is turned on for the user by it. */
export function retiredBundleProblem(id: string): string | undefined {
  const next = RETIRED_BUNDLES.get(id);
  if (next === undefined) return undefined;
  return `${id} is now part of ${next}; plan it with: omc features bundle enable ${next}`;
}

function offByYouNoteOf(view: SwitchView): string | undefined {
  return view.offByUser ? OFF_BY_YOU_NOTE : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Turning on

interface Unit {
  member: Member;
  positional: boolean;
  category: number;
  order: number;
  drafts: Draft[];
  left: PlanLeft[];
  byHand: PlanByHand[];
  removed: boolean;
}

function newUnit(m: Member, positional: boolean, order: number): Unit {
  return { member: m, positional, category: CATEGORY[m.role], order, drafts: [], left: [], byHand: [], removed: false };
}

function leftOf(model: PanelModel, m: Member, text: string): PlanLeft {
  return { id: m.feature, title: viewOf(model, m.feature).title, role: m.role, text };
}

function isCustom(model: PanelModel, m: Member): boolean {
  return memberState(model, m) === 'custom' || viewOf(model, m.feature).storedCustom === true;
}

/** The options of a member that is turned on: each one that is off becomes a change; a blocked one gives the member its `howTo`. */
function optionPieces(
  model: PanelModel,
  m: Member,
  order: number,
): { drafts: Draft[]; left: PlanLeft[]; blockedBy?: string } {
  const drafts: Draft[] = [];
  const left: PlanLeft[] = [];
  let blockedBy: string | undefined;
  for (const option of optionsOf(m)) {
    const found = optionOf(model, option.name);
    const view = found.view;
    const leftOption = (text: string): void => {
      left.push({ id: found.id, title: found.title, role: 'option', text });
    };
    if (view.state === 'custom' || view.storedCustom === true) {
      leftOption(CUSTOM_TEXT);
      continue;
    }
    if (view.state === 'on') {
      if (option.mode !== undefined && (view.mode ?? 'on') !== option.mode) leftOption(`on, ${view.mode ?? 'on'}; the bundle uses ${option.mode}`);
      continue;
    }
    if (!view.canToggle) {
      blockedBy ??= view.howTo ?? '';
      continue;
    }
    if (view.held !== undefined) {
      blockedBy ??= view.held;
      continue;
    }
    // An option the user turned off is turned on again by the bundle: the row says so, since nothing else would.
    drafts.push(
      withNote(
        draftOf({
          target: { option: option.name },
          id: found.id,
          title: found.title,
          role: 'option',
          category: CATEGORY[m.role],
          order,
          view,
          to: 'on',
          mode: option.mode,
          gaps: [],
        }),
        offByYouNoteOf(view),
      ),
    );
  }
  return blockedBy === undefined ? { drafts, left } : { drafts, left, blockedBy };
}

/** Turning on a member that is not a part or an add-on: it comes on even with gaps; the gaps stay on its row. */
function freeUnit(model: PanelModel, m: Member, order: number): Unit {
  const unit = newUnit(m, false, order);
  const view = viewOf(model, m.feature);
  if (isCustom(model, m)) {
    unit.left.push(leftOf(model, m, CUSTOM_TEXT));
    return unit;
  }
  // On in another mode than the bundle uses: it stays as it is, and the row says so, as positionUnit does.
  if (memberState(model, m) === 'on' && m.mode !== undefined && (view.mode ?? 'on') !== m.mode) {
    unit.left.push(leftOf(model, m, `on, ${view.mode ?? 'on'}; the bundle uses ${m.mode}`));
  }
  if (memberState(model, m) !== 'on' && !manualWithOptions(m)) {
    // Without its own switch a member's options decide it; they are processed below.
    if (!view.canToggle && optionsOf(m).length === 0) unit.byHand.push({ id: m.feature, title: view.title, howTo: view.howTo ?? '' });
    else if (view.held !== undefined) {
      unit.byHand.push({ id: m.feature, title: view.title, howTo: view.held });
      return unit;
    } else if (view.canToggle) return withOptions(model, unit, m, order, memberDraft(model, m, 'on', order, offByYouNoteOf(view)));
  }
  return withOptions(model, unit, m, order);
}

/** Whether OMC_MEMORY=1 turns on the switch of a member by itself. */
function turnedOnByMemory(m: Member): boolean {
  const reader = entryOf(m.feature)?.reader;
  return reader !== undefined && UMBRELLA_READERS.has(reader);
}

/**
 * A part or an add-on: it comes on only when the rules below let it. Its gaps of `switch` kind are checked later.
 * `memoryOn` says that the plan leaves OMC_MEMORY on: a switch that it turns on is then written off when it is left out.
 */
function positionUnit(
  model: PanelModel,
  m: Member,
  withs: ReadonlySet<string>,
  withouts: ReadonlySet<string>,
  memoryOn: boolean,
  order: number,
): Unit {
  const unit = newUnit(m, true, order);
  const view = viewOf(model, m.feature);
  const state = memberState(model, m);
  if (isCustom(model, m)) {
    unit.left.push(leftOf(model, m, CUSTOM_TEXT));
    return unit;
  }
  if (state === 'on' && m.mode !== undefined && (view.mode ?? 'on') !== m.mode) {
    unit.left.push(leftOf(model, m, `on, ${view.mode ?? 'on'}; the bundle uses ${m.mode}`));
    return unit;
  }
  // OMC_MEMORY=1 turns this switch on by itself, so leaving it out writes its off value; the row must not claim it is left out.
  if (withouts.has(m.feature) && memoryOn && turnedOnByMemory(m)) {
    if (view.held !== undefined) {
      unit.byHand.push({ id: m.feature, title: view.title, howTo: view.held });
      return unit;
    }
    if (view.canToggle) {
      const draft = memberDraft(model, m, 'off', order, OFF_UNDER_MEMORY_NOTE);
      // A switch that is off already stays off: writing its off value removes no protection, so the draft asks for no consent.
      unit.drafts.push(isOnNow(model, m.feature) ? draft : { ...draft, consent: [] });
      unit.left.push(leftOf(model, m, 'you left it out'));
      return unit;
    }
  }
  if (state === 'on') return withOptions(model, unit, m, order);
  if (withouts.has(m.feature)) {
    unit.left.push(leftOf(model, m, 'you left it out'));
    return unit;
  }
  if (m.spec?.startsOff !== undefined && !withs.has(m.feature)) {
    unit.left.push(leftOf(model, m, m.spec.startsOff));
    return unit;
  }
  // A switch the panel cannot change is `byHand`; a feature with options is decided by its options alone.
  if (!view.canToggle) {
    if (optionsOf(m).length === 0) {
      unit.byHand.push({ id: m.feature, title: view.title, howTo: view.howTo ?? '' });
      return unit;
    }
    return withOptions(model, unit, m, order);
  }
  if (view.held !== undefined) {
    unit.byHand.push({ id: m.feature, title: view.title, howTo: view.held });
    return unit;
  }
  if (view.offByUser && !withs.has(m.feature)) {
    unit.left.push(leftOf(model, m, 'off, set by you'));
    return unit;
  }
  const missing = view.gaps.filter((gap) => gap.kind === 'missing').map((gap) => gap.text);
  if (missing.length > 0) {
    unit.left.push(leftOf(model, m, `left off: ${missing.join(' ')}`));
    return unit;
  }
  return withOptions(model, unit, m, order, memberDraft(model, m, 'on', order, offByYouNoteOf(view)));
}

/** Adds the options of a member to its unit, then the member's own draft when it has one. A blocked option sends the member to `byHand`. */
function withOptions(model: PanelModel, unit: Unit, m: Member, order: number, memberChange?: Draft): Unit {
  const pieces = optionPieces(model, m, order);
  unit.drafts.push(...pieces.drafts);
  unit.left.push(...pieces.left);
  if (pieces.blockedBy !== undefined) {
    unit.byHand.push({ id: m.feature, title: viewOf(model, m.feature).title, howTo: pieces.blockedBy });
    return unit;
  }
  if (memberChange !== undefined) unit.drafts.push(memberChange);
  return unit;
}

function onAfterSet(model: PanelModel, units: Unit[]): Set<SwitchId> {
  const planned = new Set<SwitchId>();
  for (const unit of units) {
    if (unit.removed) continue;
    for (const draft of unit.drafts) if (draft.change.to === 'on') planned.add(draft.id);
  }
  return planned;
}

/** The switches that a feature needs, from the registry. An option has no needs of its own. */
function needsOf(id: SwitchId): Set<SwitchId> {
  const needs = new Set<SwitchId>();
  if (id.startsWith('option:')) return needs;
  for (const need of entryOf(id)?.needs ?? []) for (const switchId of switchesOf(need, REGISTRY)) needs.add(switchId);
  return needs;
}

/** The switches that a draft's need depends on: a feature turned on by another change is needed by it. */
function neededBy(drafts: Draft[]): Set<SwitchId> {
  const needed = new Set<SwitchId>();
  for (const draft of drafts) for (const id of needsOf(draft.id)) needed.add(id);
  return needed;
}

/**
 * The order of the changes: a change that another change of the plan needs comes first; the rest keep the order of their categories
 * and of the data. A change waits only for the changes it needs. A loop of needs has no first change, so the first one waiting goes.
 */
function sortDrafts(drafts: Draft[]): Draft[] {
  const needed = neededBy(drafts);
  const rank = (draft: Draft): number => (needed.has(draft.id) ? 0 : draft.category);
  const waiting = [...drafts].sort((a, b) => rank(a) - rank(b) || a.order - b.order);
  const needs = new Map<Draft, Set<SwitchId>>(drafts.map((draft) => [draft, needsOf(draft.id)]));
  const sorted: Draft[] = [];
  while (waiting.length > 0) {
    const ready = waiting.findIndex((draft) => !waiting.some((other) => other !== draft && needs.get(draft)?.has(other.id) === true));
    sorted.push(...waiting.splice(ready < 0 ? 0 : ready, 1));
  }
  return sorted;
}

function askable(model: PanelModel, m: Member): boolean {
  return viewOf(model, m.feature).canToggle && !offeredByHandOf(model, m);
}

export function planOn(model: PanelModel, catalog: Catalog, b: BundleEntry, options: PlanOptions): BundlePlan {
  const picks = options.picks ?? [];
  const withs = new Set(options.with ?? []);
  const withouts = new Set(options.without ?? []);
  const questions: PlanQuestion[] = [];
  const units: Unit[] = [];
  const byHand: PlanByHand[] = [];
  let order = 0;
  if (b.core.some((item) => item.feature === 'memory')) {
    byHand.push({ id: 'memory', title: viewOf(model, 'memory').title, howTo: MEMORY_REVIEW_NOTE });
  }

  for (const item of b.core) units.push(freeUnit(model, { role: 'core', feature: item.feature, spec: item, mode: item.mode }, order++));

  for (const choice of b.choices) {
    const members: Member[] = choice.of.map((item): Member => ({
      role: choice.pick === 'all' ? 'part' : 'route',
      feature: item.feature,
      spec: item,
      mode: item.mode,
    }));
    if (choice.pick === 'all') continue;
    // A route the panel cannot switch goes to `byHand` on every plan, whether or not it was picked.
    for (const m of members) {
      if (offeredByHandOf(model, m)) byHand.push({ id: m.feature, title: viewOf(model, m.feature).title, howTo: viewOf(model, m.feature).howTo ?? '' });
    }
    const onRoutes = members.filter((m) => memberState(model, m) === 'on');
    // A pick of a route the panel cannot switch still answers the question; that route stays in `byHand`.
    const pickedAny = members.filter((m) => picks.includes(m.feature));
    const pickedHere = pickedAny.filter((m) => !offeredByHandOf(model, m));
    const offerable = members.filter((m) => askable(model, m));
    if (choice.pick === 'one') {
      if (pickedAny.length > 1) return invalidPlan(b.id, 'on', 'Pick one of these.');
      const other = pickedAny.find((m) => !onRoutes.includes(m));
      if (onRoutes.length > 0 && other !== undefined) {
        return invalidPlan(b.id, 'on', `Turn off ${viewOf(model, onRoutes[0].feature).title} first; only one of these can be on.`);
      }
      if (onRoutes.length === 0 && pickedHere.length === 1) units.push(freeUnit(model, pickedHere[0], order++));
      else if (onRoutes.length === 0 && pickedAny.length === 0 && offerable.length > 0) {
        questions.push(questionOf(model, choice.id, choice.title, 'one', offerable, choice.of));
      }
    } else {
      for (const m of pickedHere) units.push(freeUnit(model, m, order++));
      if (onRoutes.length === 0 && pickedAny.length === 0 && offerable.length > 0) {
        questions.push(questionOf(model, choice.id, choice.title, 'any', offerable, choice.of));
      }
    }
  }

  b.uses.forEach((use, index) => {
    const members: Member[] = use.anyOf.map((feature): Member => ({ role: 'uses', feature, mode: homeModeOf(catalog, feature) }));
    if (members.length === 1) {
      units.push(freeUnit(model, members[0], order++));
      return;
    }
    const pickedAny = members.filter((m) => picks.includes(m.feature));
    for (const m of pickedAny) units.push(freeUnit(model, m, order++));
    const onAny = members.some((m) => memberState(model, m) === 'on');
    const offerable = members.filter((m) => askable(model, m));
    if (!onAny && pickedAny.length === 0 && offerable.length > 0) {
      questions.push(questionOf(model, `uses-${index + 1}`, 'Needs one of', 'any', offerable, []));
    }
  });

  const memoryOn = isOnNow(model, 'memory') || onAfterSet(model, units).has('memory');
  for (const item of b.choices.filter((choice) => choice.pick === 'all').flatMap((choice) => choice.of)) {
    units.push(positionUnit(model, { role: 'part', feature: item.feature, spec: item, mode: item.mode }, withs, withouts, memoryOn, order++));
  }
  for (const item of b.addons) {
    units.push(positionUnit(model, { role: 'addon', feature: item.feature, spec: item, mode: item.mode }, withs, withouts, memoryOn, order++));
  }

  // A part or an add-on whose `switch` need cannot be met once the changes are made is removed; the rest are checked
  // again, since each one removed can be the only switch another one needs.
  let changed = true;
  while (changed) {
    changed = false;
    const planned = onAfterSet(model, units);
    for (const unit of units) {
      if (!unit.positional || unit.removed || unit.drafts.length === 0) continue;
      const gap = viewOf(model, unit.member.feature).gaps.find(
        (candidate) => candidate.kind === 'switch' && !(candidate.anyOf ?? []).some((id) => isOnNow(model, id) || planned.has(id)),
      );
      if (gap === undefined) continue;
      unit.removed = true;
      unit.drafts = [];
      unit.byHand = [];
      unit.left = [leftOf(model, unit.member, `left off: turn on ${listTitles((gap.anyOf ?? []).map((id) => titleOfId(model, id)))} first`)];
      changed = true;
    }
  }

  const live = units.filter((unit) => !unit.removed);
  const left = units.flatMap((unit) => unit.left);
  const handAll = [...byHand, ...units.flatMap((unit) => unit.byHand)];
  const drafts = dedupe(sortDrafts(live.flatMap((unit) => unit.drafts)));
  const pending = questions.length > 0;
  const finalDrafts = pending ? [] : drafts;
  return assemble({
    model,
    catalog,
    bundle: b.id,
    to: 'on',
    status: pending ? 'needs-pick' : finalDrafts.length > 0 ? 'ready' : 'nothing',
    drafts: finalDrafts,
    left,
    byHand: handAll,
    questions,
  });
}

function questionOf(
  model: PanelModel,
  id: string,
  title: string,
  pick: 'one' | 'any',
  offerable: Member[],
  items: Array<BundleMember & OptionalTexts>,
): PlanQuestion {
  return {
    id,
    title,
    pick,
    options: offerable.map((m) => {
      const view = viewOf(model, m.feature);
      const item = items.find((candidate) => candidate.feature === m.feature);
      return {
        feature: m.feature,
        title: view.title,
        ready: view.missing.length === 0,
        missing: view.missing,
        ...(item?.startsOff === undefined ? {} : { startsOff: item.startsOff }),
      };
    }),
  };
}

function dedupe(drafts: Draft[]): Draft[] {
  const seen = new Set<SwitchId>();
  return drafts.filter((draft) => {
    if (seen.has(draft.id)) return false;
    seen.add(draft.id);
    return true;
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Turning off

/** The option lines of a member: each option that stays on, with the command that turns it off. */
function optionLeft(model: PanelModel, m: Member): PlanLeft[] {
  return optionsOf(m).flatMap((option) => {
    const found = optionOf(model, option.name);
    if (found.view.state !== 'on') return [];
    return [
      {
        id: found.id,
        title: found.title,
        role: 'option' as const,
        text: `this option stays on; turn it off with: omc features unset ${found.owner} ${option.name}`,
      },
    ];
  });
}

export function planOff(model: PanelModel, catalog: Catalog, b: BundleEntry, options: PlanOptions): BundlePlan {
  const also = new Set(options.also ?? []);
  const members = allMembersOf(b);
  const left: PlanLeft[] = [];
  const byHand: PlanByHand[] = [];
  const pending: Member[] = [];

  for (const m of members) {
    // One option can belong to several members of a bundle; it is listed once.
    for (const item of optionLeft(model, m)) if (!left.some((other) => other.id === item.id)) left.push(item);
    const view = viewOf(model, m.feature);
    const state = memberState(model, m);
    if (state === 'off' && !readerCannotTell(model, m)) continue;
    if (state === 'custom' || view.storedCustom === true) {
      left.push(leftOf(model, m, CUSTOM_TEXT));
      continue;
    }
    // A switch the panel cannot change, with options: no row for the member; its options are listed above.
    if (!view.canToggle && optionsOf(m).length > 0) continue;
    if (!view.canToggle) {
      byHand.push({ id: m.feature, title: view.title, howTo: `Undo by hand: ${view.howTo ?? ''}` });
      continue;
    }
    if (view.held !== undefined) {
      // With `also` naming security, the write turns off strict that settings.json sets: only a limit a config file keeps on is then left.
      const again = view.forcedByStrict === true && view.source === 'settings' && also.has('security') ? ` ${STRICT_RERUN_NOTE}` : '';
      byHand.push({ id: m.feature, title: view.title, howTo: `${view.held}${again}` });
      continue;
    }
    // Another place keeps it on after a reset, and `off` does not turn it off either: only the place named in the note can.
    const second = view.secondSource;
    if (second?.offWorks === false && view.whenUnset.state !== 'on') {
      byHand.push({ id: m.feature, title: view.title, howTo: `${second.note} Then turn off this bundle again.` });
      continue;
    }
    if (view.whenUnset.state === 'on' && view.source === 'default') {
      left.push(leftOf(model, m, ON_BY_DEFAULT));
      continue;
    }
    pending.push(m);
  }

  // Turning off removes protection and the default is not on: kept unless `also` names it.
  const staticKeep = new Map<string, string>();
  for (const m of pending) {
    const view = viewOf(model, m.feature);
    if (!also.has(m.feature) && view.whenUnset.state !== 'on' && view.effects.some((e) => e.when === 'off' && e.kind === 'removes-protection')) {
      staticKeep.set(m.feature, 'kept: turning it off removes protection');
    }
  }

  // A feature that stays on keeps the switches it needs; a bundle with state on, partly or setup keeps its uses. Repeated until nothing new is kept.
  const bundleStates = catalog.bundles
    .filter((other) => other.id !== b.id)
    .map((other) => ({ title: other.title, state: viewOfBundle(model, catalog, other).state, uses: other.uses.flatMap((use) => use.anyOf) }))
    .filter((other) => other.state === 'on' || other.state === 'partly' || other.state === 'setup');
  const pendingIds = new Set(pending.map((m) => m.feature));
  // A kept switch stays on, so the features that need it keep it in turn. Each switch keeps the first reason found for it.
  const kept = new Map<string, string>();
  let grew = true;
  while (grew) {
    grew = false;
    const found = new Map<string, string>();
    for (const feature of model.features) {
      // Stays on: on and not being turned off, or kept by an earlier round.
      const stays = feature.state === 'on' && (!pendingIds.has(feature.id) || kept.has(feature.id));
      if (!stays || also.has(feature.id)) continue;
      for (const need of entryOf(feature.id)?.needs ?? []) {
        // A possibility of a feature that stays on keeps it, even when another possibility works too.
        for (const id of switchesOf(need, REGISTRY)) {
          if (!pendingIds.has(id) || kept.has(id) || also.has(id) || found.has(id)) continue;
          found.set(id, `${feature.title} uses it`);
        }
      }
    }
    for (const other of bundleStates) {
      for (const id of other.uses) {
        if (!pendingIds.has(id) || kept.has(id) || also.has(id) || found.has(id)) continue;
        found.set(id, `${other.title} uses it`);
      }
    }
    for (const [id, text] of found) {
      kept.set(id, text);
      grew = true;
    }
  }

  const drafts: Draft[] = [];
  let order = 0;
  for (const m of pending) {
    const view = viewOf(model, m.feature);
    const reason = kept.get(m.feature) ?? staticKeep.get(m.feature);
    if (reason !== undefined) {
      left.push(leftOf(model, m, reason));
      continue;
    }
    // A reset that leaves the feature on through another place is replaced by `off`, which turns it off; a default that is on still resets.
    const viaOff = view.secondSource !== undefined && view.whenUnset.state !== 'on';
    const readerDepends = readerCannotTell(model, m);
    if (view.canReset && !viaOff && !readerDepends) {
      const note = view.whenUnset.state === 'on' ? SET_BY_YOU_NOTE : view.whenUnset.state === 'depends' ? DEPENDS_NOTE : undefined;
      drafts.push(withNote(memberDraft(model, m, 'reset', order++), note));
      continue;
    }
    const offNote = readerDepends ? READER_DEPENDS_OFF_NOTE : viaOff ? SECOND_SOURCE_OFF_NOTE : NOT_REMEMBERED;
    drafts.push(withNote(memberDraft(model, m, 'off', order++), offNote));
  }

  return assemble({
    model,
    catalog,
    bundle: b.id,
    to: 'off',
    status: drafts.length > 0 ? 'ready' : 'nothing',
    drafts: sortDrafts(dedupe(drafts)),
    left,
    byHand,
    questions: [],
  });
}

/** A draft whose row carries one more note: the default it goes back to. */
function withNote(draft: Draft, note: string | undefined): Draft {
  if (note === undefined) return draft;
  const row = { ...draft.row, note: draft.row.note === undefined ? note : `${draft.row.note} ${note}` };
  return { ...draft, row };
}
