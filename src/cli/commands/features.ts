/**
 * `omc features`: the OMC features of the registry, their state, effects and needs, and the switches that `omc` writes to
 * settings.json. A change prints its effects and what is missing before it is saved. Output is plain text: control characters
 * are removed, and no value read from a settings file is printed.
 */

import { Command } from 'commander';
import { diagnoseFeature } from '../../features/feature-panel/diagnose.js';
import { applyChangesWith, defaultDeps, isAlsoOn, loadPanelWith, type PanelDeps } from '../../features/feature-panel/panel.js';
import { REGISTRY } from '../../features/feature-panel/registry.js';
import type {
  Change,
  ChangeResult,
  Effect,
  FeatureView,
  Finding,
  Mode,
  PanelModel,
  SettingView,
  Source,
  Switch,
  SwitchView,
  WhenUnset,
} from '../../features/feature-panel/types.js';
import { loadedFromSettings } from '../settings-env.js';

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

/** The state word, with a star when the feature is on but something it needs is missing. */
function listedState(view: FeatureView): string {
  return view.state === 'on' && view.missing.length > 0 ? `${stateWord(view)}*` : stateWord(view);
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

/** The model of the panel; prints the problem and returns undefined when a settings file cannot be read. */
function loadModel(): PanelModel | undefined {
  const model = loadPanelWith(commandDeps());
  if (model.problem !== undefined) {
    fail(model.problem, 1);
    return undefined;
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
    const features = views.map((view) => ({ id: view.id, title: view.title, state: stateWord(view), missing: view.missing }));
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
    '"not set" leaves the default of the code. * means on, but something it needs is missing.',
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
}

function controlOf(view: SwitchView): Control {
  return {
    state: stateWord(view),
    source: view.source,
    ...(view.note === undefined ? {} : { note: view.note }),
    ...(view.mode === undefined ? {} : { mode: view.mode }),
    ...(view.modes === undefined ? {} : { modes: view.modes }),
    whenUnset: view.whenUnset,
    canToggle: view.canToggle,
    ...(view.howTo === undefined ? {} : { howTo: view.howTo }),
    effects: view.effects,
  };
}

function settingDetails(setting: SettingView): SettingDetails {
  if (setting.kind === 'value') return { name: setting.name, kind: 'value', isSet: setting.isSet };
  return {
    name: setting.name,
    kind: 'option',
    isSet: setting.isSet,
    ...(setting.title === undefined ? {} : { title: setting.title }),
    ...(setting.summary === undefined ? {} : { summary: setting.summary }),
    ...(setting.control === undefined ? {} : { control: controlOf(setting.control) }),
  };
}

function detailsOf(view: FeatureView): FeatureDetails {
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
    settings: view.settings.map(settingDetails),
  };
}

function controlLines(control: Control): string[] {
  const lines = [`State: ${control.state}, from ${SOURCE_TEXT[control.source]}`];
  if (control.mode !== undefined) lines.push(`Mode: ${control.mode}`);
  if (control.modes !== undefined && control.modes.length > 0) {
    lines.push(`Modes: ${control.modes.map((mode) => `${mode.value} (${mode.label})`).join(', ')}`);
  }
  if (control.note !== undefined) lines.push(`Note: ${control.note}`);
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
  const lines = [`  ${setting.name}: ${control.state}`];
  if (setting.title !== undefined) lines.push(`    ${setting.title}: ${setting.summary ?? ''}`.trimEnd());
  lines.push(...effectLines(control.effects).map((line) => `    ${line}`));
  if (control.canToggle) {
    lines.push(`    Change: omc features set ${featureId} ${setting.name} on|off`);
    lines.push(`    Reset: omc features unset ${featureId} ${setting.name}`);
  }
  return lines;
}

function showLines(details: FeatureDetails): string[] {
  const lines = [details.title, `${details.id} (group ${details.group})`, details.summary, '', ...controlLines(details)];
  if (details.canToggle) lines.push(`Turn on or off: omc features enable|disable ${details.id}`);
  lines.push(`Applies: ${APPLY_NOTE[details.appliesAfter]}`, ...missingLines(details.missing));
  if (details.settings.length > 0) {
    lines.push('', 'Settings:');
    for (const setting of details.settings) lines.push(...settingLines(details.id, setting));
  }
  lines.push('', `Docs: ${details.docs}`);
  return lines;
}

function show(id: string, options: { json?: boolean }): void {
  const model = loadModel();
  if (model === undefined) return;
  const view = featureOf(model, id);
  if (view === undefined) return;
  const details = detailsOf(view);
  say(options.json === true ? JSON.stringify(details, null, 2) : showLines(details).join('\n'));
}

// ---- changes

/** One change of a feature or of a setting, with the view it is made on. */
interface Intent {
  /** Printed in the messages: a feature id, or the name of a setting. */
  label: string;
  /** The variable that the switch writes, named when another source still decides the state. */
  variable: string;
  /** True when the change writes settings.json (an env or list switch); adapters and config keys write elsewhere. */
  settingsJson: boolean;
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

function previewLines(intent: Intent): string[] {
  const target = intent.to === 'reset' ? 'its default' : intent.to;
  const mode = intent.mode === undefined ? '' : ` (mode ${intent.mode})`;
  const lines = [`Before it is saved: ${intent.label} to ${target}${mode}.`, ...effectLines(effectsOf(intent))];
  if (intent.to === 'reset') lines.push(`Default after reset: ${defaultText(intent.view.whenUnset)}`);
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

/** A change that was saved, or that was already in the state it asks for. */
function reportSaved(result: ChangeResult, intent: Intent): void {
  if (result.status === 'changed') {
    say(`${intent.label}: ${intent.to === 'reset' ? 'reset to its default' : intent.to}. ${APPLY_NOTE[intent.appliesAfter]}`);
    if (result.message !== '') say(result.message);
    return;
  }
  say(`${intent.label}: already ${intent.to === 'reset' ? 'at its default' : intent.to}`);
}

/** The switch of a change as it is now: read again after the save, so that a source that still decides shows. */
function switchAfter(deps: PanelDeps, target: Change['target']): SwitchView | undefined {
  const model = loadPanelWith(deps);
  if ('feature' in target) return model.features.find((view) => view.id === target.feature);
  return model.features.flatMap((view) => view.settings).find((setting) => setting.name === target.option)?.control;
}

/**
 * True when the state after the change is not the one it asked for. After a reset, the settings.json value of the switch is
 * its own (the other items of a list, for example), so only another source counts: the shell, the project files, a reader or a note.
 */
function leftoverOf(intent: Intent, after: SwitchView): boolean {
  if (intent.to !== 'reset') return after.state !== intent.to;
  return after.note !== undefined || (after.source !== 'default' && after.source !== 'settings');
}

/** The feature stays on through another variable: the own switch was turned off or reset, but the feature still works. */
function reportKeptOn(result: ChangeResult, intent: Intent, after: SwitchView): void {
  const note = after.note ?? '';
  if (result.status === 'unchanged') {
    const state = intent.to === 'reset' ? 'not set' : 'off';
    say(`${intent.label}: ${intent.variable} is already ${state}, so nothing was saved, and the feature is still on. ${note}`);
    return;
  }
  say(`${intent.label}: its own switch is ${intent.to === 'reset' ? 'reset' : 'off'} now, but the feature is still on. ${note}`);
}

/** Another source decides the state: the shell, the project files, OMC_DISABLE_TOOLS or a reader. */
function reportOtherSource(result: ChangeResult, intent: Intent, after: SwitchView): void {
  const note = after.note === undefined ? '' : ` ${after.note}`;
  const decides = `${SOURCE_TEXT[after.source]} still decides it: ${stateWord(after)} (${intent.variable}).${note}`;
  if (result.status === 'changed' && intent.settingsJson) {
    say(`${intent.label}: saved to settings.json, but ${decides}`);
    return;
  }
  say(`${intent.label}: ${decides}`);
}

/** Prints the effects and what is missing, saves the change, reports its result, and reports a source that still decides. */
async function change(intent: Intent): Promise<void> {
  say(previewLines(intent).join('\n'));
  const deps = commandDeps();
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
  const after = switchAfter(deps, intent.target);
  if (after === undefined || !leftoverOf(intent, after)) {
    reportSaved(result, intent);
    return;
  }
  if (isAlsoOn(after)) {
    reportKeptOn(result, intent, after);
    return;
  }
  reportSaved(result, intent);
  reportOtherSource(result, intent, after);
}

interface FeatureChangeOptions {
  mode?: string;
  force?: boolean;
}

async function switchFeature(id: string, to: Change['to'], options: FeatureChangeOptions): Promise<void> {
  const model = loadModel();
  if (model === undefined) return;
  const view = featureOf(model, id);
  if (view === undefined || !modeKnown(view, id, options.mode)) return;
  await change({
    label: id,
    variable: switchLabelOf(id),
    settingsJson: writesSettingsJson(REGISTRY.features.find((candidate) => candidate.id === id)?.switch),
    target: { feature: id },
    view,
    appliesAfter: view.appliesAfter,
    missing: view.missing,
    to,
    ...(options.mode === undefined ? {} : { mode: options.mode }),
    force: options.force === true,
  });
}

/** The switch of a setting of the registry. Its name is checked before the caller uses it. */
function optionSwitchOf(name: string): Switch {
  const setting = REGISTRY.settings.find((candidate) => candidate.kind === 'option' && candidate.name === name);
  if (setting === undefined || setting.kind !== 'option') throw new Error(`internal: no registry option for ${name}`);
  return setting.switch;
}

/** True when a change to the switch writes settings.json: an env or list switch, or a command that sets an env variable first. */
function writesSettingsJson(sw: Switch | undefined): boolean {
  return sw?.kind === 'env' || sw?.kind === 'list' || (sw?.kind === 'command' && sw.env !== undefined);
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
  const mode = value === 'on' || value === 'off' ? undefined : value;
  await change({
    label: name,
    target: { option: name },
    view: control,
    appliesAfter: view.appliesAfter,
    missing: view.missing,
    variable: switchLabel(optionSwitchOf(name)),
    settingsJson: writesSettingsJson(optionSwitchOf(name)),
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
    variable: switchLabel(optionSwitchOf(name)),
    settingsJson: writesSettingsJson(optionSwitchOf(name)),
    to: 'reset',
    force: options.force === true,
  });
}

// ---- doctor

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
    reports.push({ id: featureId, findings: await diagnoseFeature(featureId, { loadedFromSettings }) });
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

// ---- commands

export function featuresCommand(): Command {
  const cmd = new Command('features').description('Show the OMC features and their state, and switch them in settings.json');

  cmd
    .command('list', { isDefault: true })
    .description('List the features with their state')
    .option('--json', 'Output as JSON')
    .option('--group <id>', 'Only the features of one group')
    .option('--on', 'Only the features that are on')
    .action((options: ListOptions) => run(() => list(options)));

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

  return cmd;
}
