/* global process */
// Per-user and per-project on/off lists for bundled skills: `skills.disabled`, `skills.enabled` and `skills.defaultDisabled`
// in `<Claude config dir>/.omc-config.json` (user) and `.omc/config.json` (project). Precedence: a protected skill is always on,
// then `disabled` turns a skill off, then `enabled` turns it on, then `defaultDisabled` turns it off. The user and the project
// file are merged by union per list. Nothing here is consulted unless OMC_SKILL_STATES=1 (skillStatesEnabled).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getClaudeConfigDir } from './config-dir.mjs';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { readRegularFile } from './regular-file.mjs';

export const SKILL_STATE_PROTECTED = Object.freeze(['cancel', 'omc-doctor', 'omc-setup', 'skill']);
export const SKILL_STATE_LISTS = Object.freeze(['disabled', 'enabled', 'defaultDisabled']);
export const SKILL_STATE_ACTIONS = Object.freeze(['disable', 'enable', 'default-off']);

const NAMESPACE = 'oh-my-claudecode';

export class SkillStateConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SkillStateConfigError';
  }
}

function normalizeName(name) {
  return String(name).trim().toLowerCase();
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function skillStatesEnabled(env = process.env) {
  return env.OMC_SKILL_STATES === '1';
}

// The bundled skill a Skill tool input or a typed command names: `tdd`, `oh-my-claudecode:tdd`, `/oh-my-claudecode:tdd`.
// A name in another plugin's namespace is not a bundled skill, so it gives null.
export function bundledSkillName(raw) {
  if (typeof raw !== 'string') return null;
  const text = normalizeName(raw.replace(/^\//, ''));
  if (!text) return null;
  const colon = text.indexOf(':');
  if (colon < 0) return text;
  if (text.slice(0, colon) !== NAMESPACE) return null;
  const name = text.slice(colon + 1);
  return name && !name.includes(':') ? name : null;
}

export function skillStateConfigPath(scope, options = {}) {
  if (scope === 'project') return join(options.cwd ?? process.cwd(), '.omc', 'config.json');
  return join(options.configDir ?? getClaudeConfigDir(), '.omc-config.json');
}

// The parsed config file. A missing file is an empty config; anything else that is not a JSON object throws.
function readConfigFile(path) {
  if (!existsSync(path)) return {};
  let text;
  try {
    text = readRegularFile(path);
  } catch {
    throw new SkillStateConfigError(`${path} cannot be read`);
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    throw new SkillStateConfigError(`${path} is not valid JSON`);
  }
  if (!isPlainObject(config)) throw new SkillStateConfigError(`${path} must hold a JSON object`);
  return config;
}

// The three lists of one config file. A list that is not an array of strings throws, so a bad file is never guessed at.
function listsOf(config, path) {
  const skills = config.skills === undefined ? {} : config.skills;
  if (!isPlainObject(skills)) throw new SkillStateConfigError(`${path}: skills must be an object`);
  const lists = {};
  for (const key of SKILL_STATE_LISTS) {
    const value = skills[key];
    if (value === undefined) {
      lists[key] = [];
      continue;
    }
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      throw new SkillStateConfigError(`${path}: skills.${key} must be an array of skill names`);
    }
    lists[key] = value.map(normalizeName);
  }
  return lists;
}

export function readSkillStateLists(path) {
  return listsOf(readConfigFile(path), path);
}

// The merged lists of the user file and the project file, as Sets.
export function resolveSkillStates(options = {}) {
  const lists = { disabled: new Set(), enabled: new Set(), defaultDisabled: new Set() };
  for (const scope of ['user', 'project']) {
    const stored = readSkillStateLists(skillStateConfigPath(scope, options));
    for (const key of SKILL_STATE_LISTS) for (const name of stored[key]) lists[key].add(name);
  }
  return lists;
}

// The lists for a hook. A config that cannot be read enforces nothing; `omc skills list` reports the error.
export function resolveSkillStatesFailOpen(options = {}) {
  try {
    return resolveSkillStates(options);
  } catch (error) {
    if (error instanceof SkillStateConfigError) {
      return { disabled: new Set(), enabled: new Set(), defaultDisabled: new Set() };
    }
    throw error;
  }
}

// The state of one skill and the list that decided it: { state: 'on'|'off', by: 'protected'|'disabled'|'enabled'|'defaultDisabled'|null }.
export function skillStateOf(name, lists) {
  const bare = normalizeName(name);
  if (SKILL_STATE_PROTECTED.includes(bare)) return { state: 'on', by: 'protected' };
  if (lists.disabled.has(bare)) return { state: 'off', by: 'disabled' };
  if (lists.enabled.has(bare)) return { state: 'on', by: 'enabled' };
  if (lists.defaultDisabled.has(bare)) return { state: 'off', by: 'defaultDisabled' };
  return { state: 'on', by: null };
}

export function skillStateDenialReason(name, by) {
  const bare = normalizeName(name);
  return `Skill ${bare} is disabled (list: ${by}). Enable it with: omc skills enable ${bare}`;
}

// Applies one action to each name in one config file and writes the file atomically. Other keys of the file are kept.
// disable: add to `disabled`. enable: remove from `disabled`, add to `enabled`. default-off: add to `defaultDisabled`, remove from `enabled`.
export function changeSkillStates(path, action, names) {
  if (!SKILL_STATE_ACTIONS.includes(action)) throw new SkillStateConfigError(`unknown skill state action: ${action}`);
  const config = readConfigFile(path);
  const stored = listsOf(config, path);
  const lists = Object.fromEntries(SKILL_STATE_LISTS.map((key) => [key, new Set(stored[key])]));
  for (const raw of names) {
    const name = normalizeName(raw);
    if (action === 'disable') {
      lists.disabled.add(name);
    } else if (action === 'enable') {
      lists.disabled.delete(name);
      lists.enabled.add(name);
    } else {
      lists.defaultDisabled.add(name);
      lists.enabled.delete(name);
    }
  }
  const skills = isPlainObject(config.skills) ? config.skills : {};
  config.skills = {
    ...skills,
    ...Object.fromEntries(SKILL_STATE_LISTS.map((key) => [key, [...lists[key]].sort()])),
  };
  atomicWriteFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}
