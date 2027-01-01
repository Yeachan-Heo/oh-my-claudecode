// Prompt prerequisites (promptPrerequisites.enabled: true in a raw config file). A prompt that starts a run (a mode in executionKeywords;
// by default ralph and autopilot) saves the files and tool calls it names, once the hook has written the run's state. The requirements last
// as long as the run's mode is active in the session. The PreToolUse hook advises before a blocking tool and records nothing; the PostToolUse
// hook records the progress of a call after it succeeded, so a refused or failed call never counts. It refuses only when the hook
// dispatcher is rolled back for PreToolUse (OMC_HOOK_ROLLBACK) or off (OMC_HOOK_DISPATCHER=off), and only the first REFUSAL_LIMIT times per
// session. Without the key nothing is written, and the hook loads the built package only when the session has a state file. A missing or
// unreadable file never blocks. Every read and write of the state runs under the state file's mutation lock.
import { accessSync, closeSync, constants, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripJsonc } from './finalize-config.mjs';
import { BINARY_EXTENSIONS } from './binary-extensions.mjs';
import { projectRootOf, resolveOmcStateRoot } from './state-root.mjs';
import { hasPlanId, ultragoalPlanDir, ultragoalPlanTerminal } from './ultragoal-plan.mjs';
import { stripLeadingUtf8Bom } from './utf8-bom.mjs';

const STATE_MODE = 'prompt-prerequisites';
const REFUSAL_LIMIT = 3;
// The modes whose run state keyword-detector.mjs writes (its stateModes). executionKeywords of the config picks among them; by default only
// ralph and autopilot start requirements.
const EXECUTION_MODES = ['ralph', 'autopilot', 'ultragoal', 'ralplan'];
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const SECTION_KINDS = ['memory', 'skills', 'verifyFirst', 'context'];
const EXIT_PROMPT_PATTERN = /\b(?:cancelomc|stopomc)\b|^\s*\/(?:oh-my-claudecode:)?cancel\b/i;
const EXIT_HINT = 'To leave this gate, run the cancel skill (Skill tool, skill "cancel") or call state_clear.';
// Binary files a requirement cannot be met on (Read does not open them), so such a requirement is not saved. Images that Read shows,
// PDFs and notebooks stay requirements; every other BINARY_EXTENSIONS entry is refused.
const REQUIREMENT_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.ipynb']);
// A file with a NUL byte in its first BINARY_PROBE_BYTES is binary. Only that much is read to tell.
const BINARY_PROBE_BYTES = 8192;
// Byte order marks of UTF-16 little-endian and big-endian text.
const UTF16_BOMS = [Buffer.from([0xff, 0xfe]), Buffer.from([0xfe, 0xff])];
const UNREADABLE_BINARY_EXTENSIONS = new Set([...BINARY_EXTENSIONS].filter((extension) => !REQUIREMENT_EXTENSIONS.has(extension)));

// Mirrors src/utils/paths.ts:getConfigDir
function configDir() {
  if (process.platform === 'win32') return process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  return process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readRawConfig(path) {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(stripJsonc(stripLeadingUtf8Bom(readFileSync(path, 'utf8'))));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// The project root the rest of the hook uses: the workspace or git top of the directory, else the directory itself.
function rootOf(directory) {
  const cwd = directory || process.cwd();
  return projectRootOf(cwd) ?? cwd;
}

// The promptPrerequisites sections of the project files: the session directory's first, then the project root's (the order the rest of the
// hook uses). A directory that is the root is read once.
function projectSections(directory) {
  return [...new Set([directory || process.cwd(), rootOf(directory)])]
    .map((dir) => readRawConfig(join(dir, '.claude', 'omc.jsonc'))?.promptPrerequisites)
    .filter(isPlainObject);
}

/**
 * The promptPrerequisites section of the raw config files, or null unless one of them sets enabled: true. The nearest value wins key by key:
 * the session directory's file, then the project root's, then the user's. sectionNames is joined field by field across all of them, so a list
 * in one file does not drop the list of another field.
 */
function explicitSettings(directory) {
  const sections = [
    ...projectSections(directory),
    readRawConfig(join(configDir(), 'claude-omc', 'config.jsonc'))?.promptPrerequisites,
  ].filter(isPlainObject);
  const decisive = sections.find((section) => typeof section.enabled === 'boolean');
  if (decisive?.enabled !== true) return null;
  const merged = Object.assign({}, ...[...sections].reverse());
  merged.sectionNames = Object.fromEntries(SECTION_KINDS.map((kind) => [
    kind,
    sections.flatMap((section) => (Array.isArray(section.sectionNames?.[kind]) ? section.sectionNames[kind] : []))
      .filter((name) => typeof name === 'string'),
  ]));
  return merged;
}

// The built package of CLAUDE_PLUGIN_ROOT, else the one beside this script. Each loader spells its dist path out in join(...) with literal
// segments, so that the shipping check (scripts/plugin-shipping-surface.mjs) can see which built modules a script needs. A module that is
// missing gives null.
function pluginRoot() {
  return process.env.CLAUDE_PLUGIN_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

async function importDist(path) {
  try {
    return await import(pathToFileURL(path).href);
  } catch {
    return null;
  }
}

function loadPrerequisites() {
  return importDist(join(pluginRoot(), 'dist', 'hooks', 'prompt-prerequisites', 'index.js'));
}

function loadCutover() {
  return importDist(join(pluginRoot(), 'dist', 'hooks', 'registry', 'cutover.js'));
}

function loadModeState() {
  return importDist(join(pluginRoot(), 'dist', 'lib', 'mode-state-io.js'));
}

// The session state file under the state root the hook already resolved: the path the built readers and writers use.
function stateFileOf(omcRoot, sessionId) {
  if (!omcRoot || typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return null;
  return join(omcRoot, 'state', 'sessions', sessionId, `${STATE_MODE}-state.json`);
}

// A NUL byte in the first BINARY_PROBE_BYTES of a file that is not a type Read shows (REQUIREMENT_EXTENSIONS). UTF-16 text that starts
// with a byte order mark has NUL bytes by design, so it is text.
function hasNulByte(absolutePath) {
  const buffer = Buffer.alloc(BINARY_PROBE_BYTES);
  const fd = openSync(absolutePath, 'r');
  try {
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, length);
    if (UTF16_BOMS.some((bom) => head.subarray(0, bom.length).equals(bom))) return false;
    return head.includes(0);
  } finally {
    closeSync(fd);
  }
}

// A required file counts as present when it is a readable regular file that is not binary. The path is absolute by the time it is checked.
function isReadableFile(absolutePath) {
  try {
    accessSync(absolutePath, constants.R_OK);
    if (!statSync(absolutePath).isFile()) return false;
    if (REQUIREMENT_EXTENSIONS.has(extname(absolutePath).toLowerCase())) return true;
    return !hasNulByte(absolutePath);
  } catch {
    return false;
  }
}

// Whether the call is an exit: a Skill call of cancel, or any state_clear.
function isExitToolCall(toolName, toolInput) {
  if (typeof toolName !== 'string') return false;
  if (/state_clear$/i.test(toolName)) return true;
  if (toolName !== 'Skill') return false;
  const skill = toolInput?.skill ?? toolInput?.skill_name ?? toolInput?.skillName ?? toolInput?.command;
  return typeof skill === 'string' && skill.trim().split(':').at(-1).toLowerCase() === 'cancel';
}

async function endPromptPrerequisites({ omcRoot, directory, sessionId }) {
  const file = stateFileOf(omcRoot, sessionId);
  if (!file || !existsSync(file)) return false;
  const dist = await loadPrerequisites();
  return dist ? dist.clearPromptPrerequisiteState(directory, sessionId) : false;
}

/**
 * A cancel prompt (cancelomc, stopomc, /cancel or /oh-my-claudecode:cancel) ends the session's prompt prerequisites before any other
 * handling of the prompt. Nothing else clears them, except a run that starts without requirements (see activatePromptPrerequisites).
 */
export async function endPromptPrerequisitesOnExit({ omcRoot, directory, sessionId, prompt }) {
  if (typeof prompt !== 'string' || !EXIT_PROMPT_PATTERN.test(prompt)) return false;
  return endPromptPrerequisites({ omcRoot, directory, sessionId });
}

/**
 * Saves the prerequisites of a prompt for the runs that have just started. `keywords` are the modes whose state the hook has just written
 * (see stateModes in keyword-detector.mjs). A prompt with none of the execution modes reads nothing: no config and no git. A run without
 * requirements drops the session's earlier state, if there is one. Does nothing unless the raw config enables the feature.
 */
export async function activatePromptPrerequisites({ directory, sessionId, prompt, keywords }) {
  if (!sessionId || !keywords.some((keyword) => EXECUTION_MODES.includes(keyword))) return;
  const settings = explicitSettings(directory);
  if (!settings) return;
  const dist = await loadPrerequisites();
  const modeState = dist ? await loadModeState() : null;
  if (!dist || !modeState) return;
  const config = dist.getPromptPrerequisiteConfig({ promptPrerequisites: settings });
  // A mode the hook did not start (a named run it kept, a follow-up it hands to a skill) has no active state here, so it starts nothing.
  const omcRoot = await resolveOmcStateRoot(directory);
  const started = keywords.filter((keyword) => EXECUTION_MODES.includes(keyword) && config.executionKeywords.includes(keyword))
    .filter((mode) => modeRunActive(modeState, mode, directory, sessionId, omcRoot));
  if (started.length === 0) return;
  const parsed = dist.parsePromptPrerequisiteSections(typeof prompt === 'string' ? prompt : '', config);
  // Saved as absolute paths. A file that neither the session directory nor the project root has is dropped now.
  const requiredFilePaths = [...new Set(parsed.requiredFilePaths.map((path) => requiredFileOf(directory, path)).filter(Boolean))];
  const parseResult = { ...parsed, requiredFilePaths };
  if (!dist.shouldEnforcePromptPrerequisites(started, parseResult, config)) {
    // Only an existing state is cleared: a clear of nothing would still take a lock and create the directories of the session.
    if (dist.readPromptPrerequisiteState(directory, sessionId)) dist.clearPromptPrerequisiteState(directory, sessionId);
    return;
  }
  dist.activatePromptPrerequisiteState(directory, sessionId, started, parseResult);
}

function adviceText(toolName, remaining) {
  const open = [
    ...remaining.remainingToolCalls.map((tool) => `call ${tool}`),
    ...remaining.remainingFilePaths.map((path) => `read ${path}`),
  ];
  return `[PROMPT PREREQUISITES] Advice only: ${toolName} runs before the prompt prerequisites are done. Still open: ${open.join(', ')}. ${EXIT_HINT}`;
}

// A required file, as an absolute path: the session directory first, then the project root. Null when neither has a readable file there.
function requiredFileOf(directory, path) {
  if (UNREADABLE_BINARY_EXTENSIONS.has(extname(path).toLowerCase())) return null;
  for (const base of new Set([directory || process.cwd(), rootOf(directory)])) {
    const candidate = resolve(base, path);
    if (isReadableFile(candidate)) return candidate;
  }
  return null;
}

// The goals.json of an ultragoal plan, or null when it is missing or unreadable.
function readPlanGoals(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// An ultragoal run is finished when the Stop hook judges its plan finished (persistent-mode.mjs: the plan-aware rule when the state names a
// plan or OMC_JEV_STOP_PROGRESS=1, else the legacy one) AND the plan was written after this run started. A goals.json left by an earlier run,
// finished before this run started, does not end this one.
function ultragoalRunFinished(run, omcRoot) {
  const planAware = hasPlanId(run.plan_id) || String(process.env.OMC_JEV_STOP_PROGRESS ?? '').trim() === '1';
  const planDir = planAware ? ultragoalPlanDir(omcRoot, run.plan_id) : join(omcRoot, 'ultragoal');
  const file = join(planDir, 'goals.json');
  if (!ultragoalPlanTerminal(readPlanGoals(file), planAware)) return false;
  const started = Date.parse(run.started_at);
  try {
    return Number.isFinite(started) && statSync(file).mtimeMs >= started;
  } catch {
    return false;
  }
}

// Whether a mode's run is active in the session: its state says so, and an ultragoal run whose plan is finished is not.
function modeRunActive(modeState, mode, directory, sessionId, omcRoot) {
  const run = modeState.readModeState(mode, directory, sessionId);
  if (run?.active !== true) return false;
  return mode !== 'ultragoal' || !ultragoalRunFinished(run, omcRoot);
}

// Drops the required files that are gone or unreadable now and saves that change. A state with nothing left to require is removed.
// Runs under the state file's lock, so the removal and the progress of the same call cannot overwrite each other.
function withoutMissingFiles({ dist, modeState, directory, sessionId, state }) {
  const required = state.required_file_paths ?? [];
  const completed = state.completed_file_paths ?? [];
  const kept = required.filter((path) => completed.includes(path) || isReadableFile(path));
  if (kept.length === required.length) return state;
  const next = { ...state, required_file_paths: kept, updated_at: new Date().toISOString() };
  const left = dist.getRemainingPromptPrerequisites(next);
  if (left.remainingToolCalls.length + left.remainingFilePaths.length === 0) {
    dist.clearPromptPrerequisiteState(directory, sessionId);
    return null;
  }
  modeState.writeModeState(STATE_MODE, next, directory, sessionId);
  return next;
}

// A Read path is relative to the session's directory, as the tool itself resolves it. The required paths are absolute, so the progress
// comparison is made between absolute paths too.
function absoluteReadInput(toolInput, directory) {
  if (!toolInput || typeof toolInput !== 'object') return toolInput;
  const key = typeof toolInput.file_path === 'string' ? 'file_path' : typeof toolInput.path === 'string' ? 'path' : null;
  return key ? { ...toolInput, [key]: resolve(directory, toolInput[key]) } : toolInput;
}

// The decision for one call, run under the lock. It reads the progress saved so far and records nothing.
function decide({ dist, modeState, config, directory, sessionId, omcRoot, toolName, toolInput, loosen }) {
  let state = dist.readPromptPrerequisiteState(directory, sessionId);
  if (!state?.active) return null;
  // The requirements belong to the run that set them. When none of its modes is active in this session any more, the run is over, and so are
  // they. The hook writes the run's state before it saves the requirements, so the first call after the start already sees the run.
  const modes = Array.isArray(state.execution_keywords) ? state.execution_keywords : [];
  if (!modes.some((mode) => modeRunActive(modeState, mode, directory, sessionId, omcRoot))) {
    dist.clearPromptPrerequisiteState(directory, sessionId);
    return null;
  }
  state = withoutMissingFiles({ dist, modeState, directory, sessionId, state });
  if (!state) return null;
  const remaining = dist.getRemainingPromptPrerequisites(state);
  const open = remaining.remainingToolCalls.length + remaining.remainingFilePaths.length > 0;
  let verdict = null;
  if (open && dist.isPromptPrerequisiteBlockingTool(toolName, config)) {
    const refusals = Number.isInteger(state.refusals) ? state.refusals : 0;
    if (!loosen && refusals < REFUSAL_LIMIT) {
      modeState.writeModeState(STATE_MODE, { ...state, refusals: refusals + 1, updated_at: new Date().toISOString() }, directory, sessionId);
      verdict = {
        deny: `${dist.buildPromptPrerequisiteDenyReason(state, toolName)} ${EXIT_HINT} Refusal ${refusals + 1} of ${REFUSAL_LIMIT}; after that this gate only advises.`,
        advice: null,
      };
    } else {
      verdict = { deny: null, advice: adviceText(toolName, remaining) };
    }
  }
  return verdict;
}

/**
 * The PreToolUse check of one call. Returns null when the call is not concerned, else { deny, advice }: deny is a refusal reason, set only
 * when the dispatcher is rolled back for PreToolUse or off and the session has fewer than REFUSAL_LIMIT refusals; advice is a note for the
 * model for a blocking tool with open prerequisites otherwise. A lock that cannot be taken gives null: the call goes through. Nothing is
 * recorded here: see recordPromptPrerequisiteProgressOnSuccess.
 */
export async function checkPromptPrerequisites({ omcRoot, directory, sessionId, toolName, toolInput }) {
  const file = stateFileOf(omcRoot, sessionId);
  if (!file || !existsSync(file)) return null;
  if (isExitToolCall(toolName, toolInput)) {
    await endPromptPrerequisites({ omcRoot, directory, sessionId });
    return null;
  }
  const settings = explicitSettings(directory);
  if (!settings) return null;
  const dist = await loadPrerequisites();
  const modeState = dist ? await loadModeState() : null;
  if (!dist || !modeState) return null;
  const cutover = await loadCutover();
  const loosen = cutover ? cutover.shouldLoosenOrdinaryEnforcement('PreToolUse') : true;
  const config = dist.getPromptPrerequisiteConfig({ promptPrerequisites: settings });
  const locked = modeState.withStateFileMutationLock(file, () => decide({
    dist, modeState, config, directory, sessionId, omcRoot, toolName, toolInput, loosen,
  }));
  return locked.acquired ? locked.value ?? null : null;
}

/**
 * The PostToolUse record of one call that succeeded. PostToolUse does not fire for a refused or failed call, so only a call that ran counts
 * toward the requirements (a Read that read-budget refused does not). Saves the progress under the state file's lock. The caller checks that
 * the state file exists before loading this module. A lock that cannot be taken records nothing.
 */
export async function recordPromptPrerequisiteProgressOnSuccess({ omcRoot, directory, sessionId, toolName, toolInput }) {
  const file = stateFileOf(omcRoot, sessionId);
  if (!file || !existsSync(file)) return;
  const dist = await loadPrerequisites();
  const modeState = dist ? await loadModeState() : null;
  if (!dist || !modeState) return;
  modeState.withStateFileMutationLock(file, () => {
    dist.recordPromptPrerequisiteProgress(directory, sessionId, toolName, absoluteReadInput(toolInput, directory));
  });
}
