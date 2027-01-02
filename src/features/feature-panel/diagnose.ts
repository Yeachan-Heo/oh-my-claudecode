/**
 * The diagnosis of one feature of `omc features`: why it is on, off or does not work, and what the user can do about it. It reads
 * the same sources as the panel and writes nothing. A program is started only here, only to read its version: at most 3 s, then it
 * and its child processes are killed. An answer that is missing gives `unknown`.
 *
 * A finding names variables, files, keys and hooks. It never contains a value read from a settings or config file: a key is
 * reported as set or not set.
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { findOnPath } from '../../../scripts/lib/browser-detect.mjs';
import { commandInvocation } from '../../../scripts/lib/windows-shim.mjs';
import { killProcessTreeSync } from '../../platform/process-utils.js';
import { getRuntimePackageRoot } from '../../utils/package-dir.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { NOTE as BROWSER_NOTE } from './adapters/browser.js';
import { readConfigKey, readProjectConfigKey, type ConfigRead } from './config-store.js';
import { isRegularFile } from '../whats-new/record.js';
import { activeLeafNeeds, checkResult, configReadOf, envNeedNames, missingGaps, type NeedContext } from './needs.js';
import { defaultDeps, loadPanelWith, locationOf, type PanelDeps } from './panel.js';
import { loadedBySettings, readsSessionLayers, settingsValueSeen, variableOf } from './registry.js';
import {
  leafNeeds,
  type CheckName,
  type ConfigFile,
  type DiagnoseFeature,
  type FeatureEntry,
  type FeatureView,
  type Finding,
  type Need,
  type PanelModel,
  type Source,
} from './types.js';

type DiagnoseContext = Parameters<DiagnoseFeature>[1];

/** The deps of a diagnosis: the panel's deps, the package root that holds hooks/hooks.json, and how programs are looked for and started. */
export interface DiagnoseDeps extends PanelDeps {
  pluginRoot: string;
  /** The platform that programs are looked for and started on. */
  platform: NodeJS.Platform;
  /** Starts a program. A test passes its own, to make a start fail. */
  spawnProgram: (file: string, args: string[], options: SpawnOptions) => ChildProcess;
}

/** The deps of the real install. */
export function diagnoseDeps(): DiagnoseDeps {
  return { ...defaultDeps(), pluginRoot: getRuntimePackageRoot(), platform: process.platform, spawnProgram: spawn };
}

const PROBE_TIMEOUT_MS = 3_000;
const PROBE_MAX_CHARS = 4_096;
const LOCAL_SETTINGS = '.claude/settings.local.json';
const SHARED_SETTINGS = '.claude/settings.json';
const USER_SETTINGS = 'settings.json';
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const CONFIG_FILES: readonly ConfigFile[] = ['omc-config', 'omc-jsonc', 'global', 'voice-calls'];
/** Hooks that keep running under DISABLE_OMC (scripts/run.cjs, disableOmcPreCheck). */
const KEPT_UNDER_DISABLE_OMC = ['git-guardrails'];
/** Hooks that OMC_SKIP_HOOKS does not switch off: their scripts read only their own switch, so naming them there changes nothing. */
const NOT_SKIPPED_BY_OMC_SKIP_HOOKS = ['git-guardrails'];
/** Release hooks that also run under DISABLE_OMC when OMC_JEV_POOL is 1. */
const JEV_POOL_RELEASE_HOOKS = ['subagent-tracker', 'post-tool-use-failure'];
/**
 * Values that only a hook reads, so a command in a plain shell never needs them. The registry does not name the reader of a value.
 * scripts/pre-tool-enforcer.mjs reads OMC_AGENT_TYPE_DENY; budget-gate.mjs, budget-guard.mjs and persistent-mode.mjs read
 * OMC_RUN_BUDGET_TOKENS. No omc command reads it (src/cli/commands/budget.ts does not).
 */
const HOOK_ONLY_VALUES: readonly string[] = ['OMC_AGENT_TYPE_DENY', 'OMC_RUN_BUDGET_TOKENS'];

const SOURCE_TEXT: Record<Source, string> = {
  default: 'the code default applies',
  settings: 'set in settings.json',
  project: 'set in a project settings file',
  shell: 'set in the shell',
  'config-file': 'set in the omc config file',
  'other-file': 'set in another file',
  registration: 'set in the Claude config',
};

type JsonObject = Record<string, unknown>;

/** The settings files of one diagnosis, read once. `project` is in precedence order: the local file first. */
interface Files {
  shell: NodeJS.ProcessEnv;
  project: { label: string; obj: JsonObject | undefined }[];
  user: JsonObject | undefined;
}

interface Found {
  value: unknown;
  source: Source;
  /** The project file that holds the value, for `project`. */
  file?: string;
}

interface Run {
  deps: DiagnoseDeps;
  entry: FeatureEntry;
  view: FeatureView;
  model: PanelModel;
  files: Files;
  ctx: DiagnoseContext;
}

function ok(message: string, nextStep?: string): Finding {
  return nextStep === undefined ? { status: 'ok', message } : { status: 'ok', message, nextStep };
}

function problem(message: string, nextStep: string): Finding {
  return { status: 'problem', message, nextStep };
}

function unknown(message: string, nextStep?: string): Finding {
  return nextStep === undefined ? { status: 'unknown', message } : { status: 'unknown', message, nextStep };
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The text of a settings file without its BOM, or undefined when the file is missing, is not a regular file, or cannot be read. */
function settingsText(path: string): string | undefined {
  if (!isRegularFile(path)) return undefined;
  try {
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return undefined;
  }
}

/** The top-level object of a settings file, or undefined when it is missing or unreadable. The readability check reports the rest. */
function jsonObject(path: string): JsonObject | undefined {
  const text = settingsText(path);
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a file parses as JSON. A file that cannot be read does not parse either. */
function parsesAsJson(path: string): boolean {
  const text = settingsText(path);
  if (text === undefined) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function envOf(obj: JsonObject | undefined): JsonObject {
  const env = obj?.env;
  return isObject(env) ? env : {};
}

/**
 * The shell values, without the switches that omc loaded from settings.json: a loaded value is a value of the file, not of the
 * shell. The same rule as `commandDeps` in features.ts.
 */
function shellOf(env: NodeJS.ProcessEnv, loaded: ReadonlyMap<string, string>): NodeJS.ProcessEnv {
  const shell: NodeJS.ProcessEnv = { ...env };
  for (const [name, value] of loaded) {
    if (shell[name] === value) delete shell[name];
  }
  return shell;
}

/**
 * The project settings files of the directory the command runs in. In the home directory the shared file is the user's own
 * settings.json, so it is not a project file. The places are compared by their real paths, as the panel compares them.
 */
function projectPaths(deps: DiagnoseDeps): { label: string; path: string }[] {
  const user = locationOf(resolve(getClaudeConfigDir(), USER_SETTINGS));
  return [LOCAL_SETTINGS, SHARED_SETTINGS]
    .map((label) => ({ label, path: resolve(deps.cwd, label) }))
    .filter((file) => locationOf(file.path) !== user);
}

function projectFiles(deps: DiagnoseDeps): Files['project'] {
  return projectPaths(deps).map((file) => ({ label: file.label, obj: jsonObject(file.path) }));
}

/** The project files are read only for a feature that the session uses: omc commands read the shell and settings.json, not them. */
function readFiles(deps: DiagnoseDeps, shell: NodeJS.ProcessEnv, surface: FeatureEntry['surface']): Files {
  return {
    shell,
    project: surface === 'cli' ? [] : projectFiles(deps),
    user: jsonObject(join(getClaudeConfigDir(), USER_SETTINGS)),
  };
}

/** The files that decide a variable of a need or a setting: a command-line feature reads the project files only for a name the session reads. */
function filesOf(run: Run, name: string): Files {
  if (run.entry.surface !== 'cli' || !readsSessionLayers(run.entry, name)) return run.files;
  return { ...run.files, project: projectFiles(run.deps) };
}

function userFound(files: Files, name: string): Found | undefined {
  const user = envOf(files.user);
  return Object.hasOwn(user, name) ? { value: user[name], source: 'settings' } : undefined;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The value a variable has in the first layer that sets it: the shell, the project files, then settings.json. A shell value that a
 * project file holds too is reported as the project's, because the file is the place to change it.
 */
function lookupOf(files: Files, name: string): Found | undefined {
  if (Object.hasOwn(files.shell, name)) {
    const value = files.shell[name];
    const layer = files.project.find((candidate) => {
      const env = envOf(candidate.obj);
      return Object.hasOwn(env, name) && sameValue(env[name], value);
    });
    return layer === undefined ? { value, source: 'shell' } : { value, source: 'project', file: layer.label };
  }
  for (const layer of files.project) {
    const env = envOf(layer.obj);
    if (Object.hasOwn(env, name)) return { value: env[name], source: 'project', file: layer.label };
  }
  return userFound(files, name);
}

/** Where a found value is set, in words that name no value. */
function whereOf(found: Found): string {
  if (found.source === 'shell') return 'the shell';
  return found.file ?? USER_SETTINGS;
}

/** The origin of a found value, for a sentence about a variable. */
function originOf(found: Found): string {
  switch (found.source) {
    case 'shell':
      return 'set in the shell';
    case 'project':
      return `set in ${found.file ?? 'a project settings file'}`;
    default:
      return `set in ${USER_SETTINGS}`;
  }
}

/**
 * Whether a found value is the layer that gives the state: the same source, or a project file that holds the shell's value too,
 * which lookupOf reports as the project's.
 */
function decidesState(found: Found, source: Source): boolean {
  return found.source === source || (found.source === 'project' && source === 'shell');
}

function needContextOf(run: Run): NeedContext {
  return {
    envValue(name) {
      const found = lookupOf(filesOf(run, name), name);
      if (found === undefined || typeof found.value !== 'string') return undefined;
      // A command-line feature reads the shell, and settings.json only for the switches that omc loads or the needs read by the session.
      if (found.source === 'settings' && !settingsValueSeen(run.entry, run.deps.registry, name, found.value)) return undefined;
      return found.value;
    },
    processEnv: run.deps.env,
    cwd: run.deps.cwd,
    featureOn: (id) => run.model.features.some((feature) => feature.id === id && feature.state === 'on'),
    config: (file, path) => readConfigKey(file, path),
  };
}

/** The variables a feature names: its switch, and the names of its settings that are environment variables. */
function envNamesOf(run: Run): string[] {
  const names = [variableOf(run.entry.switch), ...run.view.settings.map((setting) => setting.name)];
  return [...new Set(names.filter((name): name is string => name !== undefined && ENV_NAME.test(name)))];
}

/** The state of the switch, with the place its value comes from. */
function stateFindings(run: Run): Finding[] {
  const { entry, view } = run;
  const name = variableOf(entry.switch);
  const found = name === undefined ? undefined : lookupOf(run.files, name);
  const origin = found === undefined || !decidesState(found, view.source) ? SOURCE_TEXT[view.source] : originOf(found);
  const mode = view.mode === undefined ? '' : `, mode ${view.mode}`;
  switch (view.state) {
    case 'on':
    case 'off': {
      const findings = [ok(`${entry.title} is ${view.state}; ${origin}${mode}.`)];
      if (view.note !== undefined) findings.push(ok(view.note));
      return findings;
    }
    case 'custom': {
      const sentence = `${entry.title} holds a value the registry does not know; ${origin}.`;
      if (view.note === undefined) return [problem(sentence, customStep(run))];
      // A value from a variable says so first; the note then tells where the file's value is not seen.
      const fromVariable = found !== undefined && decidesState(found, view.source);
      return [problem(fromVariable ? `${sentence} ${view.note}` : view.note, customStep(run))];
    }
    case 'depends':
      return [unknown(view.note === undefined ? `${entry.title}: the state depends on other settings.` : `${entry.title}: ${view.note}`)];
  }
}

/** The next step for a switch whose value the registry does not know, or that the panel cannot read. */
function customStep(run: Run): string {
  const { entry, view } = run;
  if (entry.switch.kind === 'command' && entry.switch.adapter === 'browser') {
    // enable writes back only a plain stdio entry without variables; any other entry is removed by hand first.
    if (view.note === BROWSER_NOTE.transport || view.note === BROWSER_NOTE.variables) {
      return `Run \`claude mcp remove --scope user omc-browser\` first; then run \`omc features enable ${entry.id} --force\`.`;
    }
    return `Run \`omc features enable ${entry.id} --force\`; the saved browser profile stays. If the Claude config file cannot be read, fix its JSON first.`;
  }
  if (view.howTo !== undefined) return view.howTo;
  if (!view.canToggle) return 'Fix the file that holds the switch, then run: omc features list.';
  // A command adapter's custom state comes from the file or state it reads, not from the switch variable.
  if (entry.switch.kind === 'command' && view.source === 'other-file') {
    return 'Fix the file or state named above, then run: omc features list.';
  }
  const name = variableOf(entry.switch);
  const found = name === undefined ? undefined : lookupOf(run.files, name);
  // A shell or project value wins over settings.json, so enable --force does not change it: the value is changed where it is set.
  if (name !== undefined && found !== undefined && (found.source === 'shell' || found.source === 'project')) {
    return `Change ${name} in ${whereOf(found)} to a value listed in ${entry.docs}.`;
  }
  return `Turn it on or off to replace the value: omc features enable|disable ${entry.id} --force.`;
}

/** A value that another layer overrides, and a value that omc loaded at start and that the file has changed since. */
function conflictFindings(run: Run, name: string): Finding[] {
  const { files, ctx } = run;
  const found = lookupOf(files, name);
  const user = userFound(files, name);
  const out: Finding[] = [];
  if (found !== undefined && found.source !== 'settings' && user !== undefined && !sameValue(found.value, user.value)) {
    if (found.source === 'shell') {
      // A Claude Code session gets the env of settings.json when it starts, so after a change its shell still holds the old value. Only a
      // session that the host names (CLAUDE_CODE_SESSION_ID) is known to hold it; an inherited CLAUDECODE alone is not.
      const inSession = (files.shell.CLAUDE_CODE_SESSION_ID ?? '').trim() !== '';
      const step =
        files.shell.CLAUDECODE === '1' && inSession
          ? 'This session still holds the old value; start a new session. If the old value is still there after a restart, remove it from the shell that starts Claude Code.'
          : `Remove ${name} from the shell, then start a new terminal and Claude Code session. A session that is already running keeps the value it started with.`;
      out.push(problem(`${name} is set in the shell and overrides a different value in settings.json.`, step));
    } else {
      const where = whereOf(found);
      out.push(
        problem(
          `${name} is set in ${where} and overrides a different value in settings.json.`,
          `Remove ${name} from ${where}, or set the same value there.`,
        ),
      );
    }
  }
  const loaded = ctx.loadedFromSettings.get(name);
  if (loaded !== undefined && (found === undefined || found.source === 'settings')) {
    const current = typeof user?.value === 'string' ? user.value : undefined;
    if (current !== loaded) {
      out.push(
        problem(
          `The omc process loaded ${name} from settings.json, and the file has changed since.`,
          'Run the command again; omc reads settings.json only when it starts.',
        ),
      );
    }
  }
  return out;
}

/** Whether a hook keeps running under DISABLE_OMC. */
function keptUnderDisableOmc(hook: string, files: Files): boolean {
  if (KEPT_UNDER_DISABLE_OMC.includes(hook)) return true;
  const pool = lookupOf(files, 'OMC_JEV_POOL');
  return JEV_POOL_RELEASE_HOOKS.includes(hook) && typeof pool?.value === 'string' && pool.value.trim() === '1';
}

/** One unknown finding for hooks that are switched off: the part of the feature that runs in hooks will not work. */
function hookOff(entry: FeatureEntry, names: readonly string[], cause: string, step: string): Finding {
  if (names.length === 0) return unknown(`${cause}. If ${entry.title} uses hooks, that part will not run.`, step);
  const others = (entry.hooks ?? []).filter((hook) => !names.includes(hook));
  const rest = others.length > 0 ? `Its part in ${others.join(', ')} is not affected.` : `The part of ${entry.title} that runs in hooks will not work.`;
  return unknown(`${cause}, so the hooks ${names.join(', ')} do not run. ${rest}`, step);
}

/**
 * Hooks that are switched off, by DISABLE_OMC, disableAllHooks or OMC_SKIP_HOOKS, and a missing hook file. A command-line feature has
 * no hooks. A feature that is not on the command line gets `unknown`, because its part that runs in hooks does not run.
 */
function hookFindings(run: Run): Finding[] {
  const { entry, files } = run;
  if (entry.surface === 'cli') return [];
  const hooks = entry.hooks ?? [];
  const out: Finding[] = [];

  const disable = lookupOf(files, 'DISABLE_OMC');
  if (disable !== undefined && (disable.value === '1' || disable.value === 'true')) {
    const off = hooks.filter((hook) => !keptUnderDisableOmc(hook, files));
    if (hooks.length === 0 || off.length > 0) {
      const where = whereOf(disable);
      out.push(hookOff(entry, off, `DISABLE_OMC is set in ${where}`, `Unset DISABLE_OMC in ${where}.`));
    }
  }

  const layers = [...files.project, { label: USER_SETTINGS, obj: files.user }];
  const all = layers.find((layer) => layer.obj?.disableAllHooks === true);
  if (all !== undefined) {
    out.push(
      hookOff(entry, hooks, `disableAllHooks is true in ${all.label}`, `Set disableAllHooks to false, or remove it, in ${all.label}.`),
    );
  }

  const skip = lookupOf(files, 'OMC_SKIP_HOOKS');
  if (skip !== undefined && typeof skip.value === 'string' && skip.value.trim() !== '') {
    if (hooks.length === 0) {
      out.push(unknown('OMC_SKIP_HOOKS is set; the panel does not know which hooks belong to this feature.'));
    }
    const tokens = skip.value.split(',').map((token) => token.trim());
    const matched = hooks.filter((hook) => tokens.includes(hook) && !NOT_SKIPPED_BY_OMC_SKIP_HOOKS.includes(hook));
    if (matched.length > 0) {
      const where = whereOf(skip);
      out.push(
        hookOff(
          entry,
          matched,
          `OMC_SKIP_HOOKS in ${where} lists them`,
          `Remove ${matched.join(', ')} from OMC_SKIP_HOOKS in ${where}.`,
        ),
      );
    }
  }

  if (hooks.length > 0 && !existsSync(join(run.deps.pluginRoot, 'hooks', 'hooks.json'))) {
    out.push(
      problem(
        `The hook file hooks/hooks.json is missing, so ${hooks.join(', ')} do not run.`,
        'Reinstall the OMC plugin so that hooks/hooks.json is in place.',
      ),
    );
  }
  return out;
}

/** The tool groups that OMC_DISABLE_TOOLS turns off: the group of the switch and the groups the feature lists as needs. */
function disableToolsFindings(run: Run): Finding[] {
  const disabled = lookupOf(run.files, 'OMC_DISABLE_TOOLS');
  if (disabled === undefined || typeof disabled.value !== 'string') return [];
  // The tool registry matches a group name without case (scripts/lib/tool-groups.mjs), so the names are read the same way.
  const offItems = disabled.value.split(',').map((item) => item.trim().toLowerCase());
  const groups = new Set<string>();
  const sw = run.entry.switch;
  if (sw.kind === 'list' && sw.env === 'OMC_ENABLE_TOOLS') groups.add(sw.item.toLowerCase());
  for (const need of run.entry.needs) {
    if (need.kind === 'listed' && need.env === 'OMC_ENABLE_TOOLS') groups.add(need.item.toLowerCase());
  }
  const where = whereOf(disabled);
  return [...groups]
    .filter((item) => offItems.includes(item))
    .map((item) => problem(`${item} is turned off by OMC_DISABLE_TOOLS in ${where}.`, `Remove ${item} from OMC_DISABLE_TOOLS in ${where}.`));
}

function atLeast(version: string, minimum: string): boolean {
  const have = version.split('.').map(Number);
  const want = minimum.split('.').map(Number);
  for (let index = 0; index < Math.max(have.length, want.length); index += 1) {
    const a = have[index] ?? 0;
    const b = want[index] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/**
 * Kills the program and every process it started: on Windows the whole tree (taskkill /T), since a command file starts through a shim;
 * elsewhere its process group. A program that has already exited is left alone.
 */
function killTree(child: ChildProcess, platform: NodeJS.Platform): void {
  if (child.pid === undefined) return;
  if (platform === 'win32') {
    if (child.exitCode === null && child.signalCode === null) killProcessTreeSync(child.pid, 'SIGKILL');
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The program has already exited.
  }
}

/**
 * What the `--version` probe gave: a version; no answer within 3 s; a program that exited with an error or printed no version number;
 * or a start that failed.
 */
type ProbeResult =
  | { status: 'version'; version: string }
  | { status: 'no-answer' }
  | { status: 'no-version' }
  | { status: 'not-started' };

/**
 * Runs `<program> --version`. A .cmd or .bat file starts through cmd.exe, as every command file starts on Windows
 * (scripts/lib/windows-shim.mjs). A start that fails, synchronously or later, gives `not-started`. A program that does not finish within 3 s
 * gives `no-answer`; one that exits with an error, or prints no version number, gives `no-version`. The program and its children are
 * killed in every case.
 */
function probeVersion(path: string, deps: DiagnoseDeps): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      const start = commandInvocation(path, ['--version'], { platform: deps.platform });
      child = deps.spawnProgram(start.file, start.args, {
        env: deps.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: start.windowsVerbatimArguments,
        detached: deps.platform !== 'win32',
      });
    } catch {
      resolve({ status: 'not-started' });
      return;
    }
    let output = '';
    let settled = false;
    // The probe runs in its own process group, so a Ctrl+C in the terminal does not reach it: a signal to omc kills the group first.
    const onSignal = (signal: NodeJS.Signals): void => {
      finish({ status: 'no-answer' });
      // The default reaction to the signal returns only when no other listener is left to handle it.
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    const finish = (result: ProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      killTree(child, deps.platform);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(result);
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    const timer = setTimeout(() => finish({ status: 'no-answer' }), PROBE_TIMEOUT_MS);
    const collect = (chunk: Buffer): void => {
      if (output.length < PROBE_MAX_CHARS) output += chunk.toString('utf8');
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', () => finish({ status: 'not-started' }));
    child.on('close', (code) => {
      const version = code === 0 ? /\d+(?:\.\d+)+/.exec(output)?.[0] : undefined;
      finish(version === undefined ? { status: 'no-version' } : { status: 'version', version });
    });
  });
}

/** Each program the feature needs: on PATH, and at the minimum version when one is set. */
async function programFindings(run: Run): Promise<Finding[]> {
  const out: Finding[] = [];
  for (const need of run.entry.needs) {
    if (need.kind !== 'program') continue;
    let hit: { name: string; path: string } | undefined;
    for (const name of need.anyOf) {
      const path = findOnPath(name, run.deps.env, run.deps.platform) as string | null;
      if (path !== null) {
        hit = { name, path };
        break;
      }
    }
    if (hit === undefined) {
      const names = need.anyOf.join(' or ');
      out.push(problem(`${names} is not on PATH.`, `Install ${names} and put it on PATH.`));
      continue;
    }
    if (need.minVersion === undefined) {
      out.push(ok(`${hit.name} is on PATH.`));
      continue;
    }
    const probe = await probeVersion(hit.path, run.deps);
    const step = `Run \`${hit.name} --version\` in a terminal.`;
    if (probe.status === 'not-started') {
      out.push(unknown(`${hit.name} could not be started, so its version is unknown.`, step));
    } else if (probe.status === 'no-answer') {
      out.push(unknown(`The version of ${hit.name} did not answer within 3 seconds.`, step));
    } else if (probe.status === 'no-version') {
      out.push(unknown(`The version of ${hit.name} could not be read.`, step));
    } else if (atLeast(probe.version, need.minVersion)) {
      out.push(ok(`${hit.name} ${probe.version} is ${need.minVersion} or newer.`));
    } else {
      out.push(problem(`${hit.name} ${probe.version} is older than ${need.minVersion}.`, `Update ${hit.name} to ${need.minVersion} or newer.`));
    }
  }
  return out;
}

/** What to do for a need that is not met. Only the gaps that `missingGaps` gives reach here; `sentence` is the text of its gap. */
function stepOf(need: Need, surface: FeatureEntry['surface'], sentence: string): string {
  switch (need.kind) {
    case 'env': {
      const names = envNeedNames(need).join(' or ');
      return surface === 'cli'
        ? `Set ${names} in your shell, for example in your shell profile.`
        : `Set ${names} in your shell or in settings.json.`;
    }
    case 'feature':
      return `Turn on ${need.anyOf.join(' or ')} first: omc features enable ${need.anyOf[0]}.`;
    case 'listed':
      return `Add ${need.item} to ${need.env} in the shell or in settings.json.`;
    case 'config':
      return `Check the config file, then set ${need.path}.`;
    case 'platform':
      return `Use this feature only on ${need.os.join(' or ')}.`;
    case 'node':
      return `Install Node.js ${need.major} or newer.`;
    case 'any':
      // The sentence names each member, so it is the step, as the text of a check is.
      return sentence;
    default:
      throw new Error(`internal: no step for need ${need.kind}`);
  }
}

/** A check that the panel can read: missing is a problem, not checked is unknown. A check that holds gives no line. */
function checkFindings(run: Run, name: CheckName): Finding[] {
  const result = checkResult(name, needContextOf(run));
  if (result.met === true) return [];
  if (result.met === false) return [problem(result.text, result.text)];
  return [unknown(`Not checked by the panel: ${result.text}`)];
}

/** Needs that are not programs: a command the panel cannot see, a check, another feature, a variable, a config key, a platform or Node. */
function needFindings(run: Run): Finding[] {
  const out: Finding[] = [];
  for (const need of run.entry.needs) {
    if (need.kind === 'program') continue;
    if (need.kind === 'check') {
      out.push(...checkFindings(run, need.name));
      continue;
    }
    if (need.kind === 'command') {
      out.push(unknown(`Run \`${need.run}\`; the panel cannot see whether it is running.`, `Run \`${need.run}\`.`));
      if (need.check !== undefined) out.push(...checkFindings(run, need.check));
      continue;
    }
    // A gap the panel cannot check (`unchecked`) is unknown, not a problem: a command, an `any` with one, or a feature the panel cannot see.
    for (const gap of missingGaps([need], needContextOf(run), run.deps.registry)) {
      const step = stepOf(need, run.entry.surface, gap.text);
      out.push(gap.kind === 'unchecked' ? unknown(gap.text, step) : problem(gap.text, step));
    }
  }
  return out;
}

/**
 * An omc-jsonc key as the panel and the loader read it: the project file `.claude/omc.jsonc` first, the user file when the project does not
 * set it or cannot be read (the loader skips such a file). A `finalize.*` key is read as the needs read it: from the project file only,
 * because omc finalize ignores the user file.
 */
function omcJsoncRead(run: Run, keyPath: string): ConfigRead {
  if (keyPath.startsWith('finalize.')) return configReadOf(needContextOf(run), 'omc-jsonc', keyPath);
  const project = readProjectConfigKey(run.deps.cwd, keyPath);
  return project.ok && project.present ? project : readConfigKey('omc-jsonc', keyPath);
}

/** A setting that is a value the user types: a variable, or a key of a config file. A config key is read, never printed. */
function valueFindings(run: Run, name: string): Finding[] {
  if (ENV_NAME.test(name)) {
    const found = lookupOf(filesOf(run, name), name);
    if (found === undefined) return [ok(`${name}: not set.`)];
    if (found.source === 'settings' && !settingsValueSeen(run.entry, run.deps.registry, name, found.value)) {
      return [
        problem(
          `${name} is set in settings.json only; omc commands read the shell, not settings.json.`,
          `Set ${name} in your shell, for example in your shell profile.`,
        ),
      ];
    }
    // A command that the feature's active needs run in a plain shell does not see a value that only settings.json holds.
    const plainShell =
      run.entry.surface === 'session' && activeLeafNeeds(run.entry.needs, needContextOf(run)).some((need) => need.kind === 'command');
    if (found.source === 'settings' && plainShell && !HOOK_ONLY_VALUES.includes(name) && !loadedBySettings(run.deps.registry, name, found.value)) {
      return [
        problem(
          `${name} is set in settings.json only; commands in a plain shell do not see it.`,
          `Set ${name} in your shell too, for example in your shell profile.`,
        ),
      ];
    }
    return [ok(`${name}: ${originOf(found)}.`)];
  }
  const colon = name.indexOf(':');
  const file = name.slice(0, colon);
  if (colon > 0 && CONFIG_FILES.includes(file as ConfigFile)) {
    const keyPath = name.slice(colon + 1);
    const read = file === 'omc-jsonc' ? omcJsoncRead(run, keyPath) : readConfigKey(file as ConfigFile, keyPath);
    if (!read.ok) return [unknown(`${name} cannot be read.`)];
    return [ok(`${name}: ${read.present ? 'set' : 'not set'}.`)];
  }
  return [unknown(`${name}: not checked by the panel.`)];
}

function settingFindings(run: Run): Finding[] {
  const out: Finding[] = [];
  for (const setting of run.view.settings) {
    if (setting.kind === 'option') {
      const state = setting.control?.state;
      if (state === 'custom') {
        const step = ENV_NAME.test(setting.name)
          ? `Set ${setting.name} in the shell or in settings.json to a value listed in ${run.entry.docs}.`
          : `Fix the config file that holds ${setting.name}, to a value listed in ${run.entry.docs}.`;
        out.push(problem(`${setting.name} holds a value the registry does not know.`, step));
      } else if (state !== undefined) {
        out.push(ok(`${setting.title ?? setting.name}: ${state}.`));
      }
    } else {
      out.push(...valueFindings(run, setting.name));
    }
  }
  return out;
}

/** The diagnosis of one feature. Starts a program only for its version (3 s at most); never writes a file. */
export async function diagnoseFeatureWith(deps: DiagnoseDeps, id: string, ctx: DiagnoseContext): Promise<Finding[]> {
  const entry = deps.registry.features.find((candidate) => candidate.id === id);
  if (entry === undefined) return [problem(`unknown feature: ${id}`, 'List the features with: omc features list.')];

  const shell = shellOf(deps.env, ctx.loadedFromSettings);
  // Names each file that cannot be read, so the user knows which one to fix.
  const unreadable = (files: readonly string[]): Finding[] => [
    problem(
      `Cannot read ${files.join(' and ')}, so the feature cannot be diagnosed yet.`,
      'Check that the user settings.json and the project .claude/settings.json and .claude/settings.local.json each hold a JSON object.',
    ),
  ];
  // The panel reads every project settings file, and a FIFO or a directory there would block or fail that read: such a file is refused first.
  const present = projectPaths(deps).filter((file) => existsSync(file.path));
  const notRegular = present.filter((file) => !isRegularFile(file.path)).map((file) => file.label);
  if (notRegular.length > 0) return unreadable(notRegular);
  const model = loadPanelWith({ ...deps, env: shell });
  // The project settings files are read by a session feature, and by a command-line feature that a session need reads.
  const readsProject =
    entry.surface !== 'cli' ||
    entry.needs.flatMap(leafNeeds).some((need) => need.kind === 'env' && need.anyOf.some((name) => readsSessionLayers(entry, name)));
  const projectLabels = readsProject ? present : [];
  // A project file that is not JSON blocks the diagnosis; one that is JSON but not an object holds no settings, and is reported below.
  const notJson = projectLabels.filter((file) => !parsesAsJson(file.path)).map((file) => file.label);
  const unreadableFiles = [...(model.problem === undefined ? [] : ['the user settings.json']), ...notJson];
  if (unreadableFiles.length > 0) return unreadable(unreadableFiles);
  const view = model.features.find((candidate) => candidate.id === id);
  if (view === undefined) return [unknown(`${id}: no state could be read.`)];

  const run: Run = { deps, entry, view, model, files: readFiles(deps, shell, entry.surface), ctx };
  const notObjects = projectLabels
    .filter((file) => jsonObject(file.path) === undefined)
    .map((file) => problem(`${file.label} does not contain a settings object, so it sets no values.`, `Make ${file.label} a JSON object, such as {}, or remove it.`));
  const findings: Finding[] = [...notObjects, ...stateFindings(run)];
  for (const name of envNamesOf(run)) findings.push(...conflictFindings(run, name));
  findings.push(...hookFindings(run));
  findings.push(...disableToolsFindings(run));
  findings.push(...(await programFindings(run)));
  findings.push(...settingFindings(run));
  findings.push(...needFindings(run));
  return findings;
}

/** Diagnoses one feature of the real install. The caller passes the variables that omc loaded from settings.json. */
export const diagnoseFeature: DiagnoseFeature = (id, ctx) => diagnoseFeatureWith(diagnoseDeps(), id, ctx);
