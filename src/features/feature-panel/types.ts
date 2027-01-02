/**
 * Types of the feature panel (`omc features`): the registry entries, the state the panel shows, the changes it applies and
 * the screen. The screen is written against these types and sample data only, so they describe every field it may show.
 */

import type { WhatsNewRequirement } from '../whats-new/types.js';

/** The twelve groups of the panel. Each id is the name of its file in `FP/entries/`. */
export type GroupId =
  | 'memory'
  | 'messages'
  | 'browser'
  | 'teams'
  | 'planning'
  | 'long-running'
  | 'safety'
  | 'code'
  | 'git'
  | 'cost'
  | 'models'
  | 'sessions';

export interface Group {
  id: GroupId;
  /** English title shown as the group heading. */
  title: string;
  /** One line, English. */
  description: string;
}

/** Checks that `needs` and the diagnosis name. */
export type CheckName = 'telegram-token' | 'vision-model' | 'media-provider' | 'browser-found' | 'reply-listening';

/** Names of the readers that give a second source for a switch (see `FeatureEntry.reader`). */
export type ReaderName =
  | 'DISCIPLINE'
  | 'AUTO_MEMORY'
  | 'AUTO_CHECK'
  | 'AUTO_CHECKPOINT'
  | 'REPLY_ENABLED'
  | 'HOMEASSISTANT'
  | 'HOMEASSISTANT_TOOLS'
  | 'NOTIFY'
  // The memory switches that OMC_MEMORY turns on, one reader each: see MEMORY_READER_OF in readers.ts.
  | 'MEMORY_INDEX'
  | 'MEMORY_RECALL'
  | 'MEMORY_RECALL_SEARCH'
  | 'MEMORY_HISTORY'
  | 'MEMORY_OFF_RECORD';

/** A value the panel may print: its name and label come from the registry. */
export type Mode = { value: string; label: string };

/** The values that turn an env switch on and off. `onAlso` and `offAlso` add values that count as on or off. */
export type OnOff = { on: string; off: string; onAlso?: string[]; offAlso?: string[]; modes?: Mode[] };

export type ListItem = {
  env: 'OMC_ENABLE_TOOLS' | 'OMC_CHANNEL_SOURCES';
  item: string;
  /** Items that work without the variable, e.g. ['inbox']. A write keeps them. */
  unsetItems?: string[];
};

/** The user file of the config that holds a key: settings.json-like config files, and the voice calls file. */
export type ConfigFile = 'omc-config' | 'omc-jsonc' | 'global' | 'voice-calls';

export type AdapterName = 'browser' | 'guard-set' | 'policy' | 'mobile' | 'gui' | 'telemetry' | 'hud' | 'wait';

/** How a feature or option is switched on and off. */
export type Switch =
  | ({ kind: 'env'; env: string } & OnOff)
  | ({ kind: 'list' } & ListItem)
  | {
      kind: 'config';
      file: ConfigFile;
      path: string;
      /** The JSON value of each state: a boolean, or a text such as `fast`. */
      on: boolean | string;
      off: boolean | string;
      /** A variable that wins over the file. */
      env?: string;
    }
  | {
      kind: 'command';
      adapter: AdapterName;
      item?: string;
      /** A variable written before the command runs. */
      env?: { env: string } & OnOff;
    }
  /**
   * For a value the user must set by hand, e.g. `OMC_JEV`. The panel shows the state and the instruction.
   * `readByOmc`: the omc commands also read `env` from settings.json, so any text that is not blank there is loaded (see
   * loadableVariables). Not for a secret: entryProblems refuses it.
   */
  | { kind: 'manual'; env?: string; off?: string; howTo: string; readByOmc?: true };

export type WhenUnset = { state: 'on' | 'off' } | { state: 'depends'; note: string };

/** Every effect kind. `entryProblems` (coverage-scan.ts) reports an effect whose kind is not listed here. */
export const EFFECT_KINDS = [
  'costs-money',
  'sends-data',
  'blocks',
  'writes-files',
  'git-or-github',
  'removes-protection',
  /** Starts another program in the background or listens on a port. */
  'runs-program',
  /** Claude sees a shortened or changed version of some text. */
  'less-context',
] as const;
export type EffectKind = (typeof EFFECT_KINDS)[number];

export interface Effect {
  kind: EffectKind;
  /** One sentence, English. */
  text: string;
  /** The change that causes the effect. */
  when: 'on' | 'off';
  /** Only in this mode. */
  mode?: string;
}

/** A condition on a need: it is checked only while `env` holds `value`, or, with `not`, only while `env` holds any other value. */
export interface NeedWhen {
  env: string;
  value: string;
  ignoreCaseAndSpace?: boolean;
  not?: boolean;
}

export type Need =
  | { kind: 'program'; anyOf: string[]; minVersion?: string }
  /**
   * One of the names must hold: set to its `values` entry when there is one, otherwise non-empty and matching `pattern` if given.
   * `readBy: 'session'`: a hook, skill or script that Claude runs reads the variable from the shell, settings.json or the project settings files, so those count for a command-line feature too.
   */
  | { kind: 'env'; anyOf: string[]; values?: Record<string, string>; pattern?: RegExp; readBy?: 'session'; when?: NeedWhen }
  | { kind: 'feature'; anyOf: string[] }
  | ({ kind: 'listed' } & ListItem)
  /**
   * `blockRequired`: a `notifications.enabled` need is met by the environment alone when the file has no notifications block, as
   * getNotificationConfig reads it. A scheduled job starts with no notification variables, so it needs the block and sets this.
   */
  | { kind: 'config'; file: ConfigFile; path: string; blockRequired?: boolean }
  /** A command the user must run, e.g. 'omc pr-watch daemon start'. */
  | { kind: 'command'; run: string; check?: CheckName }
  | { kind: 'platform'; os: NodeJS.Platform[] }
  /** Node.js `major` or newer. `global` is a global name that also meets the need on an older Node (WebSocket behind a flag on Node 20 and 21). */
  | { kind: 'node'; major: number; global?: string }
  | { kind: 'check'; name: CheckName }
  /** One of the needs in `of` must hold. Its sentences are joined into one, with ' Or: ' between the members. */
  | { kind: 'any'; of: Need[]; when?: NeedWhen };

/** The needs that a need stands for: the need itself, or for `any`, the leaves of its members, each in turn. */
export function leafNeeds(need: Need): Need[] {
  return need.kind === 'any' ? need.of.flatMap(leafNeeds) : [need];
}

export interface FeatureEntry {
  id: string;
  group: GroupId;
  /** At most 40 characters, English. */
  title: string;
  /** One sentence, at most 110 characters, English. */
  summary: string;
  switch: Switch;
  whenUnset: WhenUnset;
  /** Set when another source also decides the state. */
  reader?: ReaderName;
  /** Always present. An empty list means the effects were checked and there are none. */
  effects: Effect[];
  surface: 'session' | 'cli' | 'both';
  appliesNow?: true;
  /** Hook tokens for OMC_SKIP_HOOKS that turn this feature off. */
  hooks?: string[];
  /** What must be present for the feature to work. */
  needs: Need[];
  /** A docs path, optionally with an anchor, e.g. 'docs/HOOKS.md#...'. */
  docs: string;
  /** Set when `omc whats-new` asks about this switch. Matches scripts/lib/whats-new-manifest.mjs. */
  whatsNew?: { since: string; decision: 'required' | 'optional'; requires?: WhatsNewRequirement };
}

/** A setting that belongs to a feature: a switch of its own (`option`) or a value the user types (`value`). */
export type SettingEntry =
  | {
      kind: 'option';
      /** A variable name, `<file>:<path>`, or `policy:<name>`. */
      name: string;
      feature: string;
      title: string;
      summary: string;
      switch: Switch;
      whenUnset: WhenUnset;
      effects: Effect[];
    }
  | {
      kind: 'value';
      /** A variable name, `<file>:<path>`, or `policy:<name>`. */
      name: string;
      feature: string;
      /**
       * `readByOmc`: the omc commands also read this variable from settings.json, so any text that is not blank there is loaded
       * (see loadableVariables). Not for a secret: entryProblems refuses it.
       */
      readByOmc?: true;
    };

/** What one group file holds. The registry joins the group files into one list. */
export interface GroupFile {
  features: FeatureEntry[];
  settings: SettingEntry[];
  /** Names that are used in the code but are not switches for the user, with the reason. */
  internal: { name: string; reason: string }[];
}

/** The joined result of all group files. */
export interface Registry {
  readonly features: readonly FeatureEntry[];
  readonly settings: readonly SettingEntry[];
  readonly internal: readonly GroupFile['internal'][number][];
}

export type ViewState = 'on' | 'off' | 'depends' | 'custom';

/** Where the value that decides the state came from. */
export type Source = 'default' | 'settings' | 'project' | 'shell' | 'config-file' | 'other-file' | 'registration';

export interface SwitchView {
  state: ViewState;
  source: Source;
  /** For example 'Logs matches, does not block them'. */
  note?: string;
  mode?: string;
  modes?: Mode[];
  whenUnset: WhenUnset;
  effects: Effect[];
  canToggle: boolean;
  /** False when the panel refuses a reset of this switch: a command switch has none. */
  canReset: boolean;
  /** The value a plain `on` writes to the variable of the switch: the on value of an env switch, or of the variable of a command switch. */
  onValue?: string;
  /** The instruction when the panel cannot switch the feature itself. */
  howTo?: string;
  /** True when settings.json holds a value the panel does not know and the state shown comes from another layer, not custom. */
  storedCustom?: boolean;
  /** A fingerprint of the previous value. It is kept in memory only, never in JSON or on the screen. */
  revision: string;
  /** True when the user's settings.json switches this off (`off` or `offAlso`, or the file's off value for a config switch). */
  offByUser: boolean;
  /** A ready sentence: another place decides the state, and the sentence names it. */
  held?: string;
  /** True when OMC_SECURITY=strict forces the switch on, wherever strict is set: `held` names it, and the screen does not change it. */
  forcedByStrict?: true;
  /** True when the shell value of this session was dropped because it differs from settings.json (see loadBundlePanelWith). */
  oldInSession?: true;
  /** Set when another place still turns the feature on once its own variable is gone. */
  secondSource?: SecondSource;
}

/** A place other than the switch's own variable that keeps its feature on. `off` only when the value off turns the feature off too. */
export type SecondSource = { offWorks: true } | { offWorks: false; note: string };

/** The most serious kinds first: the order in which the effects of a switch are listed. */
export const EFFECT_ORDER: readonly EffectKind[] = [
  'costs-money',
  'sends-data',
  'removes-protection',
  'blocks',
  'git-or-github',
  'writes-files',
  'runs-program',
  'less-context',
];

/** The effects of a view that hold in the state `when`, the most serious kinds first. */
export function effectsWhen(view: SwitchView, when: 'on' | 'off'): Effect[] {
  return view.effects
    .filter((effect) => effect.when === when)
    .sort((a, b) => EFFECT_ORDER.indexOf(a.kind) - EFFECT_ORDER.indexOf(b.kind));
}

/** The mode a change leaves on: the mode it names, or for a plain `on` the on value when that value is one of the modes of the switch. */
export function modeOfChange(view: SwitchView, to: ViewState | Change['to'], mode: string | undefined): string | undefined {
  if (mode !== undefined || to !== 'on') return mode;
  const { onValue } = view;
  return onValue !== undefined && view.modes?.some((candidate) => candidate.value === onValue) === true ? onValue : undefined;
}

/**
 * The effects of the state that a change leads to. A reset leads to the default, where the variable is not set. A default that is on has
 * the mode of the on value, as a plain `on` does, so the effects of its other modes are left out. A default that depends on something may
 * be on in any mode, so the effects of every mode are shown. An effect of one mode is left out when the state has another mode; no mode
 * keeps all.
 */
export function effectsOfChange(view: SwitchView, to: Change['to'], mode: string | undefined): Effect[] {
  const states: Array<'on' | 'off'> =
    to === 'reset' ? (view.whenUnset.state === 'depends' ? ['on', 'off'] : [view.whenUnset.state]) : [to];
  const named = to === 'reset' ? undefined : mode;
  // Only a reset to a default that is on names the mode of the on value; `depends` names none.
  const onValueNamed = to !== 'reset' || view.whenUnset.state === 'on';
  return states.flatMap((when) => {
    const shown = named ?? (when === 'on' && onValueNamed ? view.onValue : undefined);
    return effectsWhen(view, when).filter((effect) => effect.mode === undefined || shown === undefined || effect.mode === shown);
  });
}

export interface SettingView {
  name: string;
  kind: 'option' | 'value';
  isSet: boolean;
  title?: string;
  summary?: string;
  /** Always present for an `option`, never for a `value`. */
  control?: SwitchView;
}

/** A missing need. `switch`: another switch can meet it, see `anyOf`; `unchecked`: the panel cannot see it; `missing`: nothing in the panel helps. */
export interface Gap {
  kind: 'missing' | 'unchecked' | 'switch';
  /** The same sentence as in `missing`. */
  text: string;
  /** For `switch`: the switches that can meet the need. */
  anyOf?: SwitchId[];
}

export interface FeatureView extends SwitchView {
  id: string;
  title: string;
  summary: string;
  group: GroupId;
  /** Ready sentences. A non-empty list with state `on` means the feature does not work yet. */
  missing: string[];
  /** The same needs as `missing`, with their kind. `gaps[i].text === missing[i]`. */
  gaps: Gap[];
  /** A manual switch with no variable: the panel cannot see its state. */
  offeredByHand: boolean;
  /** The needs on other features, by name or through a variable, list item or check their switch sets: one feature of each list is enough. */
  requires: string[][];
  appliesAfter: 'restart' | 'next-command' | 'now';
  settings: SettingView[];
  /** Extra words that the search matches. */
  searchNames: string[];
  docs: string;
}

export interface PanelModel {
  groups: { id: GroupId; title: string }[];
  features: FeatureView[];
  /** For example an unreadable file. The panel then only reads. */
  problem?: string;
  /** The project settings files that cannot be read, by their names in the project, for example `.claude/settings.json`, joined with ` and `. Their values are not seen. */
  projectProblemFile?: string;
  /**
   * The gaps a feature has once the given changes are saved, read with the values the changes give (`when` conditions see them). Set by
   * loadPanelWith; a function, so JSON drops it. A model built by hand has none, and its gaps are the ones it holds.
   */
  gapsAfter?: (feature: string, changes: readonly PlannedChange[]) => Gap[];
}

/** A change that is planned or waiting, for `gapsAfter`: a feature id, or `option:<name>` for a setting. */
export interface PlannedChange {
  id: SwitchId;
  to: 'on' | 'off' | 'reset';
  mode?: string;
}

export interface Change {
  target: { feature: string } | { option: string };
  to: 'on' | 'off' | 'reset';
  mode?: string;
  /** The `revision` of the view that the change was made on. */
  expected: string;
  /** Consent to replace a value in state `custom`. */
  force?: boolean;
}

export interface ChangeResult {
  target: Change['target'];
  status: 'changed' | 'unchanged' | 'refused' | 'failed' | 'skipped';
  /** Never contains a value read from a file. */
  message: string;
}

export interface Finding {
  status: 'ok' | 'problem' | 'unknown';
  message: string;
  nextStep?: string;
}

export interface FeatureAdapter {
  /** Reads the state without starting a program. */
  read(item?: string): { state: ViewState; mode?: string; note?: string };
  apply(
    to: 'on' | 'off',
    opts: { mode?: string; item?: string; env: NodeJS.ProcessEnv },
  ): Promise<{ ok: boolean; message: string }>;
}

export interface ScreenDeps {
  model: PanelModel;
  catalog: Catalog;
  reload(): PanelModel;
  /** `shouldStop` is asked before each command; once it says yes, the commands that did not start are skipped. */
  apply(changes: Change[], onResult: (result: ChangeResult) => void, shouldStop?: () => boolean): Promise<ChangeResult[]>;
  diagnose(id: string): Promise<Finding[]>;
}

/** Reads the state of every feature. It does not start programs. */
export type LoadPanel = () => PanelModel;

/** Applies the changes in order and reports each result as it comes. */
export type ApplyChanges = (
  changes: Change[],
  onResult?: (result: ChangeResult) => void,
  shouldStop?: () => boolean,
) => Promise<ChangeResult[]>;

/** Diagnoses one feature. `loadedFromSettings` maps each variable that `omc` loaded from settings.json to its value. */
export type DiagnoseFeature = (
  id: string,
  ctx: { loadedFromSettings: ReadonlyMap<string, string> },
) => Promise<Finding[]>;

/** Runs the screen and resolves to the exit code. */
export type RunFeaturesScreen = (deps: ScreenDeps) => Promise<number>;

/** A feature id, or `option:<setting name>`, e.g. 'telegram' or 'option:OMC_REPLY_ROUTES'. */
export type SwitchId = string;

export interface BundleMember {
  feature: string;
  /** Required when the switch has modes: the mode the bundle turns on. */
  mode?: string;
  /** Options that `needs` requires, or the option that really switches a `manual` feature. */
  options?: { name: string; mode?: string }[];
}

/** The texts of a member that a user may leave out. Each is at most 110 characters. */
export interface OptionalTexts {
  without?: string;       // what is lost when it is off
  startsOff?: string;     // why it does not come on with the bundle
  onBecause?: string;     // why it comes on with the bundle although it has a serious effect
}

export type BundlePick = 'one' | 'any' | 'all';
export interface BundleChoiceItem extends BundleMember, OptionalTexts {}
export interface BundleChoice {
  id: string;
  title: string;          // at most 40 characters
  /** one: exactly one may be on. any: at least one, the panel asks. all: equal parts, the panel marks them. */
  pick: BundlePick;
  of: BundleChoiceItem[];
}

export interface BundleAddon extends BundleMember, OptionalTexts {
  without: string;
}

export interface BundleEntry {
  id: string;
  group: GroupId;         // the area it is listed under
  title: string;          // at most 40
  summary: string;        // at most 110
  /** Position in "Good to start with", from 1. The home of the bundle stays its area. */
  starter?: number;
  /** `onBecause`: why the core sends data, blocks or costs money. The preview shows it. */
  core: (BundleMember & { onBecause?: string })[];
  choices: BundleChoice[];
  addons: BundleAddon[];
  /** Feature ids whose home is elsewhere. One id of each list must be on. */
  uses: { anyOf: string[] }[];
  /** Skill names without the slash, e.g. 'guard'. */
  skills: string[];
}

export const STANDALONE_REASONS = [
  'OWN_SERVICE', 'ONE_COMMAND', 'SINGLE_TOOL', 'GENERAL_RULE', 'OFF_SWITCH',
  'CONFLICT', 'DEV_ONLY', 'DEPRECATED', 'OWN_CONSENT',
] as const;
export interface StandaloneEntry {
  feature: string;
  kind: (typeof STANDALONE_REASONS)[number];
  reason: string;         // 20 to 110 characters
}

/** Two features that get in each other's way when both are on. */
export interface FeatureConflict {
  a: string;
  b: string;
  text: string;           // one sentence, at most 110: what happens
}

export interface FeatureGuide {
  does: string;           // at most 280
  when: string;           // at most 200
  example?: string;       // at most 200
  after: string;          // at most 320: what changes, and its limits
  with: { feature: string; why: string }[]; // at most 3, why at most 90
}

export interface BundleGuide {
  does: string;           // at most 280
  when: string;           // at most 200
  after: string;          // at most 320
  youNeed: string;        // at most 200, or 'Nothing else.'
}

export interface GuideFile {
  bundles: Record<string, BundleGuide>;
  features: Record<string, FeatureGuide>;
  /** Key: the setting name. At most 240 characters. */
  options: Record<string, string>;
}

export interface Catalog {
  bundles: readonly BundleEntry[];
  standalone: readonly StandaloneEntry[];
  conflicts: readonly FeatureConflict[];
  guides: GuideFile;
}

/** A bundle as the list, the screen and the JSON show it. */
export interface BundleView {
  id: string;
  group: GroupId;
  starter?: number;
  title: string;
  summary: string;
  state: 'on' | 'off' | 'partly' | 'setup' | 'hand';
  /** Required places: core, choices and uses. */
  places: { on: number; total: number };
  /** Absent when the bundle has neither parts nor add-ons. */
  counter?: { kind: 'add-ons' | 'parts'; on: number; total: number };
  /** Places that are switched by hand and cannot be checked. */
  byHand: number;
  /** Ready sentences: another mode, two routes at once, an earlier value in the session. */
  notes: string[];
}
