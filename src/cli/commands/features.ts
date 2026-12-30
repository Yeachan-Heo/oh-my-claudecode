/**
 * `omc features`: the OMC features of the registry, their state, effects and needs, and the switches that `omc` writes to
 * settings.json. A change prints its effects and what is missing before it is saved. Output is plain text: control characters
 * are removed, and no value read from a settings file is printed.
 */

import { Command } from 'commander';
import { diagnoseFeature } from '../../features/feature-panel/diagnose.js';
import {
  applyChangesWith,
  defaultDeps,
  defaultStateOf,
  keepersOf,
  loadBundlePanelWith,
  loadPanelWith,
  type Keeper,
  type PanelDeps,
  withoutOldSessionValues,
} from '../../features/feature-panel/panel.js';
import { REGISTRY } from '../../features/feature-panel/registry.js';
import type {
  Catalog,
  Change,
  ChangeResult,
  Effect,
  FeatureGuide,
  FeatureView,
  Finding,
  Mode,
  OnOff,
  PanelModel,
  ScreenDeps,
  SettingView,
  Source,
  Switch,
  SwitchView,
  WhenUnset,
} from '../../features/feature-panel/types.js';
import { readUserSettingsEnv, TOOL_GROUP_VARIABLES } from '../../features/whats-new/index.js';
import { loadedFromSettings } from '../settings-env.js';
import { bundleCommand, conflictsOfFeature, type FeaturePlace, placesOfFeature } from './features-bundle.js';

/** `on` and `off` are the state; `not set` leaves the code default; `other` is a value the registry does not know. */
type StateWord = 'on' | 'off' | 'not set' | 'other';

const APPLY_NOTE: Record<FeatureView['appliesAfter'], string> = {
  restart: 'A change applies to the next Claude Code session.',
  'next-command': 'A change applies to the next omc command.',
  now: 'A change applies now.',
};

const SOURCE_TEXT: Record<Source, string> = {
  default: 'the code default',
  settings: 'settings.json',
  project: 'a project settings file',
  shell: 'the shell',
  'config-file': 'the OMC config file',
  'other-file': 'another file',
  registration: 'the registration of the tool',
};

/** Removes control characters, so that no escape sequence reaches the terminal. Line breaks stay. */
function plain(text: string): string {
  return text.replace(/\p{Cc}/gu, (char) => (char === '\n' ? char : ''));
}

/**
 * The deps of a command. The shell values are the process values, but the switches that `omc` loaded from settings.json are
 * removed: they are not shell values, and a change of the file must not be reported as a shell value that wins.
 */
function commandDeps(): PanelDeps {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [name, value] of loadedFromSettings) {
    if (env[name] === value) delete env[name];
  }
  return { ...defaultDeps(), env };
}

function say(text = ''): void {
  console.log(plain(text));
}

/** Prints an error and sets the exit code of the command. */
function fail(text: string, exitCode: number): void {
  console.error(plain(text));
  process.exitCode = exitCode;
}

/** Prints a warning on stderr; the exit code does not change. */
function warn(text: string): void {
  console.error(plain(text));
}

/** Runs a command; an error that escapes it is printed and gives exit code 1. */
async function run(action: () => Promise<void> | void): Promise<void> {
  try {
    await action();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), 1);
  }
}

/** `not set` means the code default decides, whatever the default is. */
function stateWord(view: SwitchView): StateWord {
  if (view.state === 'custom') return 'other';
  if (view.state === 'depends' || view.source === 'default') return 'not set';
  return view.state;
}

/** The state word, for `not set` with what the default gives, and with a star when the feature is on but something it needs is missing. */
function listedState(view: FeatureView): string {
  const word = stateWord(view);
  const state = word === 'not set' ? `${word} (${view.state})` : word;
  return view.state === 'on' && view.missing.length > 0 ? `${state}*` : state;
}

function switchLabel(sw: Switch): string {
  switch (sw.kind) {
    case 'env':
      return sw.env;
    case 'list':
      return `${sw.env}:${sw.item}`;
    case 'config':
      return `${sw.file}:${sw.path}`;
    case 'command':
      return sw.env?.env ?? `adapter:${sw.adapter}`;
    case 'manual':
      return sw.env ?? 'by hand';
  }
}

function switchLabelOf(id: string): string {
  const entry = REGISTRY.features.find((candidate) => candidate.id === id);
  if (entry === undefined) throw new Error(`internal: no registry entry for ${id}`);
  return switchLabel(entry.switch);
}

/**
 * The model of the panel; prints the problem and returns undefined when a settings file cannot be read. A project settings file that
 * cannot be read gives one warning line that names the file; the states shown may then be wrong.
 */
function loadModel(): PanelModel | undefined {
  const model = loadPanelWith(commandDeps());
  if (model.problem !== undefined) {
    fail(model.problem, 1);
    return undefined;
  }
  if (model.projectProblemFile !== undefined) {
    warn(`Warning: ${model.projectProblemFile} cannot be read, so the values there are not seen and the states shown may be wrong.`);
  }
  return model;
}

/** The view of one feature; prints an error and returns undefined when the id is not a feature. */
function featureOf(model: PanelModel, id: string): FeatureView | undefined {
  const view = model.features.find((candidate) => candidate.id === id);
  if (view === undefined) fail(`unknown feature: ${id}; list them with: omc features list`, 2);
  return view;
}

function modeNames(view: SwitchView): string {
  const names = (view.modes ?? []).map((mode) => mode.value);
  return names.length === 0 ? 'none' : names.join(', ');
}

/** Prints an error and returns false when a mode is not one of the modes of the switch. */
function modeKnown(view: SwitchView, label: string, mode: string | undefined): boolean {
  if (mode === undefined || (view.modes ?? []).some((candidate) => candidate.value === mode)) return true;
  fail(`${label} has no such mode; its modes are: ${modeNames(view)}`, 2);
  return false;
}

function defaultText(whenUnset: WhenUnset): string {
  return whenUnset.state === 'depends' ? `depends. ${whenUnset.note}` : whenUnset.state;
}

function effectLines(effects: readonly Effect[]): string[] {
  if (effects.length === 0) return ['Effects: none.'];
  return [
    'Effects:',
    ...effects.map((effect) => `  - ${effect.text} (when ${effect.when}${effect.mode === undefined ? '' : `, mode ${effect.mode}`})`),
  ];
}

function missingLines(missing: readonly string[]): string[] {
  return missing.length === 0 ? ['Missing: nothing.'] : ['Missing:', ...missing.map((line) => `  - ${line}`)];
}

// ---- list

interface ListOptions {
  json?: boolean;
  group?: string;
  on?: boolean;
}

function list(options: ListOptions): void {
  const model = loadModel();
  if (model === undefined) return;
  if (options.group !== undefined && !model.groups.some((group) => group.id === options.group)) {
    fail(`unknown group; the groups are: ${model.groups.map((group) => group.id).join(', ')}`, 2);
    return;
  }
  const views = model.features
    .filter((view) => options.group === undefined || view.group === options.group)
    .filter((view) => options.on !== true || view.state === 'on');

  if (options.json === true) {
    const features = views.map((view) => ({ id: view.id, title: view.title, state: stateWord(view), effective: view.state, missing: view.missing }));
    say(JSON.stringify({ features }, null, 2));
    return;
  }
  if (views.length === 0) {
    say('No feature matches.');
    return;
  }
  const rows = views.map((view) => ({ id: view.id, state: listedState(view), env: switchLabelOf(view.id), summary: view.summary }));
  const idWidth = Math.max(...rows.map((row) => row.id.length));
  const stateWidth = Math.max(...rows.map((row) => row.state.length));
  const envWidth = Math.max(...rows.map((row) => row.env.length));
  const lines = rows.map((row) => `${row.id.padEnd(idWidth)}  ${row.state.padEnd(stateWidth)}  ${row.env.padEnd(envWidth)}  ${row.summary}`);
  lines.push(
    '',
    'Details, effects and needs: omc features show <id>. Turn on or off: omc features enable|disable <id>.',
    '"not set" leaves the default of the code, given in brackets. * means on, but something it needs is missing.',
  );
  say(lines.join('\n'));
}

// ---- show

/** One switch as the command shows it. The revision is left out: it only guards a change. */
interface Control {
  state: StateWord;
  source: Source;
  note?: string;
  mode?: string;
  modes?: Mode[];
  whenUnset: WhenUnset;
  canToggle: boolean;
  howTo?: string;
  effects: Effect[];
}

interface SettingDetails {
  name: string;
  kind: 'option' | 'value';
  /** For a value: whether the user has set it. The value itself is never shown. */
  isSet: boolean;
  title?: string;
  summary?: string;
  /** The description of the setting in the guides. */
  description?: string;
  control?: Control;
}

interface FeatureDetails extends Control {
  id: string;
  title: string;
  summary: string;
  group: string;
  docs: string;
  appliesAfter: FeatureView['appliesAfter'];
  missing: string[];
  searchNames: string[];
  settings: SettingDetails[];
  /** The guide of the feature; null when it has none. */
  guide: FeatureGuide | null;
  /** The places of the feature in the bundles; empty when it is in no bundle. */
  bundle: FeaturePlace[];
  conflicts: Array<{ feature: string; other: string; text: string }>;
}

/**
 * A stored list that is not text is changed by hand only: the panel refuses every change of it, and its howTo says how. The panel
 * marks it with storedCustom and a howTo; a shell value may still show a known state for it.
 */
function heldByHand(view: SwitchView): boolean {
  return view.storedCustom === true && view.howTo !== undefined;
}

function controlOf(view: SwitchView): Control {
  return {
    state: stateWord(view),
    source: view.source,
    ...(view.note === undefined ? {} : { note: view.note }),
    ...(view.mode === undefined ? {} : { mode: view.mode }),
    ...(view.modes === undefined ? {} : { modes: view.modes }),
    whenUnset: view.whenUnset,
    canToggle: view.canToggle && !heldByHand(view),
    ...(view.howTo === undefined ? {} : { howTo: view.howTo }),
    effects: view.effects,
  };
}

function settingDetails(setting: SettingView, description: string | undefined): SettingDetails {
  const described = description === undefined ? {} : { description };
  if (setting.kind === 'value') return { name: setting.name, kind: 'value', isSet: setting.isSet, ...described };
  return {
    name: setting.name,
    kind: 'option',
    isSet: setting.isSet,
    ...(setting.title === undefined ? {} : { title: setting.title }),
    ...(setting.summary === undefined ? {} : { summary: setting.summary }),
    ...described,
    ...(setting.control === undefined ? {} : { control: controlOf(setting.control) }),
  };
}

/** The details of one feature, with its guide, its places in the bundles and the pairs that get in its way from the catalog. */
function detailsOf(view: FeatureView, catalog: Catalog): FeatureDetails {
  const guide: FeatureGuide | undefined = catalog.guides.features[view.id];
  return {
    ...controlOf(view),
    id: view.id,
    title: view.title,
    summary: view.summary,
    group: view.group,
    docs: view.docs,
    appliesAfter: view.appliesAfter,
    missing: view.missing,
    searchNames: view.searchNames,
    settings: view.settings.map((setting) => settingDetails(setting, catalog.guides.options[setting.name])),
    guide: guide ?? null,
    bundle: placesOfFeature(catalog, view.id),
    conflicts: conflictsOfFeature(catalog, view.id).map((row) => ({ feature: view.id, ...row })),
  };
}

/** The mode, the modes and the note of a switch, one line each. */
function modeNoteLines(control: Control): string[] {
  const lines: string[] = [];
  if (control.mode !== undefined) lines.push(`Mode: ${control.mode}`);
  if (control.modes !== undefined && control.modes.length > 0) {
    lines.push(`Modes: ${control.modes.map((mode) => `${mode.value} (${mode.label})`).join(', ')}`);
  }
  if (control.note !== undefined) lines.push(`Note: ${control.note}`);
  return lines;
}

function controlLines(control: Control): string[] {
  const lines = [`State: ${control.state}, from ${SOURCE_TEXT[control.source]}`, ...modeNoteLines(control)];
  lines.push(`Default: ${defaultText(control.whenUnset)}`);
  if (!control.canToggle && control.howTo !== undefined) lines.push(`How to set it: ${control.howTo}`);
  lines.push(...effectLines(control.effects));
  return lines;
}

function settingLines(featureId: string, setting: SettingDetails): string[] {
  if (setting.kind === 'value') {
    return [`  ${setting.name}: ${setting.isSet ? 'set' : 'not set'} (a value you type; omc does not write it)`];
  }
  const control = setting.control;
  if (control === undefined) throw new Error(`internal: setting ${setting.name} has no switch`);
  const lines = [`  ${setting.name}: ${control.state}, from ${SOURCE_TEXT[control.source]}`];
  if (setting.title !== undefined) lines.push(`    ${setting.title}: ${setting.summary ?? ''}`.trimEnd());
  lines.push(...modeNoteLines(control).map((line) => `    ${line}`));
  lines.push(...effectLines(control.effects).map((line) => `    ${line}`));
  if (control.canToggle) {
    const values = ['on', 'off', ...(control.modes ?? []).map((mode) => mode.value)];
    lines.push(`    Change: omc features set ${featureId} ${setting.name} ${values.join('|')}`);
    lines.push(`    Reset: omc features unset ${featureId} ${setting.name}`);
  }
  return lines;
}

/** The title of a feature, or its id when the model has no such feature. */
function titleOf(model: PanelModel, id: string): string {
  return model.features.find((view) => view.id === id)?.title ?? id;
}

function placeText(place: FeaturePlace): string {
  if (place.role === 'core') return 'core';
  if (place.role === 'route') return `a route of ${place.choice ?? ''}`.trimEnd();
  if (place.role === 'part') return `a part of ${place.choice ?? ''}`.trimEnd();
  if (place.role === 'addon') return 'an add-on';
  return 'listed under Also needs';
}

function showLines(details: FeatureDetails, model: PanelModel): string[] {
  const lines = [details.title, `${details.id} (group ${details.group})`, details.summary, '', ...controlLines(details)];
  const guide = details.guide;
  if (guide !== null) {
    lines.push('', `Does: ${guide.does}`, `When: ${guide.when}`);
    if (guide.example !== undefined) lines.push(`Example: ${guide.example}`);
    lines.push(`After: ${guide.after}`);
    if (guide.with.length > 0) {
      lines.push('Works with:', ...guide.with.map((item) => `  ${titleOf(model, item.feature)}: ${item.why}`));
    }
  }
  if (details.bundle.length > 0) {
    lines.push('', 'Bundles:', ...details.bundle.map((place) => `  ${place.title} (${place.id}): ${placeText(place)}`));
  }
  if (details.conflicts.length > 0) {
    lines.push('', 'Conflicts:', ...details.conflicts.map((row) => `  Gets in the way of ${titleOf(model, row.other)}: ${row.text}`));
  }
  if (details.canToggle) lines.push(`Turn on or off: omc features enable|disable ${details.id}`);
  lines.push(`Applies: ${APPLY_NOTE[details.appliesAfter]}`, ...missingLines(details.missing));
  if (details.settings.length > 0) {
    lines.push('', 'Settings:');
    for (const setting of details.settings) lines.push(...settingLines(details.id, setting));
  }
  lines.push('', `Docs: ${details.docs}`);
  return lines;
}

async function show(id: string, options: { json?: boolean }): Promise<void> {
  const model = loadModel();
  if (model === undefined) return;
  const view = featureOf(model, id);
  if (view === undefined) return;
  // The catalog and the guides are read only here: the other commands never load them.
  const { catalog } = await import('../../features/feature-panel/catalog.js');
  const details = detailsOf(view, catalog);
  say(options.json === true ? JSON.stringify(details, null, 2) : showLines(details, model).join('\n'));
}

// ---- changes

/** One change of a feature or of a setting, with the view it is made on. */
interface Intent {
  /** Printed in the messages: a feature id, or the name of a setting. */
  label: string;
  /** The switch the change writes. Its variable is compared in settings.json before and after the save. */
  sw: Switch | undefined;
  target: Change['target'];
  /** The view the change is made on: the feature, or the switch of a setting. */
  view: SwitchView;
  appliesAfter: FeatureView['appliesAfter'];
  missing: readonly string[];
  to: Change['to'];
  mode?: string;
  force: boolean;
}

/** The effects of the change: those of the state it leads to. A reset leads to the default. */
function effectsOf(intent: Intent): Effect[] {
  const { whenUnset } = intent.view;
  const states: Array<'on' | 'off'> =
    intent.to === 'reset' ? (whenUnset.state === 'depends' ? ['on', 'off'] : [whenUnset.state]) : [intent.to];
  return intent.view.effects.filter(
    // Without --mode every mode's effects are shown; effectLines says which mode each one belongs to.
    (effect) =>
      states.includes(effect.when) && (effect.mode === undefined || intent.mode === undefined || effect.mode === intent.mode),
  );
}

/** The default after a reset: the code default that the report also uses, with the note of a switch that depends on something else. */
function defaultAfterResetText(whenUnset: WhenUnset, codeDefault: 'on' | 'off' | undefined): string {
  if (codeDefault === undefined) return defaultText(whenUnset);
  return whenUnset.state === 'depends' ? `${codeDefault}. ${whenUnset.note}` : codeDefault;
}

function previewLines(intent: Intent, codeDefault: 'on' | 'off' | undefined): string[] {
  const target = intent.to === 'reset' ? 'its default' : intent.to;
  const mode = intent.mode === undefined ? '' : ` (mode ${intent.mode})`;
  const lines = [`Before it is saved: ${intent.label} to ${target}${mode}.`, ...effectLines(effectsOf(intent))];
  if (intent.to === 'reset') lines.push(`Default after reset: ${defaultAfterResetText(intent.view.whenUnset, codeDefault)}`);
  lines.push(...missingLines(intent.missing));
  return lines;
}

/** A change that was refused, failed or skipped: exit code 2 for a refusal, 1 otherwise. */
function reportFailure(result: ChangeResult, intent: Intent): void {
  if (result.status === 'refused') {
    fail(result.message, 2);
    return;
  }
  fail(result.message === '' ? `${intent.label}: the change did not finish.` : result.message, 1);
}

/** What a change did to the variable of its switch in settings.json: a write with its text, nothing, or no write (adapters, config keys). */
type FileChange = { kind: 'elsewhere' } | { kind: 'none' } | { kind: 'wrote'; text: string };

/** The variable that a switch writes to settings.json; undefined for a switch that writes elsewhere. */
function variableOfSwitch(sw: Switch | undefined): string | undefined {
  if (sw?.kind === 'env' || sw?.kind === 'list') return sw.env;
  if (sw?.kind === 'command') return sw.env?.env;
  return undefined;
}

/** The value of a variable in the user's settings.json. Undefined when it is not set, or when the file cannot be read. */
function savedValueOf(name: string | undefined): unknown {
  if (name === undefined) return undefined;
  try {
    return readUserSettingsEnv(name);
  } catch {
    return undefined;
  }
}

/** Whether an item is listed in a list variable value; an unset variable lists the items of unsetItems. A tool group is matched without case. */
function listedIn(variable: string, item: string, value: unknown, unsetItems: readonly string[]): boolean {
  if (value === undefined) return unsetItems.includes(item);
  if (typeof value !== 'string') return false;
  const fold = TOOL_GROUP_VARIABLES.includes(variable);
  const wanted = fold ? item.toLowerCase() : item;
  return value.split(',').some((token) => (fold ? token.trim().toLowerCase() : token.trim()) === wanted);
}

/** The value of an on/off switch that the registry names, or undefined: a value the user typed is never printed. */
function knownValueOf(onOff: OnOff, value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const known = [onOff.on, onOff.off, ...(onOff.onAlso ?? []), ...(onOff.offAlso ?? []), ...(onOff.modes ?? []).map((mode) => mode.value)];
  return known.includes(value) ? value : undefined;
}

/** Compares the variable of a switch in settings.json before and after the save: what the file holds now, not what was asked. */
function fileChangeOf(sw: Switch | undefined, before: unknown, after: unknown): FileChange {
  const name = variableOfSwitch(sw);
  if (sw === undefined || name === undefined) return { kind: 'elsewhere' };
  if (before === after) return { kind: 'none' };
  if (after === undefined) return { kind: 'wrote', text: `${name} removed` };
  if (sw.kind === 'list') {
    const unsetItems = sw.unsetItems ?? [];
    const was = listedIn(name, sw.item, before, unsetItems);
    const now = listedIn(name, sw.item, after, unsetItems);
    return { kind: 'wrote', text: was === now ? `${name} set` : `${sw.item} ${now ? 'added to' : 'removed from'} ${name}` };
  }
  let onOff: OnOff | undefined;
  if (sw.kind === 'env') onOff = sw;
  else if (sw.kind === 'command') onOff = sw.env;
  const shown = onOff === undefined ? undefined : knownValueOf(onOff, after);
  return { kind: 'wrote', text: shown === undefined ? `${name} set` : `${name}=${shown}` };
}

/** The first part of a report: what settings.json now holds for the switch, or that nothing had to change. It never says the state. */
function reportWritten(result: ChangeResult, intent: Intent, file: FileChange): void {
  if (file.kind === 'wrote') {
    say(`${intent.label}: saved to settings.json: ${file.text}. ${APPLY_NOTE[intent.appliesAfter]}`);
    if (result.message !== '') say(result.message);
    return;
  }
  if (file.kind === 'none') {
    say(`${intent.label}: nothing to change in settings.json.`);
    if (result.status === 'changed' && result.message !== '') say(result.message);
    return;
  }
  if (result.status === 'changed') {
    say(`${intent.label}: ${intent.to === 'reset' ? 'reset to its default' : intent.to}. ${APPLY_NOTE[intent.appliesAfter]}`);
    if (result.message !== '') say(result.message);
    return;
  }
  say(`${intent.label}: already ${intent.to === 'reset' ? 'at its default' : intent.to}`);
}

/** The switch of a change as it is now, read again after the save. */
function switchAfter(deps: PanelDeps, target: Change['target']): SwitchView | undefined {
  const model = loadPanelWith(deps);
  if ('feature' in target) return model.features.find((view) => view.id === target.feature);
  return model.features.flatMap((view) => view.settings).find((setting) => setting.name === target.option)?.control;
}

/** One keeper as a line: its name, the place it sits in, and what removes it. */
function keeperLine(keeper: Keeper): string {
  const place = SOURCE_TEXT[keeper.source];
  if (keeper.command !== undefined) return `${keeper.name} (${place}): run ${keeper.command}.`;
  if (keeper.source === 'shell' || keeper.source === 'project') return `${keeper.name} (${place}): change it there.`;
  return `${keeper.name} (${place}): change it by hand.`;
}

/** The second part of a report: the state is not the one the change leads to, and these places hold it. */
function reportKeptBy(deps: PanelDeps, intent: Intent, after: SwitchView, wanted: 'on' | 'off'): void {
  const keepers = keepersOf(deps, intent.target, wanted);
  if (keepers.length === 0) {
    const note = after.note === undefined ? '' : ` ${after.note}`;
    say(`${intent.label}: the state is ${stateWord(after)}, from ${SOURCE_TEXT[after.source]}.${note}`);
    return;
  }
  say(`${intent.label} is still ${stateWord(after)} because of:`);
  for (const keeper of keepers) say(`  - ${keeperLine(keeper)}`);
}

/** Prints the effects and what is missing, saves the change, then reports what was written and what still holds the state. */
async function change(intent: Intent): Promise<void> {
  const deps = commandDeps();
  // The code default reads no layer, so it is the same before the save and after it.
  const codeDefault = intent.to === 'reset' ? defaultStateOf(deps, intent.target) : undefined;
  say(previewLines(intent, codeDefault).join('\n'));
  const name = variableOfSwitch(intent.sw);
  const before = savedValueOf(name);
  const [result] = await applyChangesWith(deps, [
    {
      target: intent.target,
      to: intent.to,
      ...(intent.mode === undefined ? {} : { mode: intent.mode }),
      expected: intent.view.revision,
      force: intent.force,
    },
  ]);
  if (result.status === 'refused' || result.status === 'failed' || result.status === 'skipped') {
    reportFailure(result, intent);
    return;
  }
  reportWritten(result, intent, fileChangeOf(intent.sw, before, savedValueOf(name)));
  const after = switchAfter(deps, intent.target);
  // The state the change leads to: its own state, or for a reset the code default (unknown when it depends on something else).
  const wanted = intent.to === 'reset' ? codeDefault : intent.to;
  if (after === undefined || wanted === undefined) return;
  if (after.state !== wanted) {
    reportKeptBy(deps, intent, after, wanted);
    return;
  }
  // A mode that was asked for is compared too: a shell or file value can keep another mode on.
  if (intent.mode !== undefined && after.mode !== intent.mode) {
    say(`${intent.label}: the mode is ${after.mode ?? 'not set'}, not ${intent.mode}, from ${SOURCE_TEXT[after.source]}.`);
  }
}

interface FeatureChangeOptions {
  mode?: string;
  force?: boolean;
}

/**
 * The mode that the user's settings.json already holds for a switch, so that a repeated enable (or `set … on`) does not turn a stricter
 * mode into the first one. A mode from the shell or a project file is not taken: it can be older than the file, and the write is for every project.
 */
function savedModeOf(view: SwitchView, sw: Switch | undefined): string | undefined {
  const saved = savedValueOf(variableOfSwitch(sw));
  // A switch can list its off value as a mode; that is not a mode to keep.
  const off = sw?.kind === 'env' ? sw.off : undefined;
  return view.modes?.find((mode) => mode.value === saved && mode.value !== off)?.value;
}

async function switchFeature(id: string, to: Change['to'], options: FeatureChangeOptions): Promise<void> {
  const model = loadModel();
  if (model === undefined) return;
  const view = featureOf(model, id);
  if (view === undefined || !modeKnown(view, id, options.mode)) return;
  const sw = REGISTRY.features.find((candidate) => candidate.id === id)?.switch;
  const mode = options.mode ?? (to === 'on' ? savedModeOf(view, sw) : undefined);
  await change({
    label: id,
    sw,
    target: { feature: id },
    view,
    appliesAfter: view.appliesAfter,
    missing: view.missing,
    to,
    ...(mode === undefined ? {} : { mode }),
    force: options.force === true,
  });
}

/** The switch of a setting of the registry. Its name is checked before the caller uses it. */
function optionSwitchOf(name: string): Switch {
  const setting = REGISTRY.settings.find((candidate) => candidate.kind === 'option' && candidate.name === name);
  if (setting === undefined || setting.kind !== 'option') throw new Error(`internal: no registry option for ${name}`);
  return setting.switch;
}

/** The switch of a setting of the feature. Prints an error and returns undefined for a value or an unknown name. */
function switchOfSetting(view: FeatureView, name: string): SwitchView | undefined {
  const setting = view.settings.find((candidate) => candidate.name === name);
  if (setting === undefined) {
    fail(`${view.id} has no setting with that name; list them with: omc features show ${view.id}`, 2);
    return undefined;
  }
  if (setting.kind === 'value') {
    fail(`${name} is a value you type: omc features does not write it. Set it in settings.json or in the shell.`, 2);
    return undefined;
  }
  if (setting.control === undefined) throw new Error(`internal: setting ${name} has no switch`);
  return setting.control;
}

async function setSetting(id: string, name: string, value: string, options: { force?: boolean }): Promise<void> {
  const model = loadModel();
  if (model === undefined) return;
  const view = featureOf(model, id);
  if (view === undefined) return;
  const control = switchOfSetting(view, name);
  if (control === undefined) return;

  // The value is never shown: a value pasted in by mistake may be a secret.
  const choices = ['on', 'off', ...(control.modes ?? []).map((mode) => mode.value)];
  if (!choices.includes(value)) {
    fail(`${name} takes one of: ${choices.join(', ')}`, 2);
    return;
  }
  const sw = optionSwitchOf(name);
  let mode: string | undefined;
  if (value === 'on') mode = savedModeOf(control, sw);
  else if (value !== 'off') mode = value;
  await change({
    label: name,
    target: { option: name },
    view: control,
    appliesAfter: view.appliesAfter,
    missing: view.missing,
    sw,
    to: value === 'off' ? 'off' : 'on',
    ...(mode === undefined ? {} : { mode }),
    force: options.force === true,
  });
}

async function unsetSetting(id: string, name: string, options: { force?: boolean }): Promise<void> {
  const model = loadModel();
  if (model === undefined) return;
  const view = featureOf(model, id);
  if (view === undefined) return;
  const control = switchOfSetting(view, name);
  if (control === undefined) return;
  await change({
    label: name,
    target: { option: name },
    view: control,
    appliesAfter: view.appliesAfter,
    missing: view.missing,
    sw: optionSwitchOf(name),
    to: 'reset',
    force: options.force === true,
  });
}

// ---- doctor

/** An unmet need of a feature that only the code default turns on is no problem: nobody asked for it, and it waits until the need is met. */
function waitingByDefault(finding: Finding, view: FeatureView): Finding {
  if (finding.status !== 'problem' || !view.missing.includes(finding.message)) return finding;
  return { ...finding, status: 'unknown', message: `On by default, but it does nothing yet. ${finding.message}` };
}

async function doctor(id: string | undefined, options: { json?: boolean }): Promise<void> {
  const model = loadModel();
  if (model === undefined) return;
  let ids: string[];
  if (id !== undefined) {
    if (featureOf(model, id) === undefined) return;
    ids = [id];
  } else {
    ids = model.features.filter((view) => view.state === 'on').map((view) => view.id);
  }

  const reports: Array<{ id: string; findings: Finding[] }> = [];
  for (const featureId of ids) {
    const findings = await diagnoseFeature(featureId, { loadedFromSettings });
    const view = model.features.find((feature) => feature.id === featureId);
    reports.push({ id: featureId, findings: id === undefined && view?.source === 'default' ? findings.map((finding) => waitingByDefault(finding, view)) : findings });
  }
  if (reports.some((report) => report.findings.some((finding) => finding.status === 'problem'))) {
    process.exitCode = 1;
  }

  if (options.json === true) {
    say(JSON.stringify({ features: reports }, null, 2));
    return;
  }
  if (reports.length === 0) {
    say('No feature is on; nothing to check.');
    return;
  }
  const lines: string[] = [];
  for (const report of reports) {
    lines.push(report.id);
    if (report.findings.length === 0) lines.push('  nothing to check');
    for (const finding of report.findings) {
      lines.push(`  [${finding.status}] ${finding.message}`);
      if (finding.nextStep !== undefined) lines.push(`      next: ${finding.nextStep}`);
    }
  }
  say(lines.join('\n'));
}

// ---- screen

/** The deps of the screen. Each save and each diagnosis goes through the functions that the commands above use. */
function screenDeps(catalog: Catalog): ScreenDeps {
  return {
    model: loadBundlePanelWith(commandDeps()),
    catalog,
    reload: () => loadBundlePanelWith(commandDeps()),
    // `shouldStop` is asked by the panel before each command, so a stop of the screen keeps the commands that did not start.
    apply: (changes, onResult, shouldStop) =>
      applyChangesWith(withoutOldSessionValues(commandDeps()).deps, changes, onResult, shouldStop),
    diagnose: (id) => diagnoseFeature(id, { loadedFromSettings }),
  };
}

/**
 * `omc features` with no option: the screen on a terminal that can show it, otherwise the list. --json, --group and --on always
 * give the list. The screen module is loaded only here, so the other commands do not load it.
 */
async function features(options: ListOptions): Promise<void> {
  if (options.json === true || options.group !== undefined || options.on === true) {
    list(options);
    return;
  }
  const { canShowScreen, runFeaturesScreen } = await import('../features-screen/terminal.js');
  if (!canShowScreen()) {
    list(options);
    return;
  }
  // The catalog is loaded here, not at import: the bundle data is read only when the screen opens.
  const { catalog } = await import('../../features/feature-panel/catalog.js');
  process.exitCode = await runFeaturesScreen(screenDeps(catalog));
}

// ---- commands

export function featuresCommand(): Command {
  const cmd = new Command('features').description('Show the OMC features and their state, and switch them in settings.json');

  cmd
    .command('list')
    .description('List the features with their state')
    .option('--json', 'Output as JSON')
    .option('--group <id>', 'Only the features of one group')
    .option('--on', 'Only the features that are on')
    // The options of `omc features` stop at the subcommand name, so `omc features --json list` gives them to list here.
    .action((options: ListOptions, command: Command) => run(() => list({ ...command.parent?.opts(), ...options })));

  cmd
    .command('show <id>')
    .description('Show one feature: its state, effects, needs and settings')
    .option('--json', 'Output as JSON')
    .action((id: string, options: { json?: boolean }) => run(() => show(id, options)));

  cmd
    .command('enable <id>')
    .description('Turn a feature on and write its switch to settings.json')
    .option('--mode <value>', 'Turn it on in one of its modes')
    .option('--force', 'Replace a value that the registry does not know')
    .action((id: string, options: FeatureChangeOptions) => run(() => switchFeature(id, 'on', options)));

  cmd
    .command('disable <id>')
    .description('Turn a feature off and write its switch to settings.json')
    .option('--force', 'Replace a value that the registry does not know')
    .action((id: string, options: FeatureChangeOptions) => run(() => switchFeature(id, 'off', options)));

  cmd
    .command('reset <id>')
    .description('Remove the switch of a feature from settings.json, so its default applies')
    .option('--force', 'Replace a value that the registry does not know')
    .action((id: string, options: FeatureChangeOptions) => run(() => switchFeature(id, 'reset', options)));

  cmd
    .command('set <id> <name> <value>')
    .description('Set one setting of a feature to on, off or one of its modes')
    .option('--force', 'Replace a value that the registry does not know')
    .action((id: string, name: string, value: string, options: { force?: boolean }) =>
      run(() => setSetting(id, name, value, options)),
    );

  cmd
    .command('unset <id> <name>')
    .description('Remove one setting of a feature from settings.json')
    .option('--force', 'Replace a value that the registry does not know')
    .action((id: string, name: string, options: { force?: boolean }) => run(() => unsetSetting(id, name, options)));

  cmd
    .command('doctor [id]')
    .description('Check a feature, or every feature that is on, and say what to do about a problem')
    .option('--json', 'Output as JSON')
    .action((id: string | undefined, options: { json?: boolean }) => run(() => doctor(id, options)));

  cmd.addCommand(
    bundleCommand({
      commandDeps,
      say,
      warn,
      fail,
      exit: (code) => {
        process.exitCode = code;
      },
      run,
    }),
  );

  // Set after the subcommands, which keep the defaults. The options of `omc features` stop at a subcommand name, so
  // `omc features list --json` reaches list. An operand that is no subcommand is refused, and does not open the screen.
  cmd
    .enablePositionalOptions()
    .allowExcessArguments(false)
    .option('--json', 'Output as JSON')
    .option('--group <id>', 'Only the features of one group')
    .option('--on', 'Only the features that are on')
    .action((options: ListOptions) => run(() => features(options)));
  // commander adds no `help` subcommand to a command with an action, so it is enabled here.
  cmd.helpCommand(true);

  // The subcommands keep commander's default, which ignores an extra operand; each one refuses it as the parent does.
  for (const sub of cmd.commands) sub.allowExcessArguments(false);

  return cmd;
}
