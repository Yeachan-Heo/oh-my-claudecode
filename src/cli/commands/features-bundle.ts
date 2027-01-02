/**
 * `omc features bundle`: the bundles of the catalog with their state, and the plan of turning one on or off. The plan is printed
 * first; `--yes` saves it through `applyChangesWith`, the one write path. The catalog is loaded with `await import` only in the list,
 * show, enable and disable actions here and in `omc features show`, which reads the guides; the other commands never load it.
 */

import { Command } from 'commander';
import { bundleView } from '../../features/feature-panel/bundle-plan-state.js';
import {
  planBundle,
  type BundlePlan,
  type ConsentKind,
  type PlanOptions,
  type PlanRow,
} from '../../features/feature-panel/bundle-plan.js';
import { REGISTRY, variableOf } from '../../features/feature-panel/registry.js';
import { applyChangesWith, loadBundlePanelWith, type PanelDeps, withoutOldSessionValues } from '../../features/feature-panel/panel.js';
import { readUserSettingsEnv } from '../../features/whats-new/index.js';
import type {
  BundleGuide,
  BundleMember,
  BundleView,
  Catalog,
  ChangeResult,
  FeatureView,
  OptionalTexts,
  PanelModel,
  ViewState,
} from '../../features/feature-panel/types.js';
import type { Effect, FeatureGuide, Mode, SettingView, Source, SwitchView, WhenUnset } from '../../features/feature-panel/types.js';

/** What the bundle commands take from `features.ts`: the same deps and the same printing as the single-feature commands. */
export interface BundleHost {
  commandDeps(): PanelDeps;
  say(text?: string): void;
  warn(text: string): void;
  fail(text: string, exitCode: number): void;
  exit(code: number): void;
  run(action: () => Promise<void> | void): Promise<void>;
}

type CatalogBundle = Catalog['bundles'][number];

const CONSENT_KINDS: readonly ConsentKind[] = ['costs-money', 'removes-protection'];
const CONSENT_TITLE: Record<ConsentKind, string> = {
  'costs-money': 'This bundle costs money:',
  'removes-protection': 'This change removes protection:',
};
/** The sentence that `omc features enable` prints for a change that applies in the next Claude Code session. */
const RESTART_NOTE = 'A change applies to the next Claude Code session.';
const ROLE_LABEL: Record<PlanRow['role'], string> = {
  uses: 'uses',
  core: 'core',
  route: 'route',
  part: 'part',
  addon: 'add-on',
  option: 'option',
};

interface ListOptions {
  json?: boolean;
  group?: string;
}

interface PlanCommandOptions {
  pick?: string[];
  with?: string[];
  without?: string[];
  also?: string[];
  allow?: string[];
  plan?: string;
  yes?: boolean;
  json?: boolean;
}

interface MemberRow {
  feature: string;
  title: string;
  role: 'core' | 'route' | 'part' | 'addon';
  choice?: string;
  state: ViewState;
  mode?: string;
  missing: string[];
  without?: string;
  startsOff?: string;
  onBecause?: string;
}

interface ConflictRow {
  feature: string;
  other: string;
  text: string;
}

function featureOf(model: PanelModel, id: string): FeatureView {
  const view = model.features.find((candidate) => candidate.id === id);
  if (view === undefined) throw new Error(`internal: no feature view for ${id}`);
  return view;
}

function unknownBundle(id: string): string {
  return `unknown bundle: ${id}; list them with: omc features bundle list`;
}

/** The catalog. `await import` keeps the bundle data out of every other command. */
async function loadCatalog(): Promise<Catalog> {
  const { catalog } = await import('../../features/feature-panel/catalog.js');
  return catalog;
}

function loadModel(host: BundleHost): PanelModel | undefined {
  const model = loadBundlePanelWith(host.commandDeps());
  if (model.problem !== undefined) {
    host.fail(model.problem, 1);
    return undefined;
  }
  if (model.projectProblemFile !== undefined) {
    host.warn(`Warning: ${model.projectProblemFile} cannot be read, so the values there are not seen and the states shown may be wrong.`);
  }
  return model;
}

function stateText(view: BundleView): string {
  return view.state === 'partly' ? `partly ${view.places.on} of ${view.places.total}` : view.state;
}

function counterText(view: BundleView): string {
  if (view.counter === undefined) return '';
  const unit = view.counter.kind === 'parts' ? 'parts' : 'add-ons';
  return `${view.counter.on} of ${view.counter.total} ${unit}`;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

// ---- list

function listRow(view: BundleView, idWidth: number, titleWidth: number): string[] {
  const extras = [counterText(view), view.byHand > 0 ? `${view.byHand} by hand` : ''].filter((part) => part !== '').join(', ');
  const head = `  ${view.id.padEnd(idWidth)}  ${view.title.padEnd(titleWidth)}  ${stateText(view).padEnd(14)}  ${extras}`;
  return [head.trimEnd(), ...view.notes.map((note) => `      ${note}`)];
}

function listLines(views: BundleView[], model: PanelModel, starters: boolean): string[] {
  const idWidth = Math.max(...views.map((view) => view.id.length));
  const titleWidth = Math.max(...views.map((view) => view.title.length));
  const lines: string[] = [];
  if (starters) {
    const picked = views.filter((view) => view.starter !== undefined).sort((a, b) => (a.starter ?? 0) - (b.starter ?? 0));
    if (picked.length > 0) {
      lines.push('Good to start with');
      for (const view of picked) lines.push(...listRow(view, idWidth, titleWidth));
      lines.push('');
    }
  }
  for (const group of model.groups) {
    const inGroup = views.filter((view) => view.group === group.id);
    if (inGroup.length === 0) continue;
    const on = inGroup.filter((view) => view.state === 'on').length;
    lines.push(`${group.title}  ${on} of ${inGroup.length} on`);
    for (const view of inGroup) lines.push(...listRow(view, idWidth, titleWidth));
    lines.push('');
  }
  return lines;
}

async function list(host: BundleHost, options: ListOptions): Promise<void> {
  const model = loadModel(host);
  if (model === undefined) return;
  if (options.group !== undefined && !model.groups.some((group) => group.id === options.group)) {
    host.fail(`unknown group; the groups are: ${model.groups.map((group) => group.id).join(', ')}`, 2);
    return;
  }
  const catalog = await loadCatalog();
  const views = catalog.bundles
    .filter((bundle) => options.group === undefined || bundle.group === options.group)
    .map((bundle) => bundleView(model, catalog, bundle.id));
  if (options.json === true) {
    host.say(JSON.stringify({ bundles: views }, null, 2));
    return;
  }
  if (views.length === 0) {
    host.say('No bundle matches.');
    return;
  }
  host.say(listLines(views, model, options.group === undefined).join('\n').trimEnd());
}

// ---- show

function memberOf(model: PanelModel, item: BundleMember & Partial<OptionalTexts>, role: MemberRow['role'], choice?: string): MemberRow {
  const view = featureOf(model, item.feature);
  return {
    feature: item.feature,
    title: view.title,
    role,
    ...(choice === undefined ? {} : { choice }),
    state: view.state,
    ...(item.mode === undefined ? {} : { mode: item.mode }),
    missing: view.missing,
    ...(item.without === undefined ? {} : { without: item.without }),
    ...(item.startsOff === undefined ? {} : { startsOff: item.startsOff }),
    ...(item.onBecause === undefined ? {} : { onBecause: item.onBecause }),
  };
}

function membersOf(model: PanelModel, bundle: CatalogBundle): MemberRow[] {
  return [
    ...bundle.core.map((item) => memberOf(model, item, 'core')),
    ...bundle.choices.flatMap((choice) =>
      choice.of.map((item) => memberOf(model, item, choice.pick === 'all' ? 'part' : 'route', choice.id)),
    ),
    ...bundle.addons.map((item) => memberOf(model, item, 'addon')),
  ];
}

function memberLines(member: MemberRow): string[] {
  const mode = member.mode === undefined ? '' : ` (mode ${member.mode})`;
  const lines = [`  ${member.state.padEnd(8)} ${member.title}${mode}`];
  if (member.missing.length > 0) lines.push(`      Missing: ${member.missing.join(' ')}`);
  if (member.without !== undefined) lines.push(`      Without it: ${member.without}`);
  if (member.startsOff !== undefined) lines.push(`      Starts off: ${member.startsOff}`);
  if (member.onBecause !== undefined) lines.push(`      On because: ${member.onBecause}`);
  return lines;
}

function pickHeading(pick: string, title: string): string {
  if (pick === 'one') return `Pick one: ${title}`;
  if (pick === 'any') return `Pick at least one: ${title}`;
  return `Parts: ${title}`;
}

function conflictsOf(catalog: Catalog, members: MemberRow[]): ConflictRow[] {
  const ids = new Set(members.map((member) => member.feature));
  return catalog.conflicts.flatMap((pair) => {
    const rows: ConflictRow[] = [];
    if (ids.has(pair.a)) rows.push({ feature: pair.a, other: pair.b, text: pair.text });
    if (ids.has(pair.b)) rows.push({ feature: pair.b, other: pair.a, text: pair.text });
    return rows;
  });
}

function showLines(
  model: PanelModel,
  view: BundleView,
  bundle: CatalogBundle,
  guide: BundleGuide | undefined,
  members: MemberRow[],
  conflicts: ConflictRow[],
): string[] {
  const lines = [view.title, `${view.id} (group ${view.group})`, view.summary, '', `State: ${stateText(view)}`];
  lines.push(...view.notes.map((note) => `Note: ${note}`));
  if (counterText(view) !== '') lines.push(`Parts and add-ons: ${counterText(view)}`);
  if (guide !== undefined) lines.push(`Does: ${guide.does}`, `When: ${guide.when}`, `After: ${guide.after}`, `You need: ${guide.youNeed}`);
  if (bundle.skills.length > 0) lines.push(`Used with: ${bundle.skills.map((skill) => `/${skill}`).join(', ')}`);

  const core = members.filter((member) => member.role === 'core');
  if (core.length > 0) lines.push('', 'Core', ...core.flatMap(memberLines));
  for (const choice of bundle.choices) {
    const picked = members.filter((member) => member.choice === choice.id);
    lines.push('', pickHeading(choice.pick, choice.title), ...picked.flatMap(memberLines));
  }
  const addons = members.filter((member) => member.role === 'addon');
  if (addons.length > 0) lines.push('', 'Add-ons', ...addons.flatMap(memberLines));
  for (const use of bundle.uses) {
    const heading = use.anyOf.length > 1 ? 'Also needs (one of):' : 'Also needs:';
    lines.push('', heading, ...use.anyOf.map((feature) => `  ${featureOf(model, feature).state.padEnd(8)} ${featureOf(model, feature).title}`));
  }
  if (conflicts.length > 0) {
    lines.push('', 'Conflicts:', ...conflicts.map((row) => `  Gets in the way of ${featureOf(model, row.other).title}: ${row.text}`));
  }
  lines.push('', `Turn on: omc features bundle enable ${view.id}`, `Turn off: omc features bundle disable ${view.id}`);
  return lines;
}

async function show(host: BundleHost, id: string, options: { json?: boolean }): Promise<void> {
  const model = loadModel(host);
  if (model === undefined) return;
  const catalog = await loadCatalog();
  const bundle = catalog.bundles.find((candidate) => candidate.id === id);
  if (bundle === undefined) {
    host.fail(unknownBundle(id), 2);
    return;
  }
  const view = bundleView(model, catalog, id);
  const members = membersOf(model, bundle);
  const guide: BundleGuide | undefined = catalog.guides.bundles[id];
  const conflicts = conflictsOf(catalog, members);
  if (options.json === true) {
    const uses = bundle.uses.map((use) => ({
      anyOf: use.anyOf,
      on: use.anyOf.filter((feature) => featureOf(model, feature).state === 'on'),
    }));
    host.say(
      JSON.stringify(
        {
          bundle: view,
          guide: guide ?? null,
          skills: bundle.skills,
          members,
          choices: bundle.choices.map((choice) => ({ id: choice.id, title: choice.title, pick: choice.pick })),
          uses,
          conflicts,
        },
        null,
        2,
      ),
    );
    return;
  }
  host.say(showLines(model, view, bundle, guide, members, conflicts).join('\n'));
}

// ---- enable and disable

function saveCommand(plan: BundlePlan, options: PlanCommandOptions): string {
  const flags = [
    ...(options.pick ?? []).flatMap((id) => ['--pick', id]),
    ...(options.with ?? []).flatMap((id) => ['--with', id]),
    ...(options.without ?? []).flatMap((id) => ['--without', id]),
    ...(options.also ?? []).flatMap((id) => ['--also', id]),
    // Only the kinds the caller already passed: the line never agrees to a cost or a removed protection by itself.
    ...[...new Set(options.allow ?? [])].flatMap((kind) => ['--allow', kind]),
  ];
  const verb = plan.to === 'on' ? 'enable' : 'disable';
  return ['omc features bundle', verb, plan.bundle, ...flags, '--plan', plan.code, '--yes'].join(' ');
}

/** The effect kinds of a row's effects, as the titles of the rows that have one. */
function titlesWithEffect(plan: BundlePlan, kind: string): string[] {
  return plan.rows.filter((row) => row.effects.some((effect) => effect.kind === kind)).map((row) => row.title);
}

function rowLines(rows: PlanRow[]): string[] {
  const width = Math.max(...rows.map((row) => row.id.length));
  return rows.flatMap((row) => {
    const mode = row.mode === undefined ? '' : ` (mode ${row.mode})`;
    const lines = [`  ${row.id.padEnd(width)}  ${ROLE_LABEL[row.role].padEnd(6)}  ${row.from} -> ${row.to}${mode}`];
    for (const effect of row.effects) lines.push(`      - ${effect.text}`);
    for (const missing of row.missing) lines.push(`      Missing: ${missing}`);
    if (row.onBecause !== undefined) lines.push(`      Starts on: ${row.onBecause}`);
    if (row.note !== undefined) lines.push(`      Note: ${row.note}`);
    return lines;
  });
}

/**
 * The features that the plan keeps because turning them off removes protection. Each one is named with `--also`, with the consent for
 * it; each one can also be turned off alone with `omc features disable`. The `--also` the user gave come first, then the rest. Empty
 * for an `on` plan and when nothing is kept that way.
 */
function protectionLines(model: PanelModel, catalog: Catalog, plan: BundlePlan, given: string[]): string[] {
  if (plan.to !== 'off') return [];
  const ids = [...new Set(plan.left.map((item) => item.id))].filter((id) => {
    const alone = planBundle(model, catalog, plan.bundle, 'off', { also: [id] });
    return alone.consent.some((group) => group.kind === 'removes-protection' && group.items.some((item) => item.id === id));
  });
  if (ids.length === 0) return [];
  const also = [...new Set([...given, ...ids])].flatMap((id) => ['--also', id]).join(' ');
  return [
    '',
    'Turning them off removes protection. To turn them off with this bundle, name them and agree:',
    `  omc features bundle disable ${plan.bundle} ${also} --allow removes-protection`,
    'To turn one of them off by itself:',
    ...ids.map((id) => `  omc features disable ${id}`),
  ];
}

/** The notes of the bundle that no row of the plan already prints, such as the old value of a switch that this session still holds. */
function notesNotInRows(model: PanelModel, catalog: Catalog, id: string, plan: BundlePlan): string[] {
  const shown = plan.rows.map((row) => row.note ?? '').join(' ');
  return bundleView(model, catalog, id).notes.filter((note) => !shown.includes(note));
}

function previewLines(plan: BundlePlan, title: string, options: PlanCommandOptions, notes: string[], protection: string[]): string[] {
  const lines: string[] = [];
  if (plan.status === 'invalid') lines.push(`${title}: ${plan.problem ?? 'the plan is not valid.'}`);
  else if (plan.status === 'needs-pick') lines.push(`${title}: a choice is needed first. Nothing is saved yet.`);
  else if (plan.status === 'nothing') lines.push(plan.to === 'on' ? 'Nothing to turn on here.' : 'Nothing to turn off here.');
  else lines.push(`${title}: ${plural(plan.changes.length, 'change')}. Nothing is saved yet.`);
  lines.push(...notes.map((note) => `Note: ${note}`));

  const sends = titlesWithEffect(plan, 'sends-data');
  if (sends.length > 0) lines.push(`Sends data: ${sends.join(', ')}`);
  const runs = titlesWithEffect(plan, 'runs-program');
  if (runs.length > 0) lines.push(`Runs in the background: ${runs.join(', ')}`);

  const groups: Array<[PlanRow['to'], string]> = [
    ['on', 'Turn on:'],
    ['off', 'Turn off:'],
    ['reset', 'Reset:'],
  ];
  for (const [to, heading] of groups) {
    const rows = plan.rows.filter((row) => row.to === to);
    if (rows.length > 0) lines.push('', heading, ...rowLines(rows));
  }
  if (plan.left.length > 0) {
    const width = Math.max(...plan.left.map((item) => item.id.length));
    lines.push('', 'Left as they are:', ...plan.left.map((item) => `  ${item.id.padEnd(width)}  ${item.text}`));
  }
  lines.push(...protection);
  if (plan.byHand.length > 0) {
    const width = Math.max(...plan.byHand.map((item) => item.id.length));
    lines.push('', 'Set by hand:', ...plan.byHand.map((item) => `  ${item.id.padEnd(width)}  ${item.howTo}`));
  }
  for (const question of plan.questions) {
    const choose = question.pick === 'one' ? 'Pick one' : 'Pick at least one';
    lines.push('', `${choose}: ${question.title}. Choose with --pick <id>:`);
    for (const option of question.options) {
      const missing = option.ready ? '' : `  (missing: ${option.missing.join(' ')})`;
      lines.push(`  ${option.feature}  ${option.title}${missing}`);
    }
  }
  for (const group of plan.consent) {
    lines.push('', CONSENT_TITLE[group.kind], ...group.items.map((item) => `  ${item.id}: ${item.text}`));
    lines.push(`To agree, add: --allow ${group.kind}`);
  }
  if (plan.warnings.length > 0) {
    lines.push('', "Get in each other's way:", ...plan.warnings.map((warning) => `  ${warning.text}`));
  }
  lines.push('', `Plan: ${plan.code}`);
  if (plan.changes.length > 0) lines.push(`To save: ${saveCommand(plan, options)}`);
  return lines;
}

/** The variable that a row's switch reads from settings.json, or undefined when it names none (a config key, a command). */
function variableOfRow(row: PlanRow): string | undefined {
  if (row.id.startsWith('option:')) return row.id.slice('option:'.length);
  const sw = REGISTRY.features.find((feature) => feature.id === row.id)?.switch;
  return sw === undefined || sw.kind === 'config' ? undefined : variableOf(sw);
}

/** The variables of the plan that settings.json holds. Read before a save, so the undo knows what the save added. */
function settingsHadOf(plan: BundlePlan): Set<string> {
  const names = plan.rows.flatMap((row) => {
    const name = variableOfRow(row);
    return name === undefined ? [] : [name];
  });
  try {
    return new Set(names.filter((name) => readUserSettingsEnv(name) !== undefined));
  } catch {
    // An unreadable settings.json refuses the save; treating every variable as present keeps the undo the view gives.
    return new Set(names);
  }
}

/**
 * The command that puts a switch back as the row found it: the state in `from`, with its mode. A variable that settings.json did not
 * hold before the save (`settingsHad`) goes back to unset: `reset` or `unset` removes it, where `disable` would write 0. Without that
 * the code default goes back the same way. Other variables go back to their state.
 */
function undoOf(model: PanelModel, row: PlanRow, settingsHad: ReadonlySet<string>): string {
  const state = row.from.split(',')[0] ?? '';
  const modeIndex = row.from.indexOf(', ');
  const mode = modeIndex === -1 ? undefined : row.from.slice(modeIndex + 2);
  const variable = variableOfRow(row);
  const absentBefore = variable !== undefined && !settingsHad.has(variable);
  if (row.id.startsWith('option:')) {
    const name = row.id.slice('option:'.length);
    const owner = model.features.find((feature) => feature.settings.some((setting) => setting.name === name));
    const control = owner?.settings.find((setting) => setting.name === name)?.control;
    const ownerId = owner?.id ?? '<feature>';
    if (control?.canReset && (control.source === 'default' || absentBefore)) return `omc features unset ${ownerId} ${name}`;
    if (state === 'on') return `omc features set ${ownerId} ${name} ${mode ?? 'on'}`;
    if (state === 'off') return `omc features set ${ownerId} ${name} off`;
    return `omc features unset ${ownerId} ${name}`;
  }
  const view = model.features.find((feature) => feature.id === row.id);
  if (view?.canReset && (view.source === 'default' || absentBefore)) return `omc features reset ${row.id}`;
  if (state === 'on') return `omc features enable ${row.id}${mode === undefined ? '' : ` --mode ${mode}`}`;
  if (state === 'off') return `omc features disable ${row.id}`;
  return `omc features reset ${row.id}`;
}

/** The `appliesAfter` of the feature that a plan row changes: the feature itself, or the feature that owns the setting. */
function appliesAfterOfRow(model: PanelModel, row: PlanRow | undefined): FeatureView['appliesAfter'] | undefined {
  if (row === undefined) return undefined;
  if (!row.id.startsWith('option:')) return model.features.find((feature) => feature.id === row.id)?.appliesAfter;
  const name = row.id.slice('option:'.length);
  return model.features.find((feature) => feature.settings.some((setting) => setting.name === name))?.appliesAfter;
}

function resultLine(row: PlanRow | undefined, result: ChangeResult): string {
  const title = row?.title ?? ('feature' in result.target ? result.target.feature : result.target.option);
  if (result.status === 'changed') return `${title}: saved`;
  if (result.status === 'unchanged') return `${title}: already as planned`;
  return `${title}: ${result.status}.${result.message === '' ? '' : ` ${result.message}`}`;
}

/**
 * The exit code of a save. 0: every change saved or was already in place. 2: every change was refused. 1: a change failed or was
 * skipped, or some were refused while others were not.
 */
function resultExitCode(results: ChangeResult[]): number {
  if (results.every((result) => result.status === 'refused')) return 2;
  if (results.some((result) => result.status === 'refused' || result.status === 'failed' || result.status === 'skipped')) return 1;
  return 0;
}

function planJson(plan: BundlePlan, results: ChangeResult[], undo: string[]): Record<string, unknown> {
  return {
    bundle: plan.bundle,
    to: plan.to,
    status: plan.status,
    ...(plan.problem === undefined ? {} : { problem: plan.problem }),
    saved: results.some((result) => result.status === 'changed'),
    code: plan.code,
    rows: plan.rows,
    left: plan.left,
    byHand: plan.byHand,
    questions: plan.questions,
    consent: plan.consent,
    warnings: plan.warnings,
    results,
    undo,
  };
}

async function planCommand(host: BundleHost, id: string, to: 'on' | 'off', options: PlanCommandOptions): Promise<void> {
  const allowed = options.allow ?? [];
  const unknownKind = allowed.find((kind) => !(CONSENT_KINDS as readonly string[]).includes(kind));
  if (unknownKind !== undefined) {
    host.fail(`--allow takes costs-money or removes-protection, not ${unknownKind}`, 2);
    return;
  }
  const model = loadModel(host);
  if (model === undefined) return;
  const catalog = await loadCatalog();
  const bundle = catalog.bundles.find((candidate) => candidate.id === id);
  if (bundle === undefined) {
    host.fail(unknownBundle(id), 2);
    return;
  }
  const planOptions: PlanOptions = {
    picks: options.pick ?? [],
    with: options.with ?? [],
    without: options.without ?? [],
    also: options.also ?? [],
  };
  const plan = planBundle(model, catalog, id, to, planOptions);
  const json = options.json === true;

  if (plan.status === 'invalid') {
    if (json) host.say(JSON.stringify(planJson(plan, [], []), null, 2));
    host.fail(plan.problem ?? 'The plan is not valid.', 2);
    return;
  }
  if (!json) {
    host.say(previewLines(plan, bundle.title, options, notesNotInRows(model, catalog, id, plan), protectionLines(model, catalog, plan, options.also ?? [])).join('\n'));
  }

  const uncovered = plan.consent.filter((group) => !allowed.includes(group.kind));
  const wrongPlan = options.plan !== undefined && options.plan !== plan.code;
  let problem: string | undefined;
  let exitCode = 0;
  if (plan.status === 'needs-pick') {
    problem = 'Nothing was saved: choose a route first with --pick.';
    exitCode = 2;
  } else if (wrongPlan) {
    problem = `The plan is now ${plan.code}, not ${options.plan}; check it above, then run again with --plan ${plan.code} --yes.`;
    exitCode = 2;
  } else if (options.yes === true && uncovered.length > 0) {
    problem = `Nothing was saved. To agree, add: ${uncovered.map((group) => `--allow ${group.kind}`).join(' ')}`;
    exitCode = 2;
  }

  let results: ChangeResult[] = [];
  let settingsHad = new Set<string>();
  if (options.yes === true && problem === undefined && plan.changes.length > 0) {
    settingsHad = settingsHadOf(plan);
    results = await applyChangesWith(withoutOldSessionValues(host.commandDeps()).deps, plan.changes);
  }
  // A failed or skipped change may have written its variable before it stopped (a command runs after its variable is written), so
  // its undo is printed too. Running it puts the row back as it was.
  const undo = results.flatMap((result, index) => {
    const row = plan.rows[index];
    const written = result.status === 'changed' || result.status === 'failed' || result.status === 'skipped';
    return written && row !== undefined ? [undoOf(model, row, settingsHad)] : [];
  });

  if (json) {
    host.say(JSON.stringify(planJson(plan, results, undo), null, 2));
  } else if (results.length > 0) {
    results.forEach((result, index) => {
      const line = resultLine(plan.rows[index], result);
      if (result.status === 'changed' || result.status === 'unchanged') host.say(line);
      else host.warn(line);
    });
    host.say(`Saved ${results.filter((result) => result.status === 'changed').length} of ${plan.changes.length} changes.`);
    const restarts = results.some(
      (result, index) => result.status === 'changed' && appliesAfterOfRow(model, plan.rows[index]) === 'restart',
    );
    if (restarts) host.say(RESTART_NOTE);
    if (undo.length > 0) host.say(['To undo:', ...undo.map((command) => `  ${command}`)].join('\n'));
  }

  if (problem !== undefined) {
    host.fail(problem, exitCode);
    return;
  }
  if (results.length > 0) {
    const code = resultExitCode(results);
    if (code !== 0) host.exit(code);
  }
}

// ---- a feature's places

/** A place of a feature in a bundle: its core, a route or a part of a choice, an add-on, or a `uses` list of the bundle. */
export interface FeaturePlace {
  id: string;
  title: string;
  role: 'core' | 'route' | 'part' | 'addon' | 'uses';
  /** The title of the choice, for a route or a part. */
  choice?: string;
}

/** The places of a feature in the bundles of the catalog. An empty list means the feature is in no bundle. */
export function placesOfFeature(catalog: Catalog, feature: string): FeaturePlace[] {
  return catalog.bundles.flatMap((bundle) => {
    const at = (role: FeaturePlace['role'], choice?: string): FeaturePlace => ({
      id: bundle.id,
      title: bundle.title,
      role,
      ...(choice === undefined ? {} : { choice }),
    });
    const places: FeaturePlace[] = [];
    if (bundle.core.some((member) => member.feature === feature)) places.push(at('core'));
    for (const choice of bundle.choices) {
      if (choice.of.some((member) => member.feature === feature)) places.push(at(choice.pick === 'all' ? 'part' : 'route', choice.title));
    }
    if (bundle.addons.some((member) => member.feature === feature)) places.push(at('addon'));
    if (bundle.uses.some((use) => use.anyOf.includes(feature))) places.push(at('uses'));
    return places;
  });
}

/** The pairs of the catalog that name a feature, each with the other feature of the pair. */
export function conflictsOfFeature(catalog: Catalog, feature: string): Array<{ other: string; text: string }> {
  return catalog.conflicts.flatMap((pair) => {
    if (pair.a === feature) return [{ other: pair.b, text: pair.text }];
    if (pair.b === feature) return [{ other: pair.a, text: pair.text }];
    return [];
  });
}

/** `on` and `off` are the state; `not set` leaves the code default; `other` is a value the registry does not know. */
export type StateWord = 'on' | 'off' | 'not set' | 'other';

/** `not set` means the code default decides, whatever the default is. */
export function stateWord(view: SwitchView): StateWord {
  if (view.state === 'custom') return 'other';
  if (view.state === 'depends' || view.source === 'default') return 'not set';
  return view.state;
}

/** One switch as the command shows it. The revision is left out: it only guards a change. */
export interface Control {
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

export interface SettingDetails {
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

export interface FeatureDetails extends Control {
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

export function controlOf(view: SwitchView): Control {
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

export function settingDetails(setting: SettingView, description: string | undefined): SettingDetails {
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

/** The title of a feature, or its id when the model has no such feature. */
export function titleOf(model: PanelModel, id: string): string {
  return model.features.find((view) => view.id === id)?.title ?? id;
}

export function placeText(place: FeaturePlace): string {
  if (place.role === 'core') return 'core';
  if (place.role === 'route') return `a route of ${place.choice ?? ''}`.trimEnd();
  if (place.role === 'part') return `a part of ${place.choice ?? ''}`.trimEnd();
  if (place.role === 'addon') return 'an add-on';
  return 'listed under Also needs';
}

// ---- commands

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/**
 * The options of `omc features` that stand before the `bundle` name, such as `omc features --json bundle list`, are read by the
 * parent command. The bundle actions add them to their own, so `--json` works in either place.
 */
function withParentOptions<T extends object>(command: Command, options: T): T {
  return { ...command.parent?.parent?.opts(), ...options };
}

/** The `bundle` command with its four actions. `host` gives the same deps and printing as the other `omc features` commands. */
export function bundleCommand(host: BundleHost): Command {
  const bundle = new Command('bundle').description(
    'Bundles: sets of features that work together. List them, show one, or plan turning one on or off',
  );

  bundle
    .command('list')
    .description('List the bundles with their state; without --group the list starts with the bundles to start with')
    .option('--group <id>', 'Only the bundles of one group')
    .option('--json', 'Output as JSON')
    .action((options: ListOptions, command: Command) => host.run(() => list(host, withParentOptions(command, options))));

  bundle
    .command('show <id>')
    .description('Show one bundle: what it does, its parts and add-ons, the features it uses, and what gets in its way')
    .option('--json', 'Output as JSON')
    .action((id: string, options: { json?: boolean }, command: Command) =>
      host.run(() => show(host, id, withParentOptions(command, options))),
    );

  bundle
    .command('enable <id>')
    .description('Plan turning a bundle on; --yes saves the plan')
    .option('--pick <id>', 'A route of a choice that the panel asks; repeatable', collect, [] as string[])
    .option('--with <id>', 'A part or add-on that stays off by default; repeatable', collect, [] as string[])
    .option('--without <id>', 'A part or add-on to leave out; repeatable', collect, [] as string[])
    .option('--allow <kind>', 'Agree to costs-money or removes-protection; repeatable', collect, [] as string[])
    .option('--plan <code>', 'Save only the plan with this code')
    .option('--yes', 'Save the plan')
    .option('--json', 'Output as JSON')
    .action((id: string, options: PlanCommandOptions, command: Command) =>
      host.run(() => planCommand(host, id, 'on', withParentOptions(command, options))),
    );

  bundle
    .command('disable <id>')
    .description('Plan turning a bundle off; --yes saves the plan')
    .option('--also <id>', 'Turn off a feature that the plan keeps; repeatable', collect, [] as string[])
    .option('--allow <kind>', 'Agree to costs-money or removes-protection; repeatable', collect, [] as string[])
    .option('--plan <code>', 'Save only the plan with this code')
    .option('--yes', 'Save the plan')
    .option('--json', 'Output as JSON')
    .action((id: string, options: PlanCommandOptions, command: Command) =>
      host.run(() => planCommand(host, id, 'off', withParentOptions(command, options))),
    );

  for (const sub of bundle.commands) sub.allowExcessArguments(false);
  return bundle;
}
