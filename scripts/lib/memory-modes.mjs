/**
 * Memory modes: the role, the observation types, the concepts and the language of the observer and of the autonomous memory.
 * A mode ID is `parent--segment--segment`. The parent file is loaded, then each segment is merged over it from left to right
 * (a later key wins). A segment is a file `parent--segment`, bundled in templates/memory-modes or in the user folder
 * `<config>/memory/modes/`, or a language code of languages.json that sets the language of the output. A user file cannot take
 * the name of a bundled file: it is ignored and logged. Inheritance and the language list follow claude-mem
 * (docs/public/modes.mdx, Apache-2.0).
 *
 * The project file `.omc/memory-mode.json` (`{"mode": "..."}`) is read on every call. The nearest one counts, from the working
 * folder up to the repository root; the home folder is never read. Choices are tried in order: the project file, then
 * OMC_MEMORY_MODE, then `code`. A broken choice is logged to `<omcRoot>/memory/modes.log` and the next one is tried, so an
 * observer never stops because of a mode.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getOmcConfigDir } from './config-dir.mjs';
import { projectOmcDir, resolveOmcStateRoot } from './state-root.mjs';

// The bundled templates sit at the package root: two folders above scripts/lib, one above the bridge/cli.cjs bundle. The folders
// from `start` upwards are searched. Without a match the path under `start` is returned, so a missing template fails where it is read.
export function findBundledModesDir(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    const candidate = join(dir, 'templates', 'memory-modes');
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) return join(start, '..', '..', 'templates', 'memory-modes');
  }
}

const BUILTIN_DIR = findBundledModesDir(dirname(fileURLToPath(import.meta.url)));
const LANGUAGES = 'languages';
const DEFAULT_MODE = 'code';
const MODE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:--[a-z0-9]+(?:-[a-z0-9]+)*)*$/;
const TYPE_NAME = /^[a-z][a-z0-9-]*$/;
const KEYS = ['role', 'types', 'concepts', 'language'];
let languageTable = null;

class ModeError extends Error {}

function readJson(file) {
  let value;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new ModeError(`${file} is not valid JSON: ${error.message}`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ModeError(`${file} is not a mode object`);
  return value;
}

// The language codes and names, read on first use: importing this module must not need templates/ (a copy of scripts/ has none).
function languageNames() {
  if (languageTable === null) languageTable = readJson(join(BUILTIN_DIR, `${LANGUAGES}.json`));
  return languageTable;
}

function userModesDir(configDir) {
  return join(configDir, 'memory', 'modes');
}

// The layer of one name of a chain: the bundled file, else the user file, else the language of a segment. Null when none exists.
function layerOf(name, parent, configDir, log) {
  const bundled = join(BUILTIN_DIR, `${name}.json`);
  const userFile = join(userModesDir(configDir), `${name}.json`);
  if (name !== LANGUAGES && existsSync(bundled)) {
    if (existsSync(userFile)) log(`ignored ${userFile}: ${name} is a bundled mode; use a ${parent}--<name> file instead`);
    return readJson(bundled);
  }
  if (existsSync(userFile)) return readJson(userFile);
  const segment = name.slice(parent.length + 2);
  if (name !== parent && Object.prototype.hasOwnProperty.call(languageNames(), segment)) return { language: languageNames()[segment] };
  return null;
}

// The merged mode must say what to observe: a role, at least one observation type, the concepts and an optional language.
function checked(id, merged) {
  const { role, types, concepts, language } = merged;
  if (typeof role !== 'string' || role.trim() === '') throw new ModeError(`mode ${id} has no role`);
  if (!Array.isArray(types) || types.length === 0 || !types.every((type) => typeof type === 'string' && TYPE_NAME.test(type))) {
    throw new ModeError(`mode ${id} needs a list of observation types`);
  }
  if (!Array.isArray(concepts) || !concepts.every((concept) => typeof concept === 'string' && concept.trim() !== '')) {
    throw new ModeError(`mode ${id} needs a list of concepts`);
  }
  if (language !== undefined && typeof language !== 'string') throw new ModeError(`mode ${id} has a language that is not text`);
  return { id, role: role.trim(), types: [...types], concepts: [...concepts], language: language ?? null };
}

function buildMode(id, configDir, log) {
  if (!MODE_ID.test(id)) throw new ModeError(`${id} is not a mode id`);
  const [parent, ...segments] = id.split('--');
  const names = [parent, ...segments.map((segment) => `${parent}--${segment}`)];
  const merged = {};
  for (const name of names) {
    const layer = layerOf(name, parent, configDir, log);
    if (layer === null) throw new ModeError(`no mode file or language for ${name}`);
    for (const key of KEYS) if (layer[key] !== undefined) merged[key] = layer[key];
  }
  return checked(id, merged);
}

// The folders from the working folder up to the repository root, nearest first. Outside a repository only the working folder.
function projectDirs(cwd) {
  const start = resolve(cwd);
  let root = null;
  for (let dir = start; root === null; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) root = dir;
    else if (dirname(dir) === dir) return [start];
  }
  const dirs = [];
  for (let dir = start; ; dir = dirname(dir)) {
    dirs.push(dir);
    if (dir === root) return dirs;
  }
}

// The mode named by the nearest `.omc/memory-mode.json`. The home folder is skipped. A broken file counts as no choice.
function projectModeId(cwd, log) {
  const home = resolve(homedir());
  for (const dir of projectDirs(cwd)) {
    if (resolve(dir) === home) continue;
    const file = join(projectOmcDir(dir), 'memory-mode.json');
    if (!existsSync(file)) continue;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      log(`${file} is not valid JSON: the next choice is used`);
      return null;
    }
    const value = parsed?.mode;
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    log(`${file} names no mode: the next choice is used`);
    return null;
  }
  return null;
}

// The notes go to <omcRoot>/memory/modes.log. A failed write never stops a mode.
async function writeModesLog(cwd, notes) {
  try {
    const dir = join(await resolveOmcStateRoot(cwd), 'memory');
    mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    appendFileSync(join(dir, 'modes.log'), notes.map((note) => `${JSON.stringify({ at, note })}\n`).join(''));
  } catch {
    // The log is additive only.
  }
}

/**
 * The mode of one run: { id, source, role, types, concepts, language }. `source` is `project`, `env`, or `default` when no choice
 * was made (the code mode, which the observer does not apply: see explicitMode). `configDir` is the OMC config folder that holds
 * the user modes.
 */
export async function resolveMode({ cwd, env = process.env, configDir = getOmcConfigDir() }) {
  const notes = [];
  const log = (note) => notes.push(note);
  const choices = [];
  const project = projectModeId(cwd, log);
  if (project) choices.push({ id: project, source: 'project' });
  const fromEnv = String(env.OMC_MEMORY_MODE ?? '').trim();
  if (fromEnv) choices.push({ id: fromEnv, source: 'env' });
  let mode = null;
  for (const choice of choices) {
    try {
      mode = { ...buildMode(choice.id, configDir, log), source: choice.source };
      break;
    } catch (error) {
      log(`mode ${choice.id} not used: ${error.message}`);
    }
  }
  if (!mode) mode = { ...buildMode(DEFAULT_MODE, configDir, log), source: 'default' };
  if (notes.length > 0) await writeModesLog(cwd, notes);
  return mode;
}

/** The mode when the operator chose one (project file or OMC_MEMORY_MODE), else null. Without a choice nothing changes. */
export function explicitMode(mode) {
  return mode.source === 'default' ? null : mode;
}

/** The sentence that asks for the output language of a mode, or null for a mode without a language. */
export function languageLine(mode) {
  return mode.language ? `Write observations and summaries in ${mode.language}.` : null;
}

/** The modes a person can pick: the bundled files, the user files, and the code mode with each language. */
export function listModes({ configDir = getOmcConfigDir() } = {}) {
  const bundled = readdirSync(BUILTIN_DIR)
    .filter((file) => file.endsWith('.json') && file !== `${LANGUAGES}.json`)
    .map((file) => ({ id: file.slice(0, -'.json'.length), source: 'bundled' }));
  const userDir = userModesDir(configDir);
  const user = existsSync(userDir)
    ? readdirSync(userDir)
      .filter((file) => file.endsWith('.json'))
      .map((file) => file.slice(0, -'.json'.length))
      .filter((id) => MODE_ID.test(id) && !bundled.some((mode) => mode.id === id))
      .map((id) => ({ id, source: 'user' }))
    : [];
  const languages = Object.keys(languageNames()).map((code) => ({ id: `${DEFAULT_MODE}--${code}`, source: 'language' }));
  return [...bundled, ...user, ...languages];
}
