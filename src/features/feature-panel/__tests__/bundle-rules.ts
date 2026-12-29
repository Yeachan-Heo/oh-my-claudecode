/**
 * Rules for the bundle data (plan part 4, table "Reguły danych"). `bundles.test.ts` runs them on the repo catalog and
 * the one-off script runs them on katalog.json. Every rule returns its errors and changes nothing.
 * Rules 4–7 need `switchesOf` (FP/needs.ts), which is not in the repo yet, so they are not here.
 */
import type { BundleEntry, BundleMember, Effect, EffectKind, FeatureConflict, OptionalTexts, Registry, StandaloneEntry, Switch } from '../types.js';
import { STANDALONE_REASONS } from '../types.js';

export interface RuleError {
  rule: number;
  /** A bundle id, a feature id, a setting name, or a conflict pair. */
  id: string;
  message: string;
}

/** What the rules need from a registry entry: its switch and its effects. */
export interface Lookup {
  switch: Switch;
  effects: readonly Effect[];
}

export interface RuleData {
  bundles: readonly BundleEntry[];
  standalone: readonly StandaloneEntry[];
  conflicts: readonly FeatureConflict[];
}

export interface RuleInput extends RuleData {
  /** Feature id to its switch and effects. */
  features: ReadonlyMap<string, Lookup>;
  /** Setting name of each option to its switch and effects. */
  options: ReadonlyMap<string, Lookup>;
  skillExists: (name: string) => boolean;
  /** Rules 1 and 13 also check the whole catalog: every feature has a home, and all eight starters are used. */
  complete: boolean;
}

/** Rules 4–7 are not checked: they need `switchesOf`. */
export const NOT_CHECKED: readonly number[] = [4, 5, 6, 7];

export function ruleInput(registry: Registry, data: RuleData, skillExists: (name: string) => boolean, complete: boolean): RuleInput {
  const features = new Map<string, Lookup>();
  for (const feature of registry.features) features.set(feature.id, { switch: feature.switch, effects: feature.effects });
  const options = new Map<string, Lookup>();
  for (const setting of registry.settings) {
    if (setting.kind === 'option') options.set(setting.name, { switch: setting.switch, effects: setting.effects });
  }
  return { ...data, features, options, skillExists, complete };
}

type Slot = 'core' | 'road' | 'part' | 'addon';

interface Seat {
  slot: Slot;
  where: string;
  member: BundleMember & OptionalTexts;
}

/** Every member of a bundle. In a `one` or `any` choice a member is a road; in an `all` choice it is a part. */
function seatsOf(bundle: BundleEntry): Seat[] {
  return [
    ...bundle.core.map((member): Seat => ({ slot: 'core', where: 'core', member })),
    ...bundle.choices.flatMap((choice) =>
      choice.of.map((member): Seat => ({ slot: choice.pick === 'all' ? 'part' : 'road', where: `choice ${choice.id}`, member })),
    ),
    ...bundle.addons.map((member): Seat => ({ slot: 'addon', where: 'addons', member })),
  ];
}

const err = (rule: number, id: string, message: string): RuleError => ({ rule, id, message });
const length = (text: string): number => Array.from(text).length;
const SERIOUS: readonly EffectKind[] = ['costs-money', 'sends-data', 'blocks', 'removes-protection'];

function modesOf(sw: Switch): string[] {
  const modes = sw.kind === 'env' ? sw.modes : sw.kind === 'command' ? sw.env?.modes : undefined;
  return modes?.map((mode) => mode.value) ?? [];
}

/** The effects that apply when the switch is on in `mode`: effects of another mode do not count. */
function onEffects(effects: readonly Effect[], mode: string | undefined): Effect[] {
  return effects.filter((effect) => effect.when === 'on' && (effect.mode === undefined || effect.mode === mode));
}

function effectKindsOf(seat: Seat, input: RuleInput): EffectKind[] {
  const feature = input.features.get(seat.member.feature);
  const own = feature === undefined ? [] : onEffects(feature.effects, seat.member.mode);
  const fromOptions = (seat.member.options ?? []).flatMap((option) => {
    const setting = input.options.get(option.name);
    return setting === undefined ? [] : onEffects(setting.effects, option.mode);
  });
  return [...own, ...fromOptions].map((effect) => effect.kind);
}

/** Rule 1: a feature has one home: a core, a choice member, an add-on or a standalone entry. */
export function ruleOne(input: RuleInput): RuleError[] {
  const homes = new Map<string, string[]>();
  const add = (feature: string, home: string): void => {
    homes.set(feature, [...(homes.get(feature) ?? []), home]);
  };
  for (const bundle of input.bundles) for (const seat of seatsOf(bundle)) add(seat.member.feature, bundle.id);
  for (const entry of input.standalone) add(entry.feature, 'standalone');
  const errors: RuleError[] = [];
  for (const [feature, where] of homes) {
    if (where.length > 1) errors.push(err(1, feature, `more than one home: ${where.join(', ')}`));
  }
  if (input.complete) {
    for (const id of input.features.keys()) {
      if (!homes.has(id)) errors.push(err(1, id, 'no home in any bundle or standalone'));
    }
  }
  return errors;
}

/** Rule 2: every id exists in the registry, and `uses` does not point at a member of its own bundle. */
export function ruleTwo(input: RuleInput): RuleError[] {
  const errors: RuleError[] = [];
  for (const bundle of input.bundles) {
    const own = new Set(seatsOf(bundle).map((seat) => seat.member.feature));
    for (const seat of seatsOf(bundle)) {
      if (!input.features.has(seat.member.feature)) errors.push(err(2, bundle.id, `${seat.where}: unknown feature ${seat.member.feature}`));
      for (const option of seat.member.options ?? []) {
        if (!input.options.has(option.name)) errors.push(err(2, bundle.id, `${seat.member.feature}: unknown option ${option.name}`));
      }
    }
    for (const use of bundle.uses) {
      for (const id of use.anyOf) {
        if (!input.features.has(id)) errors.push(err(2, bundle.id, `uses: unknown feature ${id}`));
        else if (own.has(id)) errors.push(err(2, bundle.id, `uses: ${id} is a member of this bundle`));
      }
    }
  }
  for (const entry of input.standalone) {
    if (!input.features.has(entry.feature)) errors.push(err(2, entry.feature, 'standalone: unknown feature'));
  }
  return errors;
}

/** Rule 3: `uses` creates no loop between bundles: a bundle that uses another, which uses it back. */
export function ruleThree(input: RuleInput): RuleError[] {
  const homeOf = new Map<string, string>();
  for (const bundle of input.bundles) for (const seat of seatsOf(bundle)) homeOf.set(seat.member.feature, bundle.id);
  const uses = new Map<string, string[]>();
  for (const bundle of input.bundles) {
    const homes = bundle.uses
      .flatMap((use) => use.anyOf)
      .map((id) => homeOf.get(id))
      .filter((home): home is string => home !== undefined && home !== bundle.id);
    uses.set(bundle.id, homes);
  }
  const done = new Set<string>();
  const cyclic = new Set<string>();
  const visit = (id: string, path: string[]): void => {
    const at = path.indexOf(id);
    if (at >= 0) {
      for (const member of path.slice(at)) cyclic.add(member);
      return;
    }
    if (done.has(id)) return;
    for (const next of uses.get(id) ?? []) visit(next, [...path, id]);
    done.add(id);
  };
  for (const bundle of input.bundles) visit(bundle.id, []);
  return [...cyclic].map((id) => err(3, id, 'uses a bundle that leads back to this one'));
}

/** Rule 8: a switch with modes names a mode that exists, for the feature and for each option of a member. */
export function ruleEight(input: RuleInput): RuleError[] {
  const errors: RuleError[] = [];
  const check = (bundle: BundleEntry, name: string, sw: Switch | undefined, mode: string | undefined): void => {
    if (sw === undefined) return;
    const modes = modesOf(sw);
    if (modes.length === 0) return;
    if (mode === undefined) errors.push(err(8, bundle.id, `${name} has modes (${modes.join(', ')}); the bundle must name one`));
    else if (!modes.includes(mode)) errors.push(err(8, bundle.id, `${name} has no mode ${mode}`));
  };
  for (const bundle of input.bundles) {
    for (const seat of seatsOf(bundle)) {
      check(bundle, seat.member.feature, input.features.get(seat.member.feature)?.switch, seat.member.mode);
      for (const option of seat.member.options ?? []) check(bundle, option.name, input.options.get(option.name)?.switch, option.mode);
    }
  }
  return errors;
}

/** Rule 9: a part or an add-on with a serious effect has `startsOff` or `onBecause`, and never both. */
export function ruleNine(input: RuleInput): RuleError[] {
  const errors: RuleError[] = [];
  for (const bundle of input.bundles) {
    for (const seat of seatsOf(bundle)) {
      if (seat.slot !== 'part' && seat.slot !== 'addon') continue;
      if (!effectKindsOf(seat, input).some((kind) => SERIOUS.includes(kind))) continue;
      const { startsOff, onBecause } = seat.member;
      if (startsOff !== undefined && onBecause !== undefined) errors.push(err(9, bundle.id, `${seat.member.feature}: has both startsOff and onBecause`));
      else if (startsOff === undefined && onBecause === undefined) errors.push(err(9, bundle.id, `${seat.member.feature}: serious effect with neither startsOff nor onBecause`));
    }
  }
  return errors;
}

/** Rule 10: `onBecause` is not on a road of `one` or `any`, and `startsOff` is not on the core. */
export function ruleTen(input: RuleInput): RuleError[] {
  const errors: RuleError[] = [];
  for (const bundle of input.bundles) {
    for (const seat of seatsOf(bundle)) {
      if (seat.slot === 'core' && seat.member.startsOff !== undefined) errors.push(err(10, bundle.id, `core ${seat.member.feature}: startsOff is not allowed in the core`));
      if (seat.slot === 'road' && seat.member.onBecause !== undefined) errors.push(err(10, bundle.id, `${seat.member.feature}: onBecause is not allowed on a road`));
    }
  }
  return errors;
}

/** Rule 11: a choice has at least two items; `all` is the only choice, with an empty core, `without` on every part, and one part without `startsOff`. */
export function ruleEleven(input: RuleInput): RuleError[] {
  const errors: RuleError[] = [];
  for (const bundle of input.bundles) {
    for (const choice of bundle.choices) {
      if (choice.of.length < 2) errors.push(err(11, bundle.id, `choice ${choice.id} has ${choice.of.length} item(s); it needs at least two`));
      if (choice.pick !== 'all') continue;
      if (bundle.choices.length > 1 || bundle.core.length > 0) errors.push(err(11, bundle.id, 'pick all must be the only choice, with an empty core'));
      for (const item of choice.of) {
        if (item.without === undefined) errors.push(err(11, bundle.id, `part ${item.feature} has no without`));
      }
      if (choice.of.length > 0 && choice.of.every((item) => item.startsOff !== undefined)) {
        errors.push(err(11, bundle.id, `every part of ${choice.id} has startsOff; at least one must not`));
      }
    }
  }
  return errors;
}

const limit = (text: string, max: number, what: string): string | undefined =>
  length(text) > max ? `${what} has ${length(text)} characters; at most ${max}` : undefined;

/** Rule 12: a bundle has a member in the core or in a choice; its texts fit their limits. */
export function ruleTwelve(input: RuleInput): RuleError[] {
  const errors: RuleError[] = [];
  for (const bundle of input.bundles) {
    if (bundle.core.length === 0 && bundle.choices.every((choice) => choice.of.length === 0)) {
      errors.push(err(12, bundle.id, 'no member in the core or in a choice'));
    }
    const messages = [
      limit(bundle.title, 40, 'title'),
      limit(bundle.summary, 110, 'summary'),
      ...bundle.choices.map((choice) => limit(choice.title, 40, `choice ${choice.id} title`)),
      ...seatsOf(bundle).flatMap((seat) =>
        (['without', 'startsOff', 'onBecause'] as const).map((key) => {
          const text = seat.member[key];
          return text === undefined ? undefined : limit(text, 110, `${seat.member.feature} ${key}`);
        }),
      ),
    ];
    for (const message of messages) if (message !== undefined) errors.push(err(12, bundle.id, message));
  }
  return errors;
}

/** Rule 13: each `starter` is 1 to 8 and used once; with `complete`, all eight are used. */
export function ruleThirteen(input: RuleInput): RuleError[] {
  const errors: RuleError[] = [];
  const holders = new Map<number, string[]>();
  for (const bundle of input.bundles) {
    const { starter } = bundle;
    if (starter === undefined) continue;
    if (!Number.isInteger(starter) || starter < 1 || starter > 8) {
      errors.push(err(13, bundle.id, `starter ${starter} is not a number from 1 to 8`));
      continue;
    }
    holders.set(starter, [...(holders.get(starter) ?? []), bundle.id]);
  }
  for (const [starter, ids] of holders) {
    if (ids.length > 1) for (const id of ids) errors.push(err(13, id, `starter ${starter} is used by ${ids.length} bundles`));
  }
  if (input.complete) {
    for (let starter = 1; starter <= 8; starter += 1) {
      if (!holders.has(starter)) errors.push(err(13, `starter ${starter}`, 'no bundle has it'));
    }
  }
  return errors;
}

/** Rule 14: a conflict pair has two different registry features, appears once in either order, and its text is one sentence. */
export function ruleFourteen(input: RuleInput): RuleError[] {
  const errors: RuleError[] = [];
  const pairs = new Map<string, number>();
  for (const conflict of input.conflicts) {
    const id = `${conflict.a}|${conflict.b}`;
    if (conflict.a === conflict.b) errors.push(err(14, id, 'a feature cannot conflict with itself'));
    for (const feature of [conflict.a, conflict.b]) {
      if (!input.features.has(feature)) errors.push(err(14, id, `unknown feature ${feature}`));
    }
    const key = [conflict.a, conflict.b].sort().join('|');
    pairs.set(key, (pairs.get(key) ?? 0) + 1);
    if (length(conflict.text) > 110) errors.push(err(14, id, `text has ${length(conflict.text)} characters; at most 110`));
    if (!conflict.text.endsWith('.') || conflict.text.slice(0, -1).includes('. ')) errors.push(err(14, id, 'text is not one sentence ending with a full stop'));
  }
  for (const [key, count] of pairs) if (count > 1) errors.push(err(14, key, `listed ${count} times`));
  return errors;
}

/** Rule 15: two features that one bundle turns on without asking are not a conflict pair. */
export function ruleFifteen(input: RuleInput): RuleError[] {
  const errors: RuleError[] = [];
  for (const bundle of input.bundles) {
    const automatic = new Set<string>();
    for (const seat of seatsOf(bundle)) {
      if (seat.slot === 'core' || ((seat.slot === 'part' || seat.slot === 'addon') && seat.member.startsOff === undefined)) {
        automatic.add(seat.member.feature);
      }
    }
    for (const conflict of input.conflicts) {
      if (automatic.has(conflict.a) && automatic.has(conflict.b)) {
        errors.push(err(15, bundle.id, `${conflict.a} and ${conflict.b} are both turned on without asking`));
      }
    }
  }
  return errors;
}

/** Rule 16: a standalone entry has a listed kind and a reason of 20 to 110 characters; kind CONFLICT needs a pair. */
export function ruleSixteen(input: RuleInput): RuleError[] {
  const errors: RuleError[] = [];
  const kinds: readonly string[] = STANDALONE_REASONS;
  for (const entry of input.standalone) {
    if (!kinds.includes(entry.kind)) errors.push(err(16, entry.feature, `unknown kind ${entry.kind}`));
    const size = length(entry.reason);
    if (size < 20 || size > 110) errors.push(err(16, entry.feature, `reason has ${size} characters; 20 to 110`));
    if (entry.kind === 'CONFLICT' && !input.conflicts.some((conflict) => conflict.a === entry.feature || conflict.b === entry.feature)) {
      errors.push(err(16, entry.feature, 'kind CONFLICT but no pair in conflicts'));
    }
  }
  return errors;
}

/** Rule 17: every skill of a bundle has its SKILL.md. */
export function ruleSeventeen(input: RuleInput): RuleError[] {
  const errors: RuleError[] = [];
  for (const bundle of input.bundles) {
    for (const name of bundle.skills) {
      if (name.includes('/') || !input.skillExists(name)) errors.push(err(17, bundle.id, `no skills/${name}/SKILL.md`));
    }
  }
  return errors;
}

export const RULES: ReadonlyArray<readonly [number, (input: RuleInput) => RuleError[]]> = [
  [1, ruleOne],
  [2, ruleTwo],
  [3, ruleThree],
  [8, ruleEight],
  [9, ruleNine],
  [10, ruleTen],
  [11, ruleEleven],
  [12, ruleTwelve],
  [13, ruleThirteen],
  [14, ruleFourteen],
  [15, ruleFifteen],
  [16, ruleSixteen],
  [17, ruleSeventeen],
];

/** Runs every rule that is checked here. */
export function checkRules(input: RuleInput): RuleError[] {
  return RULES.flatMap(([, rule]) => rule(input));
}
