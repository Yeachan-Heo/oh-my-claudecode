// Prompt prerequisites (promptPrerequisites.enabled: true in a raw config file). A prompt that starts a ralph or autopilot run saves the
// files and tool calls it names. The PreToolUse hook then advises before a blocking tool, and refuses only when the hook dispatcher is
// rolled back for PreToolUse (OMC_HOOK_ROLLBACK) or off (OMC_HOOK_DISPATCHER=off). Without the key nothing is written, and the hook reads
// the config and loads the built package only when the session has a state file. A missing, unreadable or broken file never blocks.
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripJsonc } from './finalize-config.mjs';
import { stripLeadingUtf8Bom } from './utf8-bom.mjs';

const STATE_MODE = 'prompt-prerequisites';
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const PREREQUISITES_MODULE = 'hooks/prompt-prerequisites/index.js';
const CUTOVER_MODULE = 'hooks/registry/cutover.js';
const MODE_STATE_MODULE = 'lib/mode-state-io.js';
const EXIT_PROMPT_PATTERN = /\b(?:cancelomc|stopomc)\b|^\s*\/(?:oh-my-claudecode:)?cancel\b/i;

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

/**
 * The promptPrerequisites section as the user wrote it, or null unless a raw config file sets enabled: true. The project file wins over
 * the user file, as loader.ts merges them. Nothing is enabled by a default.
 */
function explicitSettings(directory) {
  const sections = [
    join(directory || process.cwd(), '.claude', 'omc.jsonc'),
    join(configDir(), 'claude-omc', 'config.jsonc'),
  ].map((path) => readRawConfig(path)?.promptPrerequisites).filter(isPlainObject);
  const decisive = sections.find((section) => typeof section.enabled === 'boolean');
  if (decisive?.enabled !== true) return null;
  // The user section comes first, so the project section wins key by key.
  return Object.assign({}, ...sections.reverse());
}

// Loads a module of the built package beside this script, or of CLAUDE_PLUGIN_ROOT. A module that is missing or fails to load gives null.
async function loadDist(relativePath) {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  try {
    return await import(pathToFileURL(join(pluginRoot, 'dist', relativePath)).href);
  } catch {
    return null;
  }
}

// The session state file under the state root the hook already resolved: the path the built readers and writers use.
function stateFileOf(omcRoot, sessionId) {
  if (!omcRoot || typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return null;
  return join(omcRoot, 'state', 'sessions', sessionId, `${STATE_MODE}-state.json`);
}

function isReadableFile(directory, path) {
  const absolute = isAbsolute(path) ? path : resolve(directory, path);
  try {
    accessSync(absolute, constants.R_OK);
    return statSync(absolute).isFile();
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
  const dist = await loadDist(PREREQUISITES_MODULE);
  return dist ? dist.clearPromptPrerequisiteState(directory, sessionId) : false;
}

/**
 * A cancel prompt (cancelomc, stopomc, /cancel or /oh-my-claudecode:cancel) ends the session's prompt prerequisites before any other
 * handling of the prompt.
 */
export async function endPromptPrerequisitesOnExit({ omcRoot, directory, sessionId, prompt }) {
  if (typeof prompt !== 'string' || !EXIT_PROMPT_PATTERN.test(prompt)) return false;
  return endPromptPrerequisites({ omcRoot, directory, sessionId });
}

/**
 * Saves the prompt's prerequisites when the prompt starts a run of one of the `keywords` (ralph and autopilot by default). Otherwise the
 * session's earlier prerequisites are removed. Does nothing unless the raw config enables the feature.
 */
export async function activatePromptPrerequisites({ directory, sessionId, prompt, keywords }) {
  const settings = sessionId ? explicitSettings(directory) : null;
  if (!settings) return;
  const dist = await loadDist(PREREQUISITES_MODULE);
  if (!dist) return;
  const config = dist.getPromptPrerequisiteConfig({ promptPrerequisites: settings });
  const parsed = dist.parsePromptPrerequisiteSections(typeof prompt === 'string' ? prompt : '', config);
  // A file that is gone or unreadable drops out of the requirements, so it cannot hold the run.
  const parseResult = { ...parsed, requiredFilePaths: parsed.requiredFilePaths.filter((path) => isReadableFile(directory, path)) };
  if (!dist.shouldEnforcePromptPrerequisites(keywords, parseResult, config)) {
    dist.clearPromptPrerequisiteState(directory, sessionId);
    return;
  }
  dist.activatePromptPrerequisiteState(directory, sessionId, keywords, parseResult);
}

// Drops the required files that are gone or unreadable now, and saves that change. A state with nothing left to require is removed.
async function withReadableFiles(directory, sessionId, state, dist) {
  const completedFiles = state.completed_file_paths ?? [];
  const requiredFiles = state.required_file_paths ?? [];
  const kept = requiredFiles.filter((path) => completedFiles.includes(path) || isReadableFile(directory, path));
  if (kept.length === requiredFiles.length) return state;
  const next = { ...state, required_file_paths: kept, updated_at: new Date().toISOString() };
  const left = dist.getRemainingPromptPrerequisites(next);
  if (left.remainingToolCalls.length + left.remainingFilePaths.length === 0) {
    dist.clearPromptPrerequisiteState(directory, sessionId);
    return null;
  }
  const modeState = await loadDist(MODE_STATE_MODULE);
  modeState?.writeModeState(STATE_MODE, next, directory, sessionId);
  return next;
}

function adviceText(toolName, remaining) {
  const open = [
    ...remaining.remainingToolCalls.map((tool) => `call ${tool}`),
    ...remaining.remainingFilePaths.map((path) => `read ${path}`),
  ];
  return `[PROMPT PREREQUISITES] Advice only: ${toolName} runs before the prompt prerequisites are done. Still open: ${open.join(', ')}. A refusal needs OMC_HOOK_ROLLBACK=PreToolUse or OMC_HOOK_DISPATCHER=off.`;
}

/**
 * The PreToolUse check of one call. Returns null when the call is not concerned, else { deny, advice }: deny is a refusal reason, set only
 * when the dispatcher is rolled back for PreToolUse or off; advice is a note for the model, set for a blocking tool with open
 * prerequisites otherwise.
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
  const dist = await loadDist(PREREQUISITES_MODULE);
  if (!dist) return null;
  const config = dist.getPromptPrerequisiteConfig({ promptPrerequisites: settings });
  let state = dist.readPromptPrerequisiteState(directory, sessionId);
  if (!state?.active) return null;
  state = await withReadableFiles(directory, sessionId, state, dist);
  if (!state) return null;
  const remaining = dist.getRemainingPromptPrerequisites(state);
  const open = remaining.remainingToolCalls.length + remaining.remainingFilePaths.length > 0;
  let verdict = null;
  if (open && dist.isPromptPrerequisiteBlockingTool(toolName, config)) {
    const cutover = await loadDist(CUTOVER_MODULE);
    const loosen = cutover ? cutover.shouldLoosenOrdinaryEnforcement('PreToolUse') : true;
    verdict = loosen
      ? { deny: null, advice: adviceText(toolName, remaining) }
      : { deny: dist.buildPromptPrerequisiteDenyReason(state, toolName), advice: null };
  }
  // Progress is recorded after the decision: a blocking call never satisfies the requirement it is judged by.
  dist.recordPromptPrerequisiteProgress(directory, sessionId, toolName, toolInput);
  return verdict;
}
